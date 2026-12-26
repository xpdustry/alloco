import { Ownership, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import { Projects } from "#catalog/ProjectService.ts";
import { Units } from "#catalog/UnitService.ts";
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

const encodeSpec = Schema.encodeEffect(Schema.fromJsonString(ContainerSpec.UnitSpec));

const contextOf = (
  operationId: Ids.OperationId,
  commits: CommitCoordinator["Service"],
): StepDefinitions.StepContext => ({
  operationId,
  stepIdx: 0,
  attempt: 1,
  holdUnit: () => Effect.die("unexpected unit hold"),
  recordWriterStates: () => Effect.void,
  runWorker: () => Effect.die("the wipe runs no worker"),
  createWorker: () => Effect.die("the wipe makes no worker"),
  discardWorker: Effect.die("the wipe makes no worker"),
  note: () => Effect.die("the wipe notes nothing"),
  commitStepData: <A, E>(body: StepDefinitions.StepBody<A, never, E>) =>
    commits.commit<A, E | SqlError.SqlError>(body),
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
        const commits = yield* CommitCoordinator;
        const wiping = yield* Effect.forkChild(
          wipe.run(
            contextOf(operation, commits),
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
        assert.strictEqual(still.incomplete?.operation, operation);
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
        const commits = yield* CommitCoordinator;
        const refused = yield* Effect.flip(
          stopWriters.run(contextOf(operation, commits), recorded),
        );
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
      const values = yield* RecipeSteps.recipeValues(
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
    }),
  );
});
