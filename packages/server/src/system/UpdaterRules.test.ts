/**
 * Updater rules a mutation run found untested: a rollback puts back the database and launch
 * settings only while each copy is still the bytes it recorded, no candidate starts beside an old
 * node that outlived its stop, and only the previous build answering ends a rollback.
 */
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import { FakeSelfContainersControl } from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import {
  drive,
  liveUntil,
  layer as world,
  POLL,
  TARGET,
  UpdateWorld,
  both,
  run,
} from "./TestUpdater.ts";
import { sha256Of } from "./UpdateParts.ts";
import type * as Updater from "./Updater.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

const runOf = (target: Updater.Target | undefined) =>
  Effect.flatMap(UpdateWorld, ({ dataDir }) =>
    run({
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
    liveUntil(() => fiber.pollUnsafe() !== undefined || clock.stateUnsafe().sleeps.length > 0),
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

both("Updater rules", () => {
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

  it.effect("retries removing both nodes when each shim misses one stop and one look", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const containers = yield* SelfContainers;
      const missed = new Set<string>();
      const missOnce = <A, E, R>(what: string, call: Effect.Effect<A, E, R>) =>
        Effect.suspend((): Effect.Effect<A, E | EngineOffline, R> => {
          if (missed.has(what)) return call;
          missed.add(what);
          return Effect.andThen(
            Queue.offer(node.answered, { url: what, pending: new Set() }),
            EngineOffline.make({ operation: what, cause: "slow shim" }),
          );
        });
      let isRollingBack = false;
      const slow = SelfContainers.of({
        ...containers,
        stop: (id, options) => missOnce(`stop ${id}`, containers.stop(id, options)),
        inspect: (ref) =>
          isRollingBack ? missOnce("look", containers.inspect(ref)) : containers.inspect(ref),
      });
      node.script.newNode = "other-build";
      node.script.dieAfterRecording = (record) => record.stage === "rolling_back";
      yield* runOnce(TARGET).pipe(Effect.provideService(SelfContainers, slow));
      node.script.dieAfterRecording = undefined;
      isRollingBack = true;
      const exit = yield* runOnce(undefined).pipe(Effect.provideService(SelfContainers, slow));
      assert.isTrue(Exit.isSuccess(exit), String(exit));
      assert.deepStrictEqual([...missed], ["stop old-1", "look", "stop new-1"]);
      const stage = yield* stageOf(node.dataDir);
      assert.strictEqual(stage, "rolled_back");
    }).pipe(Effect.provide(world)),
  );

  it.effect("brings the previous node back when containerd misses each question once", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const containers = yield* SelfContainers;
      const engine = yield* FakeSelfContainersControl;
      const missed: Array<string> = [];
      const offline = (what: string) =>
        Effect.andThen(
          Queue.offer(node.answered, { url: what, pending: new Set() }),
          EngineOffline.make({ operation: what, cause: "no answer" }),
        );
      const isFirst = (what: string) => {
        if (missed.includes(what)) return false;
        missed.push(what);
        return true;
      };
      const flaky = SelfContainers.of({
        ...containers,
        inspectImage: (ref) =>
          Effect.suspend(() =>
            isFirst("image") ? offline("image") : containers.inspectImage(ref),
          ),
        // The container is made, and only the answer is lost.
        create: (spec) =>
          Effect.tap(containers.create(spec), () =>
            isFirst("create") ? offline("create") : Effect.void,
          ),
        start: (id) =>
          Effect.suspend(() => (isFirst("start") ? offline("start") : containers.start(id))),
      });
      node.script.newNode = "other-build";
      node.script.dieAfterRecording = (record) => record.stage === "awaiting_previous";
      yield* runOnce(TARGET);
      node.script.dieAfterRecording = undefined;
      const exit = yield* runOnce(undefined).pipe(Effect.provideService(SelfContainers, flaky));
      assert.isTrue(Exit.isSuccess(exit), String(exit));
      assert.deepStrictEqual(missed, ["image", "create", "start"]);
      assert.lengthOf(engine.all(), 1);
      const stage = yield* stageOf(node.dataDir);
      assert.strictEqual(stage, "rolled_back");
    }).pipe(Effect.provide(world)),
  );

  it.effect("changes no node when a new update is refused after an earlier one", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const fs = yield* FileSystem.FileSystem;
      const engine = yield* FakeSelfContainersControl;
      yield* runOnce(TARGET);
      const earlier = yield* UpdateRecord.read(node.dataDir);
      assert.strictEqual(Option.getOrUndefined(earlier)?.stage, "done");
      // Another node of this host, which its operator keeps from restarting.
      engine.seed({
        id: "other-1",
        name: "alloco-b",
        image: "busybox",
        running: true,
        restartPolicy: "no",
        labels: {},
        env: {},
      });
      const settingsFile = `${node.dataDir}/other.json`;
      const text = yield* fs.readFileString(`${node.dataDir}/launch.json`);
      yield* fs.writeFileString(
        settingsFile,
        text.replace(/"name":\s*"alloco"/u, '"name":"alloco-b"'),
      );
      const before = engine.calls().length;
      const exit = yield* drive(
        run({
          dataDir: node.dataDir,
          updateId: "upd-next",
          target: TARGET,
          settingsFile,
          container: "alloco",
          pollEvery: POLL,
        }),
      );
      assert.isTrue(Exit.isFailure(exit), String(exit));
      assert.deepStrictEqual(
        engine
          .calls()
          .slice(before)
          .filter((call) => !/^(?:inspect|list)/u.test(call)),
        [],
      );
      assert.strictEqual(engine.byName("alloco-b")?.restartPolicy, "no");
      const kept = yield* UpdateRecord.read(node.dataDir);
      assert.deepStrictEqual(kept, earlier);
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
