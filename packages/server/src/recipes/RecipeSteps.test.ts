import { Ownership, Ids } from "@alloco/contract";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import { Projects } from "#catalog/ProjectService.ts";
import { Units } from "#catalog/UnitService.ts";
import { Variables } from "#catalog/VariableService.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import * as Volumes from "#storage/VolumeService.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as ContainerSpec from "#units/ContainerSpec.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import * as Parser from "./format/Parser.ts";
import * as RecipeSteps from "./RecipeSteps.ts";

const IMAGE = "registry.example/paper@sha256:abc";

const RECIPE = `
slug: paper
name: Paper
runtime:
  image: ${IMAGE}
  user: { uid: 1000, gid: 1000 }
  cmd: ["java", "-jar", "paper.jar"]
  workingDir: /data
volumes:
  - name: world
    target: /data
wipe:
  - volume: world
    path: cache
install:
  - name: Download
    shell: { script: "echo installing" }
`;

const Pinned = Schema.Struct({ sealed: Schema.Array(Ids.SecretVersionId) });
type Pinned = typeof Pinned.Type;
const isPinned = Schema.is(Pinned);

const encodeSpec = Schema.encodeEffect(Schema.fromJsonString(ContainerSpec.UnitSpec));

const contextOf = (operationId: Ids.OperationId): StepDefinitions.StepContext => ({
  operationId,
  stepIdx: 0,
  attempt: 1,
  holdUnit: () => Effect.die("unexpected unit hold"),
  recordWriterStates: () => Effect.void,
  runWorker: () => Effect.die("the wipe runs no worker"),
  commitStepData: () => Effect.die("the wipe commits nothing"),
});

const noState = (input: unknown): StepDefinitions.JournaledState => ({
  input,
  read: Effect.succeedNone,
  commit: () => Effect.die("the wipe keeps no checkpoint"),
});

/** A game made from the recipe, its world volume prepared at `/data`. */
const recipeGame = Effect.fn("recipeGame")(function* (
  world: TestLifecycle.World,
  yaml: string = RECIPE,
) {
  const project = yield* (yield* Projects).create(world.admin, world.org, { name: "games" });
  const unit = yield* (yield* Units).create(world.admin, project.id, {
    name: "paper",
    kind: "game",
    limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 256 },
  });
  const volume = yield* (yield* Volumes.Volumes).create(world.admin, project.id, {
    name: "world",
    capBytes: 64 * 1024 * 1024,
    ownerUid: 1000,
    ownerGid: 1000,
  });
  const directory = yield* TestLifecycle.mount(unit.id, volume.id, "/data");
  yield* TestLifecycle.engineVolume(volume.id, "alloco.test.world");
  const recipe = yield* Ids.make("rcp");
  const revision = yield* Ids.make("rcv");
  const spec = yield* Ids.make("spc");
  const json = yield* Effect.orDie(
    encodeSpec({
      image: "registry.example/paper:1.21",
      user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
      cmd: ["java", "-jar", "paper.jar"],
    }),
  );
  const allocation = volume.allocation?.id;
  const commits = yield* CommitCoordinator;
  yield* commits.commit(
    WriteSql.use((sql) =>
      Effect.gen(function* () {
        yield* sql`
        INSERT INTO recipe (id, slug, name, created_at, updated_at)
        VALUES (${recipe}, 'paper', 'Paper', 0, 0)
      `;
        yield* sql`
        INSERT INTO recipe_revision (id, recipe_id, number, yaml, hash, created_at)
        VALUES (${revision}, ${recipe}, 1, ${yaml}, 'hash', 0)
      `;
        yield* sql`
        INSERT INTO effective_spec
          (id, unit_id, image_ref, image_digest, spec_json, hash, recipe_revision_id, created_at)
        VALUES (${spec}, ${unit.id}, ${IMAGE}, ${IMAGE}, ${json}, 'hash', ${revision}, 0)
      `;
        yield* sql`UPDATE unit SET desired_spec_id = ${spec} WHERE id = ${unit.id}`;
        if (allocation !== undefined) {
          yield* VolumeRows.recordPreparation(allocation, { engineVolume: "alloco.test.world" });
        }
        return { result: undefined };
      }),
    ),
  );
  return { unit: unit.id, volume: volume.id, directory, revision };
});

layer(TestStore.platform, { buildPerTest: true })("recipes/RecipeSteps", (it) => {
  it.effect("wipes only once a direct write into the volume already under way is done", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const game = yield* recipeGame(world);
        yield* TestLifecycle.writeFile(`${game.directory}/cache/chunk`, "stale");
        yield* TestLifecycle.writeFile(`${game.directory}/level.dat`, "kept");
        const writes = yield* VolumeWrites;
        const held = yield* Deferred.make<void>();
        const writing = yield* Effect.forkChild(writes.direct(game.volume, Deferred.await(held)), {
          startImmediately: true,
        });

        const steps = yield* Effect.provide(
          Effect.service(RecipeSteps.RecipeSteps),
          RecipeSteps.layer,
        );
        const wipe = steps.steps[RecipeSteps.RECIPE_STEPS.wipe];
        assert.isDefined(wipe);
        const operation = yield* Ids.make("op");
        const wiping = yield* Effect.forkChild(
          wipe.run(
            contextOf(operation),
            noState({ unitId: game.unit, recipeRevisionId: game.revision }),
          ),
        );
        yield* Effect.repeat(Effect.yieldNow, { times: 100 });
        assert.isUndefined(wiping.pollUnsafe(), "the wipe waits for the write");
        const before = yield* TestLifecycle.onHost(`${game.directory}/cache/chunk`);
        assert.strictEqual(before, "stale");

        yield* Deferred.succeed(held, undefined);
        yield* Fiber.join(writing);
        yield* Fiber.join(wiping);
        const after = yield* TestLifecycle.onHost(`${game.directory}/cache`);
        assert.isUndefined(after);
        const kept = yield* TestLifecycle.onHost(`${game.directory}/level.dat`);
        assert.strictEqual(kept, "kept");
        const readDb = yield* ReadDb;
        const still = yield* readDb.read(VolumeRows.fetchVolume(game.volume));
        assert.strictEqual(still.id, game.volume);
      }),
    ),
  );

  it.effect("refuses a recorded writer that is no unit before stopping anything", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const game = yield* recipeGame(world);
        const steps = yield* Effect.provide(
          Effect.service(RecipeSteps.RecipeSteps),
          RecipeSteps.layer,
        );
        const stopWriters = steps.steps[RecipeSteps.RECIPE_STEPS.stopWriters];
        assert.isDefined(stopWriters);
        const recorded: StepDefinitions.JournaledState = {
          input: { unitId: game.unit, volumeIds: [game.volume] },
          read: Effect.succeedSome({
            writers: [{ writer: "bogus", quiesced: "stopped", resumeTo: "running" }],
          }),
          commit: () => Effect.die("a refused checkpoint is never rewritten"),
        };
        const operation = yield* Ids.make("op");
        const refused = yield* Effect.flip(stopWriters.run(contextOf(operation), recorded));
        assert.strictEqual(refused._tag, "StepFailed");
        assert.include(refused.message, "Cannot read saved step progress");
      }),
    ),
  );

  it.effect("keeps a server's secret a secret where the recipe calls the variable plain", () =>
    Effect.gen(function* () {
      const parsed = Parser.parse(`${RECIPE}\nvariables:\n  DATABASE_URL: {}\n  MODE: {}\n`);
      if (Result.isFailure(parsed)) return assert.fail(parsed.failure.message);
      const password = Ids.SecretVersionId.make("scv_00000000000000000000000001");
      const { values, opened } = yield* RecipeSteps.recipeValues(
        parsed.success.recipe,
        [
          { key: "DATABASE_URL", value: { kind: "secret", version: password } },
          { key: "MODE", value: { kind: "value", value: "survival" } },
        ],
        new Map([[password, Redacted.make("pg://u:hunter2@db/app")]]),
      );
      const url = values["DATABASE_URL"];
      assert.isTrue(url !== undefined && typeof url !== "string", "it stays a secret");
      assert.strictEqual(typeof url === "string" ? undefined : url?.version, password);
      assert.strictEqual(values["MODE"], "survival");
      assert.deepStrictEqual(Arr.map(opened, Redacted.value), [
        "pg://u:hunter2@db/app",
        "pg://u:hunter2@db/app",
      ]);
    }),
  );

  it.effect(
    "pins the versions a recipe worker ran with, scrubbing a resumed one's logs of them",
    () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const game = yield* recipeGame(
            world,
            `${RECIPE}\nvariables:\n  RCON_PASSWORD: { secret: true }\n`,
          );
          const rotate = (value: string) =>
            Effect.flatMap(Variables, (variables) =>
              variables.edit(world.admin, { kind: "unit", id: game.unit }, [
                { op: "set", key: "RCON_PASSWORD", kind: "secret", value },
              ]),
            );
          const steps = yield* Effect.provide(
            Effect.service(RecipeSteps.RecipeSteps),
            RecipeSteps.layer,
          );
          const step = steps.steps[RecipeSteps.RECIPE_STEPS.step];
          assert.isDefined(step);
          const commits = yield* CommitCoordinator;
          const operation = yield* TestLifecycle.stuckOperation(world.admin, game.unit);
          const input = {
            unitId: game.unit,
            recipeRevisionId: game.revision,
            phase: "install",
            index: 0,
            workerImage: IMAGE,
          };

          /** One attempt at the step from `recorded`: what it pinned, and what its worker was handed. */
          const attempt = Effect.fn("attempt")(function* (recorded: Pinned | undefined) {
            let state: unknown = recorded;
            const events: Array<string> = [];
            const requests: Array<StepDefinitions.StepWorkerRequest> = [];
            const context: StepDefinitions.StepContext = {
              ...contextOf(operation),
              commitStepData: <A, E>(body: StepDefinitions.StepBody<A, never, E>) =>
                commits.commit<A, E | SqlError.SqlError>(body),
              runWorker: (request) =>
                Effect.sync(() => {
                  events.push("worker");
                  requests.push(request);
                  return { containerId: ContainerId.make("worker"), exitCode: 0, logs: "" };
                }),
            };
            const journaled: StepDefinitions.JournaledState = {
              input,
              read: Effect.sync(() => Option.fromUndefinedOr(state)),
              commit: <A, E>(body: StepDefinitions.StepBody<A, unknown, E>) =>
                commits.commit<A, E | SqlError.SqlError>(
                  Effect.map(body, (committed) => {
                    events.push("checkpoint");
                    state = committed.checkpoint;
                    return { result: committed.result };
                  }),
                ),
            };
            yield* step.run(context, journaled);
            const [request] = requests;
            return {
              pinned: isPinned(state) ? state.sealed : [],
              events,
              redact: Arr.map(request?.redact ?? [], Redacted.value),
              withholdLogs: request?.withholdLogs === true,
            };
          });

          yield* rotate("first-password");
          const first = yield* attempt(undefined);
          assert.deepStrictEqual(first.events, ["checkpoint", "worker"], "pinned before it runs");
          assert.strictEqual(first.pinned.length, 1);
          assert.include(first.redact, "first-password");

          yield* rotate("second-password");
          const resumed = yield* attempt({ sealed: first.pinned });
          assert.strictEqual(resumed.pinned.length, 2, "the new version pinned beside the old");
          assert.includeMembers(resumed.redact, ["first-password", "second-password"]);
          assert.isFalse(resumed.withholdLogs);

          const again = yield* attempt({ sealed: resumed.pinned });
          assert.deepStrictEqual(again.events, ["worker"], "nothing new to pin");

          const lost = yield* attempt({
            sealed: [Ids.SecretVersionId.make("scv_0000000000000000000000000z")],
          });
          assert.isTrue(lost.withholdLogs, "a version that cannot be opened withholds its logs");
        }),
      ),
  );
});
