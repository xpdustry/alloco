import type { Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { RECIPE_STEPS } from "@alloco/server/recipes/RecipeSteps.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { booted, created, game, type Node, recipeRun, setUp, theGame } from "#TestNode.ts";

/** The server containers the engine runs or holds now, by state. */
const serverStates = Effect.gen(function* () {
  const engine = yield* Engine;
  const servers = yield* engine.listContainers({ [Label.kind]: "server" }).pipe(Effect.orDie);
  return Arr.map(servers, (server) => server.state);
});

const recover = (node: Node, operationId: Ids.OperationId, decision: "retry" | "abandon") =>
  node.send(`/v1/operations/${operationId}/recover`, {
    method: "POST",
    cookie: node.cookie,
    json: { decision },
  });

layer(TestStore.platform, { buildPerTest: true })("quiet volumes", (it) => {
  it.effect.each([
    ["update", "retry"],
    ["reinstall", "retry"],
    ["update", "abandon"],
  ] as const)(
    "keeps the game stopped during the installer and usable after recovery (%j)",
    ([phase, decision]) => {
      let armed = false;
      const seen: Array<ReadonlyArray<string>> = [];
      return booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const paper = yield* created(node, game(node));
          armed = true;
          const operationId = yield* recipeRun(node, paper.id, phase);
          const operationRunner = yield* OperationRunner;
          const failed = yield* operationRunner.awaitOperation(operationId);
          assert.strictEqual(failed.state, "needs_attention");
          assert.include(
            Arr.map(
              Arr.filter(failed.steps, (step) => step.state === "needs_attention"),
              (step) => step.tag,
            ),
            RECIPE_STEPS.step,
          );
          // A node restart puts back what `stopWriters` stopped while the operation waits.
          yield* operationRunner.resumeAll;
          assert.strictEqual((yield* theGame(node)).observedState, "running");
          assert.strictEqual((yield* recover(node, operationId, decision)).status, 200);
          const done = yield* operationRunner.awaitOperation(operationId);
          if (decision === "abandon") {
            assert.strictEqual(done.state, "cancelled");
            assert.include(done.error ?? "", "bak_");
          } else {
            assert.strictEqual(done.state, "done", done.error ?? "");
            assert.deepStrictEqual(seen, [["exited"], ["exited"]]);
          }
          assert.strictEqual((yield* theGame(node)).observedState, "running");
        }),
        {
          onHelper: Effect.fn("onHelper")(function* (resolved) {
            if (!armed || resolved.labels[Label.kind] !== "installer") return Option.none();
            const states = yield* serverStates;
            seen.push(states);
            return seen.length === 1
              ? Option.some({ exitCode: 1, logs: "interrupted recipe" })
              : Option.none();
          }),
        },
      );
    },
  );

  it.effect("blocks an installer while a container alloco does not own mounts the volume", () => {
    let armed = false;
    let installers = 0;
    return booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const paper = yield* created(node, game(node));
        const engine = yield* Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        const [server] = yield* engine
          .listContainers({ [Label.unit]: paper.id })
          .pipe(Effect.orDie);
        assert.isDefined(server);
        if (server === undefined) return;
        const inspected = yield* engine.inspectContainer(server.id).pipe(Effect.orDie);
        const data = Arr.findFirst(inspected.mounts, (mount) => mount.type === "volume");
        assert.isTrue(Option.isSome(data));
        if (Option.isNone(data) || data.value.name === null) return;
        yield* control.plantForeignContainer(
          "someones-sidecar",
          {},
          {
            mounts: [{ type: "volume", name: data.value.name, target: "/data" }],
          },
        );
        armed = true;
        const operationId = yield* recipeRun(node, paper.id, "update");
        const refused = yield* (yield* OperationRunner).awaitOperation(operationId);
        assert.strictEqual(refused.state, "failed");
        assert.include(refused.error ?? "", "someones-sidecar");
        assert.strictEqual(installers, 0);
      }),
      {
        onHelper: (resolved) =>
          Effect.sync(() => {
            if (armed && resolved.labels[Label.kind] === "installer") installers += 1;
            return Option.none();
          }),
      },
    );
  });
});
