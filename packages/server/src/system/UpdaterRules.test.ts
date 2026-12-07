/**
 * Updater rules a mutation run found untested: a rollback puts back the database and launch
 * settings only while each copy is still the bytes it recorded, no candidate starts beside an old
 * node that outlived its stop, and only the previous build answering ends a rollback.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { FakeSelfContainersControl } from "#engine/FakeSelfContainers.ts";
import { ContainerId } from "#engine/Objects.ts";
import { SelfContainers } from "#engine/SelfContainers.ts";

import { drive, layer as world, POLL, TARGET, UpdateWorld } from "./TestUpdater.ts";
import { sha256Of } from "./UpdateParts.ts";
import * as Updater from "./Updater.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

const runOf = (target: Updater.Target | undefined) =>
  Effect.flatMap(UpdateWorld, ({ dataDir }) =>
    Updater.run({
      dataDir,
      updateId: "upd-copies",
      target,
      settingsFile: `${dataDir}/launch.json`,
      deadlineSeconds: 3,
      settleSeconds: 3,
      container: "alloco",
      pollEvery: POLL,
      stopTimeoutSeconds: 5,
    }),
  );

const runOnce = (target: Updater.Target | undefined) => drive(runOf(target));

/**
 * Runs an update that waits on the engine alone, a poll's worth of test time at a go, each once
 * the update is done or sleeps: between two sleeps it reads and copies real files, which no count
 * of clock steps outlasts on a busy machine.
 */
const runPolling = Effect.fn("runPolling")(function* (target: Updater.Target | undefined) {
  const fiber = yield* Effect.forkChild(runOf(target));
  const asleep = TestClock.testClockWith((clock) =>
    clock.withLive(
      Effect.repeat(Effect.sleep("1 millis"), {
        until: () => fiber.pollUnsafe() !== undefined || clock.stateUnsafe().sleeps.length > 0,
      }),
    ),
  );
  while (fiber.pollUnsafe() === undefined) {
    yield* asleep;
    yield* TestClock.adjust(POLL);
  }
  return yield* Fiber.await(fiber);
});

const stageOf = (dataDir: string) =>
  Effect.map(UpdateRecord.read(dataDir), (record) => Option.getOrUndefined(record)?.stage);

const failedTags = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.flatMap((reason) =>
        reason._tag === "Fail" &&
        typeof reason.error === "object" &&
        reason.error !== null &&
        "_tag" in reason.error
          ? [String(reason.error._tag)]
          : [],
      )
    : [];

describe("Updater rules", () => {
  it.effect.each([UpdateRecord.DATABASE_COPY, UpdateRecord.SETTINGS_COPY])(
    "refuses a rollback from a %s that changed since it was copied, leaving the live files",
    (copy) =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        const fs = yield* FileSystem.FileSystem;
        // The candidate never answers: the update rolls back, and dies once that is recorded.
        node.script.newNode = "down";
        node.script.dieAfterRecording = (record) => record.stage === "rolling_back";
        const crashed = yield* runOnce(TARGET);
        assert.isTrue(Exit.isFailure(crashed));
        node.script.dieAfterRecording = undefined;
        yield* fs.writeFileString(`${node.dataDir}/${copy}`, "changed since it was copied");
        const database = yield* sha256Of(`${node.dataDir}/alloco.db`);
        const settings = yield* fs.readFileString(`${node.dataDir}/launch.json`);

        const exit = yield* runOnce(undefined);

        assert.deepStrictEqual(failedTags(exit), ["UpdateStepFailed"], String(exit));
        const stage = yield* stageOf(node.dataDir);
        const databaseAfter = yield* sha256Of(`${node.dataDir}/alloco.db`);
        const settingsAfter = yield* fs.readFileString(`${node.dataDir}/launch.json`);
        assert.deepStrictEqual(
          [stage, databaseAfter, settingsAfter],
          ["rolling_back", database, settings],
        );
      }).pipe(Effect.provide(world)),
  );

  it.effect("meets Docker's refusal to update a container its restart policy is restarting", () =>
    Effect.gen(function* () {
      const control = yield* FakeSelfContainersControl;
      const engine = yield* SelfContainers;
      control.seed({
        id: "c-looping",
        name: "alloco-looping",
        image: "alloco:looping",
        running: false,
        restarting: true,
        restartPolicy: "always",
        labels: {},
        env: {},
      });
      const refused = yield* Effect.flip(
        engine.setRestartPolicy(ContainerId.make("c-looping"), "no"),
      );
      assert.strictEqual(refused._tag, "EngineConflict");
    }).pipe(Effect.provide(world)),
  );

  it.effect("starts no candidate while the old node still runs after its stop", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const containers = yield* FakeSelfContainersControl;
      node.script.oldSurvivesStop = true;
      const exit = yield* runPolling(TARGET);
      assert.deepStrictEqual(failedTags(exit), ["UpdateStepFailed"], String(exit));
      assert.notInclude(containers.calls(), "create:alloco");
    }).pipe(Effect.provide(world)),
  );

  it.effect("never records a rollback while another build answers as the previous node", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      node.script.newNode = "down";
      node.script.oldBuild = "sha256:other";
      const exit = yield* runOnce(TARGET);
      assert.deepStrictEqual(failedTags(exit), ["UpdateStepFailed"], String(exit));
      const stage = yield* stageOf(node.dataDir);
      assert.strictEqual(stage, "awaiting_previous");
    }).pipe(Effect.provide(world)),
  );
});
