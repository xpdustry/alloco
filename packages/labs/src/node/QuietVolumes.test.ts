import type { Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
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

const retry = (node: Node, operationId: Ids.OperationId) =>
  node.send(`/v1/operations/${operationId}/recover`, {
    method: "POST",
    cookie: node.cookie,
    json: { decision: "retry" },
  });

layer(TestStore.platform, { buildPerTest: true })("quiet volumes", (it) => {
  it.effect.each(["update", "reinstall"] as const)(
    "%s keeps an interrupted installer stopped after Abandon and clears it on a successful retry",
    (phase) => {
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
          yield* operationRunner.resumeAll;
          const stopped = yield* serverStates;
          assert.deepStrictEqual(stopped, ["exited"]);
          const guards = () =>
            TestAccess.select`SELECT count(*) FROM volume WHERE interrupted_write IS NOT NULL AND restore_safety_id IS NOT NULL`;
          const guarded = yield* guards();
          assert.deepStrictEqual(guarded, [[1]]);
          assert.strictEqual((yield* retry(node, operationId)).status, 200);
          const done = yield* operationRunner.awaitOperation(operationId);
          assert.strictEqual(done.state, "done", done.error ?? "");
          const cleared = yield* guards();
          assert.deepStrictEqual(cleared, [[0]]);
          assert.deepStrictEqual(seen, [["exited"], ["exited"]]);
          assert.strictEqual((yield* theGame(node)).observedState, "running");

          seen.length = 0;
          const again = yield* recipeRun(node, paper.id, phase);
          const interrupted = yield* operationRunner.awaitOperation(again);
          assert.strictEqual(interrupted.state, "needs_attention");
          const abandoned = yield* operationRunner.recover(node.admin, again, "abandon");
          assert.strictEqual(abandoned.state, "cancelled", abandoned.error ?? "");
          const remains = yield* guards();
          assert.deepStrictEqual(remains, [[1]]);
          const after = yield* serverStates;
          assert.deepStrictEqual(after, ["exited"]);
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
