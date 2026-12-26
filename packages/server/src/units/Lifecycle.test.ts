import { FileMode, Ids } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import * as VolumeStartLocks from "@alloco/core/locks/VolumeStartLocks.ts";
import * as ConsoleBrokerLayer from "@alloco/runtime/console/ConsoleBroker.ts";
import * as Cgroups from "@alloco/runtime/engine/Cgroups.ts";
import { envLines } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineOffline, EngineNotFound } from "@alloco/runtime/engine/EngineErrors.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import * as ProjectQuota from "@alloco/runtime/host/ProjectQuota.ts";
import { QuotaGuard } from "@alloco/runtime/host/QuotaGuard.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as TestAccess from "#access/TestAccess.ts";
import { Projects } from "#catalog/ProjectService.ts";
import * as UnitConfig from "#catalog/UnitConfig.ts";
import { Units } from "#catalog/UnitService.ts";
import { Variables } from "#catalog/VariableService.ts";
import * as Holds from "#ops/Holds.ts";
import { holdUnit } from "#ops/Holds.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestOps from "#ops/TestOps.ts";
import { KeyPatches } from "#storage/KeyPatches.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import { Volumes } from "#storage/VolumeService.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { MetricsLoop } from "#system/MetricsLoop.ts";
import { NodeSelf } from "#system/NodeContainer.ts";
import { NodeProbe } from "#system/NodeProbe.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import { EngineWatcher } from "./EngineWatcher.ts";
import { DISK_LIMIT_CAUSE, HALTED_CAUSE, RECOVERING_CAUSE } from "./reconciler/Causes.ts";
import * as ReconcileRows from "./reconciler/ReconcileRows.ts";
import { expectValue } from "./TestLifecycle.ts";
import {
  awaitActivity,
  awaitStarted,
  budgetOf,
  check,
  expectRuntime,
  containerOf,
  desire,
  emitAt,
  exactRuns,
  historyOf,
  holdByOperation,
  IMAGE,
  isRunning,
  killedInto,
  MANAGED,
  MiB,
  mount,
  onMachine,
  onNode,
  recorded,
  runsOf,
  runtimeOf,
  runningServer,
  server,
  SPEC,
  startNow,
  startsOf,
  stopNow,
  toMinuteBoundary,
  unitIs,
  volume,
  wantRunning,
  WAIT_MS,
  write,
  zone,
} from "./TestLifecycleHarness.ts";
import * as UnitContainersLayer from "./UnitContainers.ts";
import { UnitContainers } from "./UnitContainers.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

layer(TestStore.platform, { buildPerTest: true })("lifecycle", (it) => {
  it.effect(
    "restarts what ran through a reboot under lowered budgets, and refuses a fresh start over them",
    () =>
      Effect.gen(function* () {
        const { boot, arrive } = yield* onMachine();
        const { first, second, admin } = yield* Effect.gen(function* () {
          const scene = yield* arrive;
          const control = yield* FakeEngineControl;
          const first = yield* server(scene, "first");
          const second = yield* server(scene, "second");
          yield* startNow(first.id);
          yield* startNow(second.id);
          yield* write(
            WriteSql.use(
              (sql) =>
                sql`UPDATE organisation SET budget_cpu_millis = 1500, budget_memory_bytes = ${1536 * MiB} WHERE id = ${scene.org}`,
            ),
          );
          yield* control.reboot;
          return { first: first.id, second: second.id, admin: scene.admin };
        }).pipe(boot);
        yield* Effect.gen(function* () {
          const watcher = yield* EngineWatcher;
          yield* watcher.onEngineBack;
          yield* recorded;
          // A lowered budget never evicts what ran: both start again.
          for (const unitId of [first, second]) {
            assert.strictEqual((yield* runtimeOf(unitId)).state, "running");
            yield* expectValue(runsOf(unitId), [
              [1, "engine restart"],
              [2, null],
            ]);
            assert.strictEqual((yield* budgetOf(unitId)).length, 1);
          }
          yield* expectValue(startsOf, 4);
          yield* stopNow(admin, second);
          yield* expectValue(budgetOf(second), []);
          const refused = yield* Effect.flip(startNow(second));
          assert.strictEqual(refused._tag, "BudgetExceeded");
          yield* expectRuntime(second, { state: "stopped", run: null });
          yield* stopNow(admin, first);
          yield* expectValue(TestOps.budgetHolds, []);
        }).pipe(boot);
      }),
  );

  it.effect(
    "waits for the engine to finish recovering when it lost its volume records, then starts",
    () =>
      Effect.gen(function* () {
        const { outside, boot, arrive } = yield* onMachine();
        const paper = yield* Effect.gen(function* () {
          const scene = yield* arrive;
          const paper = yield* server(scene, "paper");
          const data = yield* volume(scene, "paper-data");
          yield* mount(paper.id, data.id, "/data");
          yield* startNow(paper.id);
          yield* recorded;
          const container = yield* containerOf(paper.id);
          return { id: paper.id, container, volume: data.id, directory: data.directory };
        }).pipe(boot);
        // A move to a new engine: the files stay, the engine's records do not.
        yield* Effect.gen(function* () {
          const engine = yield* Engine;
          const control = yield* FakeEngineControl;
          yield* control.reboot;
          yield* engine.removeContainer(paper.container, { force: true });
          const [found] = yield* engine.listVolumes({ [Label.volume]: paper.volume });
          if (found === undefined) return assert.fail("the volume has no engine volume");
          yield* engine.removeVolume(found.name);
          yield* (yield* FakeHostControl).addFile(`${paper.directory}/world.dat`);
        }).pipe(Effect.provide(outside));
        yield* Effect.gen(function* () {
          const starts = yield* startsOf;
          yield* (yield* UnitReconciler).boot;
          yield* unitIs(paper.id, (unit) => unit.state === "waiting" || unit.state === "stopped");
          yield* recorded;
          yield* expectRuntime(paper.id, { state: "waiting", cause: RECOVERING_CAUSE });
          yield* expectValue(startsOf, starts);
          yield* (yield* EngineWatcher).onEngineBack;
          yield* unitIs(paper.id, (unit) => unit.state === "running");
          yield* check(historyOf(paper.id), (verbs) =>
            assert.notInclude(verbs, "unit.start.failed"),
          );
        }).pipe(boot);
      }),
  );

  it.effect("holds no budget for a server it cannot afford while the engine recovers", () =>
    Effect.gen(function* () {
      const { boot, arrive } = yield* onMachine();
      const { first, second } = yield* Effect.gen(function* () {
        const scene = yield* arrive;
        yield* write(
          WriteSql.use(
            (sql) =>
              sql`UPDATE organisation SET budget_cpu_millis = 1000, budget_memory_bytes = ${1024 * MiB} WHERE id = ${scene.org}`,
          ),
        );
        const first = yield* server(scene, "first");
        const second = yield* server(scene, "second");
        yield* startNow(first.id);
        yield* wantRunning([second.id]);
        yield* (yield* FakeEngineControl).reboot;
        return { first: first.id, second: second.id };
      }).pipe(boot);
      yield* Effect.gen(function* () {
        yield* (yield* UnitReconciler).boot;
        yield* recorded;
        yield* expectValue(budgetOf(second), []);
        yield* (yield* EngineWatcher).onEngineBack;
        yield* unitIs(first, (unit) => unit.state === "running");
        yield* recorded;
        yield* expectValue(budgetOf(second), []);
        assert.notStrictEqual((yield* runtimeOf(second)).state, "running");
      }).pipe(boot);
    }),
  );

  it.effect(
    "adopts a server restarted by hand, whether alloco watched it or was down: no crash counted",
    () =>
      Effect.gen(function* () {
        const { outside, boot, arrive } = yield* onMachine();
        const byHand = (id: ContainerId) =>
          Effect.flatMap(Engine, (engine) =>
            Effect.andThen(
              engine.stopContainer(id, { timeoutSeconds: 1 }),
              engine.startContainer(id),
            ),
          );
        const restartedOutside = Effect.fn("restartedOutside")(function* (
          unitId: Ids.UnitId,
          id: ContainerId,
          generation: number,
        ) {
          yield* unitIs(unitId, (unit) => unit.run?.generation === generation);
          const unit = yield* runtimeOf(unitId);
          assert.deepInclude(unit, {
            state: "running",
            wanted: "running",
            containerId: id,
          });
          const runs = yield* runsOf(unitId);
          assert.deepStrictEqual(
            Arr.last(runs).pipe(Option.map(([, cause]) => cause)),
            Option.some(null),
          );
          const history = yield* historyOf(unitId);
          assert.include(history, "unit.restarted.outside");
          assert.notInclude(history, "unit.halted");
        });
        const paper = yield* Effect.gen(function* () {
          const scene = yield* arrive;
          const reconciler = yield* UnitReconciler;
          const paper = yield* runningServer(scene, "paper");
          const id = yield* containerOf(paper.id);
          const activity = yield* reconciler.activity;
          yield* awaitStarted(activity, [id]);

          // Watched: the same container, a newer StartedAt.
          yield* byHand(id);
          yield* restartedOutside(paper.id, id, 2);
          yield* recorded;
          yield* check(scene.logged, (actual) => assert.include(actual, "unit.reconcile"));
          return { id: paper.id, container: id };
        }).pipe(boot);

        // Down: nothing says how its run ended, and the container says what runs now.
        yield* byHand(paper.container).pipe(Effect.provide(outside));
        yield* TestClock.adjust(1);
        yield* Effect.gen(function* () {
          yield* (yield* UnitReconciler).boot;
          yield* (yield* EngineWatcher).onEngineBack;
          yield* recorded;
          yield* restartedOutside(paper.id, paper.container, 3);
          yield* expectValue(runsOf(paper.id), [
            [1, "manual stop"],
            [2, "unknown"],
            [3, null],
          ]);
        }).pipe(boot);
      }),
  );

  it.effect(
    "judges a server adopted after alloco restarts: a crash restarts it, a stop by hand keeps it stopped",
    () =>
      Effect.gen(function* () {
        const { boot, arrive } = yield* onMachine();
        const { crashing, stopping } = yield* Effect.gen(function* () {
          const scene = yield* arrive;
          const crashing = yield* server(scene, "crashing");
          const stopping = yield* server(scene, "stopping");
          yield* startNow(crashing.id);
          yield* startNow(stopping.id);
          yield* recorded;
          return {
            crashing: { id: crashing.id, container: yield* containerOf(crashing.id) },
            stopping: { id: stopping.id, container: yield* containerOf(stopping.id) },
          };
        }).pipe(boot);
        yield* Effect.gen(function* () {
          const supervisor = yield* UnitReconciler;
          const activity = yield* supervisor.activity;
          const control = yield* FakeEngineControl;
          const engine = yield* Engine;
          yield* supervisor.boot;
          yield* control.eventsOpened(2);
          yield* (yield* EngineWatcher).onEngineBack;
          yield* unitIs(crashing.id, (unit) => unit.run !== null);
          yield* unitIs(stopping.id, (unit) => unit.run !== null);

          yield* control.exit(crashing.container, { exitCode: 7 });
          yield* unitIs(crashing.id, (unit) => unit.state === "starting" && unit.run === null);
          yield* TestClock.adjust(1000);
          yield* unitIs(crashing.id, (unit) => unit.run?.generation === 2);
          yield* engine.stopContainer(stopping.container);
          yield* awaitActivity(
            activity,
            (entry) =>
              entry._tag === "observed" &&
              entry.action === "stop" &&
              entry.containerId === stopping.container,
          );
          // A restart by hand would start it again right away: a stop is one that stays down.
          yield* TestClock.adjust("3 seconds");
          yield* unitIs(stopping.id, (unit) => unit.run === null);
          yield* recorded;

          yield* expectValue(runsOf(crashing.id), [
            [1, "crash"],
            [2, null],
          ]);
          yield* expectValue(runsOf(stopping.id), [[1, "manual stop"]]);
          yield* expectRuntime(stopping.id, { state: "stopped", wanted: "stopped" });
          yield* expectValue(budgetOf(stopping.id), []);
          yield* check(budgetOf(crashing.id), (actual) => assert.lengthOf(actual, 1));
          // Both first starts, then the crash restart: the stopped server is not started again.
          yield* expectValue(startsOf, 3);
        }).pipe(boot);
      }),
  );

  it.effect("relinquishes an interrupted crash start before a fresh public Start reconciles", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const activity = yield* supervisor.activity;
      const paper = yield* runningServer(scene, "paper");
      const container = yield* containerOf(paper.id);
      const reached = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      yield* Ref.set(
        scene.hooks.afterStart,
        Option.some(
          Effect.andThen(Deferred.succeed(reached, undefined), Effect.never).pipe(
            Effect.ensuring(Deferred.succeed(cancelled, undefined)),
          ),
        ),
      );
      yield* TestClock.adjust(10);
      yield* (yield* FakeEngineControl).exit(container, { exitCode: 7 });
      yield* awaitActivity(activity, (entry) => entry._tag === "restartScheduled");
      yield* TestClock.adjust(1000);
      yield* Deferred.await(reached);
      yield* supervisor.start(scene.admin, paper.id);
      yield* Deferred.await(cancelled);
      yield* unitIs(paper.id, (unit) => unit.run !== null);
      yield* supervisor.reconcileAll;
      yield* supervisor.reconcileAll;
      yield* recorded;
      const runtime = yield* runtimeOf(paper.id);
      assert.strictEqual(runtime.run?.generation, 2);
      yield* expectValue(exactRuns(paper.id), [
        [1, 0, "crash", 7, 0],
        [2, 1, null, null, 0],
      ]);
      yield* expectValue(startsOf, 2);
      yield* check(budgetOf(paper.id), (actual) => assert.strictEqual(actual.length, 1));
      yield* stopNow(scene.admin, paper.id);
      yield* expectValue(budgetOf(paper.id), []);
    }),
  );

  it.effect.each(["unavailable", "absent"] as const)(
    "does not charge a replayed start with an %s inspect",
    (observation) =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const activity = yield* supervisor.activity;
        const paper = yield* runningServer(scene, "paper");
        const container = yield* containerOf(paper.id);
        const { labels } = yield* (yield* Engine).inspectContainer(container);
        const old = yield* Clock.currentTimeNanos;
        yield* TestClock.adjust(10);
        yield* stopNow(scene.admin, paper.id);
        yield* Ref.set(
          scene.hooks.inspect,
          Option.some({
            id: container,
            result: Effect.fail(
              observation === "unavailable"
                ? EngineOffline.make({
                    operation: "inspect container",
                    cause: "one request failed",
                  })
                : EngineNotFound.make({
                    operation: "inspect container",
                    kind: "container",
                    id: container,
                  }),
            ),
          }),
        );
        yield* emitAt(container, "start", old, labels);
        yield* awaitActivity(
          activity,
          (entry) =>
            entry._tag === "observed" && entry.action === "start" && entry.timeNano === old,
        );
        yield* Ref.set(scene.hooks.inspect, Option.none());
        yield* TestClock.adjust(1000);
        yield* recorded;
        assert.isNull((yield* runtimeOf(paper.id)).run);
        yield* expectValue(exactRuns(paper.id), [[1, 0, "planned stop", 143, 0]]);
        yield* expectValue(budgetOf(paper.id), []);
        yield* check(historyOf(paper.id), (actual) =>
          assert.notInclude(actual, "unit.started.external"),
        );
      }),
  );

  it.effect("does not assign a queued prior exit to a pending start before the engine runs", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const activity = yield* supervisor.activity;
      const paper = yield* runningServer(scene, "paper");
      const container = yield* containerOf(paper.id);
      const { labels } = yield* (yield* Engine).inspectContainer(container);
      yield* TestClock.adjust(10);
      const old = yield* Clock.currentTimeNanos;
      yield* stopNow(scene.admin, paper.id);
      const held = yield* Deferred.make<void>();
      yield* Ref.set(scene.hooks.start, Option.some(held));
      const start = yield* startNow(paper.id).pipe(Effect.forkChild);
      yield* unitIs(paper.id, (unit) => unit.starting);
      yield* emitAt(container, "die", old, { ...labels, exitCode: "143" });
      yield* TestClock.adjust(10);
      yield* Deferred.succeed(held, undefined);
      yield* Fiber.join(start);
      // Told once the unit's pass ran, after the start that held its lock.
      yield* awaitActivity(
        activity,
        (entry) => entry._tag === "observed" && entry.action === "die" && entry.timeNano === old,
      );
      yield* recorded;
      assert.strictEqual((yield* runtimeOf(paper.id)).run?.generation, 2);
      yield* expectValue(exactRuns(paper.id), [
        [1, 0, "planned stop", 143, 0],
        [2, 1, null, null, 0],
      ]);
      yield* stopNow(scene.admin, paper.id);
      yield* TestClock.adjust(60_000);
      yield* expectValue(startsOf, 2);
      yield* expectValue(budgetOf(paper.id), []);
    }),
  );

  it.effect(
    "adopts a start SIGKILLed before its journal in a new process, past its delayed old events",
    () =>
      Effect.gen(function* () {
        const { directory, hooks, logged, outside, boot, arrive } = yield* onMachine();
        const copy = yield* TestStore.dataDir;
        const killed = yield* Effect.gen(function* () {
          const scene = yield* arrive;
          const supervisor = yield* UnitReconciler;
          const activity = yield* supervisor.activity;
          const paper = yield* runningServer(scene, "paper");
          const container = yield* containerOf(paper.id);
          const first = yield* (yield* Engine).inspectContainer(container);
          const oldStart = yield* Clock.currentTimeNanos;
          yield* awaitActivity(
            activity,
            (entry) => entry._tag === "observed" && entry.action === "start",
          );
          yield* TestClock.adjust(10);
          const oldDie = yield* Clock.currentTimeNanos;
          yield* stopNow(scene.admin, paper.id);
          yield* recorded;
          const reached = yield* Deferred.make<void>();
          yield* Ref.set(
            hooks.afterStart,
            Option.some(Effect.andThen(Deferred.succeed(reached, undefined), Effect.never)),
          );
          yield* TestClock.adjust(10);
          yield* startNow(paper.id).pipe(Effect.forkScoped);
          yield* Deferred.await(reached);
          yield* killedInto(directory, copy);
          return {
            unitId: paper.id,
            container,
            labels: first.labels,
            oldStart,
            oldDie,
            admin: scene.admin,
          };
        }).pipe(boot);
        yield* Ref.set(hooks.afterStart, Option.none());
        yield* Effect.gen(function* () {
          const supervisor = yield* UnitReconciler;
          const activity = yield* supervisor.activity;
          // Killed between an engine start and recording its run: the start's intent is all there.
          yield* expectValue(exactRuns(killed.unitId), [[1, 0, "planned stop", 143, 0]]);
          yield* supervisor.boot;
          // Boot 1 opened one events stream; this process's consumer opens the next.
          yield* (yield* FakeEngineControl).eventsOpened(2);
          const delayed = (action: string, timeNano: bigint, attributes = {}) =>
            Effect.andThen(
              emitAt(killed.container, action, timeNano, { ...killed.labels, ...attributes }),
              awaitActivity(
                activity,
                (entry) =>
                  entry._tag === "observed" &&
                  entry.action === action &&
                  entry.timeNano === timeNano,
              ),
            );
          yield* delayed("die", killed.oldDie, { exitCode: "143" });
          yield* delayed("start", killed.oldStart);
          assert.deepInclude((yield* runtimeOf(killed.unitId)).run, { generation: 2 });
          yield* (yield* EngineWatcher).onEngineBack;
          yield* delayed("start", killed.oldStart);
          yield* delayed("die", killed.oldDie, { exitCode: "143" });
          yield* recorded;
          const runtime = yield* runtimeOf(killed.unitId);
          assert.deepInclude(runtime.run, { generation: 2 });
          assert.isFalse(runtime.starting);
          yield* expectValue(exactRuns(killed.unitId), [
            [1, 0, "planned stop", 143, 0],
            [2, 1, null, null, 0],
          ]);
          yield* expectValue(startsOf, 2);
          yield* check(budgetOf(killed.unitId), (actual) => assert.strictEqual(actual.length, 1));
          yield* check(historyOf(killed.unitId), (actual) =>
            assert.notInclude(actual, "unit.started.external"),
          );
          yield* stopNow(killed.admin, killed.unitId);
          yield* expectValue(budgetOf(killed.unitId), []);
        }).pipe(TestStore.boot(zone(copy, hooks, logged, {}, outside)));
      }),
  );

  it.effect(
    "counts a run once when recovery overtakes the events of a start that failed after the engine acted",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const activity = yield* supervisor.activity;
        const paper = yield* server(scene, "paper");
        const held = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Ref.set(scene.hooks.beforeEvent, (event) =>
          event.action === "start"
            ? Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(release))
            : Effect.void,
        );
        const control = yield* FakeEngineControl;
        // The engine started it and it exited, but the start's response was lost.
        yield* Ref.set(
          scene.hooks.afterStart,
          Option.some(
            Effect.gen(function* () {
              const container = yield* Effect.map(supervisor.view(paper.id), (found) =>
                ContainerId.make(Option.getOrThrow(found).containerId ?? ""),
              );
              yield* TestClock.adjust(10);
              yield* control.exit(container, { exitCode: 17 });
              return yield* EngineOffline.make({
                operation: "start container",
                cause: "response lost after start",
              });
            }),
          ),
        );
        yield* startNow(paper.id).pipe(Effect.result);
        yield* Deferred.await(held);
        yield* Deferred.succeed(release, undefined);
        yield* awaitActivity(
          activity,
          (entry) => entry._tag === "observed" && entry.action === "die",
        );
        yield* recorded;
        yield* expectValue(exactRuns(paper.id), [[1, 0, "crash", 17, 0]]);
        yield* check(historyOf(paper.id), (actual) =>
          assert.notInclude(actual, "unit.started.external"),
        );
        assert.strictEqual((yield* runtimeOf(paper.id)).run, null);
        yield* stopNow(scene.admin, paper.id);
        yield* expectValue(budgetOf(paper.id), []);
      }),
  );

  it.effect(
    "ignores irrelevant events without inspecting and processes another unit during slow inspect",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const activity = yield* supervisor.activity;
        const paper = yield* server(scene, "paper");
        const other = yield* server(scene, "other");
        yield* startNow(paper.id);
        yield* startNow(other.id);
        const container = yield* containerOf(paper.id);
        const second = yield* containerOf(other.id);
        yield* awaitStarted(activity, [container, second]);
        const { labels } = yield* (yield* Engine).inspectContainer(container);
        const blocked = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const snapshot = yield* (yield* Engine).inspectContainer(container);
        yield* Ref.set(
          scene.hooks.inspect,
          Option.some({
            id: container,
            result: Effect.andThen(
              Deferred.succeed(blocked, undefined),
              Deferred.await(release),
            ).pipe(Effect.as(snapshot)),
          }),
        );
        yield* (yield* FakeEngineControl).emit({
          type: "container",
          action: "health_status",
          id: container,
          attributes: labels,
        });
        yield* awaitActivity(
          activity,
          (entry) => entry._tag === "observed" && entry.action === "health_status",
        );
        yield* expectValue(Deferred.isDone(blocked), false);
        yield* emitAt(container, "die", 1n, { ...labels, exitCode: "9" });
        yield* Deferred.await(blocked);
        yield* (yield* FakeEngineControl).exit(second, { exitCode: 19 });
        yield* awaitActivity(
          activity,
          (entry) =>
            entry._tag === "observed" && entry.action === "die" && entry.containerId === second,
        );
        assert.isNull((yield* runtimeOf(other.id)).run);
        yield* Deferred.succeed(release, undefined);
        yield* awaitActivity(
          activity,
          (entry) => entry._tag === "observed" && entry.action === "die" && entry.timeNano === 1n,
        );
        assert.deepInclude((yield* runtimeOf(paper.id)).run, { generation: 1 });
        yield* Ref.set(scene.hooks.inspect, Option.none());
        yield* stopNow(scene.admin, paper.id);
        yield* stopNow(scene.admin, other.id);
      }),
  );

  it.effect("does not adopt a second run while the engine's start awaits its journal write", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const paper = yield* server(scene, "paper");
      // A reconciliation while an engine start runs: it waits for the start's unit lock.
      yield* Ref.set(
        scene.hooks.afterStart,
        supervisor.reconcileAll.pipe(Effect.forkDetach, Effect.asVoid, Option.some),
      );
      const outcome = yield* startNow(paper.id);
      assert.strictEqual(outcome._tag, "started");
      yield* recorded;
      yield* expectValue(runsOf(paper.id), [[1, null]]);
      assert.deepInclude((yield* runtimeOf(paper.id)).run, { generation: 1 });
      yield* stopNow(scene.admin, paper.id);
      yield* recorded;
      yield* expectValue(runsOf(paper.id), [[1, "planned stop"]]);
      yield* expectValue(budgetOf(paper.id), []);
    }),
  );

  it.effect(
    "records a fast exit before the start journal once and cancels its restart on Stop",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const activity = yield* supervisor.activity;
        const paper = yield* server(scene, "paper");
        const control = yield* FakeEngineControl;
        yield* Ref.set(
          scene.hooks.afterStart,
          Option.some(
            Effect.gen(function* () {
              const found = yield* supervisor.view(paper.id);
              const container = ContainerId.make(Option.getOrThrow(found).containerId ?? "");
              yield* control.exit(container, { exitCode: 17 });
            }),
          ),
        );
        yield* startNow(paper.id);
        yield* awaitActivity(
          activity,
          (entry) => entry._tag === "observed" && entry.action === "die",
        );
        yield* stopNow(scene.admin, paper.id);
        yield* TestClock.adjust(60_000);
        yield* recorded;
        yield* expectValue(runsOf(paper.id), [[1, "crash"]]);
        yield* expectValue(startsOf, 1);
        yield* expectValue(budgetOf(paper.id), []);
        yield* expectRuntime(paper.id, {
          run: null,
          wanted: "stopped",
        });
      }),
  );

  it.effect("ignores an old die event replayed after the same container has restarted", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const activity = yield* supervisor.activity;
      const paper = yield* runningServer(scene, "paper");
      const container = yield* containerOf(paper.id);
      const control = yield* FakeEngineControl;
      const engine = yield* Engine;
      const { labels } = yield* engine.inspectContainer(container);
      yield* TestClock.adjust(10);
      const oldTime = yield* Clock.currentTimeNanos;
      yield* control.exit(container, { exitCode: 23 });
      yield* awaitActivity(activity, (entry) => entry._tag === "restartScheduled");
      yield* TestClock.adjust(1000);
      yield* awaitActivity(activity, (entry) => entry._tag === "restarted");
      yield* control.emit({
        type: "container",
        action: "die",
        id: container,
        attributes: { ...labels, exitCode: "23", "test.timeNano": String(oldTime) },
      });
      yield* awaitActivity(
        activity,
        (entry) =>
          entry._tag === "observed" && entry.action === "die" && entry.timeNano === oldTime,
      );
      yield* recorded;
      assert.deepInclude((yield* runtimeOf(paper.id)).run, { generation: 2 });
      yield* expectValue(runsOf(paper.id), [
        [1, "crash"],
        [2, null],
      ]);
      yield* stopNow(scene.admin, paper.id);
      yield* TestClock.adjust(60_000);
      yield* expectValue(startsOf, 2);
      yield* expectValue(budgetOf(paper.id), []);
    }),
  );

  it.effect("ignores a duplicated start event delivered after the run was stopped", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const activity = yield* supervisor.activity;
      const paper = yield* runningServer(scene, "paper");
      const oldTime = yield* Clock.currentTimeNanos;
      const container = yield* containerOf(paper.id);
      const { labels } = yield* (yield* Engine).inspectContainer(container);
      yield* TestClock.adjust(10);
      yield* stopNow(scene.admin, paper.id);
      yield* (yield* FakeEngineControl).emit({
        type: "container",
        action: "start",
        id: container,
        attributes: { ...labels, "test.timeNano": String(oldTime) },
      });
      yield* awaitActivity(
        activity,
        (entry) =>
          entry._tag === "observed" && entry.action === "start" && entry.timeNano === oldTime,
      );
      yield* recorded;
      assert.strictEqual((yield* runtimeOf(paper.id)).run, null);
      yield* expectValue(runsOf(paper.id), [[1, "planned stop"]]);
      yield* expectValue(budgetOf(paper.id), []);
      yield* expectValue(startsOf, 1);
    }),
  );

  it.effect("admits only one simultaneous start into a one-server organisation budget", () =>
    onNode(function* (scene) {
      const first = yield* server(scene, "first");
      const second = yield* server(scene, "second");
      yield* write(
        WriteSql.use(
          (sql) =>
            sql`UPDATE organisation SET budget_cpu_millis = 1000, budget_memory_bytes = ${1024 * MiB} WHERE id = ${scene.org}`,
        ),
      );
      const ready = yield* Deferred.make<void>();
      const launch = (id: Ids.UnitId) =>
        Deferred.await(ready).pipe(Effect.andThen(startNow(id)), Effect.result);
      const one = yield* Effect.forkChild(launch(first.id));
      const two = yield* Effect.forkChild(launch(second.id));
      yield* Deferred.succeed(ready, undefined);
      const results = yield* Effect.all([Fiber.join(one), Fiber.join(two)], { concurrency: 1 });
      assert.deepStrictEqual(results.map((result) => result._tag).sort(), ["Failure", "Success"]);
      for (const result of results)
        if (result._tag === "Failure") assert.strictEqual(result.failure._tag, "BudgetExceeded");
      const held = yield* TestOps.budgetHolds;
      assert.deepStrictEqual(
        Arr.map(held, ([, cpu, memory]) => [cpu, memory]),
        [[1000, 1024]],
      );
      yield* stopNow(scene.admin, first.id);
      yield* stopNow(scene.admin, second.id);
      yield* expectValue(budgetOf(first.id), []);
      yield* expectValue(budgetOf(second.id), []);
      yield* expectValue(startsOf, 1);
    }),
  );

  it.effect("interrupts a power action waiting behind a stop without ghost admission", () =>
    onNode(function* (scene) {
      const paper = yield* server(scene, "paper");
      const supervisor = yield* UnitReconciler;
      yield* startNow(paper.id);
      const container = yield* containerOf(paper.id);
      yield* (yield* FakeEngineControl).ignoreStopSignal(container);
      const stopping = yield* stopNow(scene.admin, paper.id).pipe(Effect.forkChild);
      yield* unitIs(paper.id, (unit) => unit.state === "stopping");
      const waiting = yield* supervisor.start(scene.admin, paper.id).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(waiting);
      yield* check(Fiber.await(waiting), (exit) => assert.isTrue(Exit.hasInterrupts(exit)));
      yield* TestClock.adjust(60_000);
      yield* Fiber.join(stopping);
      yield* expectValue(budgetOf(paper.id), []);
      yield* expectValue(startsOf, 1);
      yield* expectRuntime(paper.id, { state: "stopped", wanted: "stopped" });
    }),
  );

  it.effect("recovers a stop interrupted after its durable intent without restarting it", () =>
    onNode(function* (scene) {
      const paper = yield* runningServer(scene, "paper");
      const container = yield* containerOf(paper.id);
      yield* (yield* FakeEngineControl).ignoreStopSignal(container);
      const interrupted = yield* stopNow(scene.admin, paper.id).pipe(Effect.forkChild);
      yield* unitIs(paper.id, (unit) => unit.state === "stopping");
      // Interrupted mid-stop, as a crash of alloco leaves it: what finishes it is the intent.
      interrupted.interruptUnsafe();
      const back = yield* (yield* EngineWatcher).onEngineBack.pipe(Effect.forkChild);
      yield* TestClock.adjust(120_000);
      yield* Fiber.join(back);
      yield* recorded;
      yield* expectValue(runsOf(paper.id), [[1, "planned stop"]]);
      yield* expectValue(budgetOf(paper.id), []);
      yield* expectValue(
        TestAccess.select`SELECT count(*) FROM stop_intent WHERE ended_at IS NULL`,
        [[0]],
      );
      yield* expectRuntime(paper.id, { run: null, state: "stopped", wanted: "stopped" });
      yield* expectValue(startsOf, 1);
    }),
  );

  it.effect("does not stop a new run for a stop asked for before it", () =>
    onNode(function* (scene) {
      const paper = yield* runningServer(scene, "paper");
      const containerId = yield* containerOf(paper.id);
      yield* stopNow(scene.admin, paper.id);
      yield* TestStore.write(
        ReconcileRows.recordStopIntent(paper.id, { containerId, reason: "Restarting.", at: 0 }),
      );
      yield* startNow(paper.id);
      yield* (yield* UnitReconciler).reconcile(paper.id);
      yield* expectValue(runsOf(paper.id), [
        [1, "planned stop"],
        [2, null],
      ]);
    }),
  );

  it.effect(
    "admits, creates from the desired spec and starts: bridge address, sorted mounts, files, keys",
    () =>
      onNode(function* (scene) {
        const paper = yield* server(scene, "paper");
        const world = yield* volume(scene, "world");
        const plugins = yield* volume(scene, "plugins");
        yield* mount(paper.id, plugins.id, "/plugins");
        yield* mount(paper.id, world.id, "/data");
        const host = yield* FakeHostControl;
        yield* host.addFile(
          `${world.directory}/server.properties`,
          new TextEncoder().encode("motd=old\n"),
        );
        const files = yield* ManagedFiles;
        yield* files.create(scene.admin, paper.id, { target: "/data/ops.json", content: "[]" });
        const patches = yield* KeyPatches;
        yield* patches.set(scene.admin, paper.id, {
          target: "/data/server.properties",
          format: "properties",
          entries: [{ key: "motd", value: "{{ALLOCO_SERVER}} server" }],
        });
        const variables = yield* Variables;
        yield* variables.edit(scene.admin, { kind: "unit", id: paper.id }, [
          { op: "set", key: "EULA", kind: "value", value: "true" },
          { op: "set", key: "RCON_PASSWORD", kind: "secret", value: "hunter2" },
        ]);
        const portId = yield* Ids.make("prt");
        yield* write(
          WriteSql.use((sql) =>
            Effect.andThen(
              sql`INSERT INTO unit_port (id, unit_id, container_port, protocol, created_at) VALUES (${portId}, ${paper.id}, 25565, 'tcp', 0)`,
              sql`INSERT INTO port_claim (host_port, protocol, port_id, created_at) VALUES (25565, 'tcp', ${portId}, 0)`,
            ),
          ),
        );

        const outcome = yield* startNow(paper.id);
        assert.strictEqual(outcome._tag, "started");

        const control = yield* FakeEngineControl;
        const [created] = yield* control.created;
        assert.isDefined(created);
        const resolved = created.resolved;
        assert.strictEqual(resolved.image, IMAGE);
        assert.deepStrictEqual(resolved.user, { uid: 1000, gid: 1000 });
        // The engine mounts every volume with NoCopy: @alloco/runtime/engine/Hardening.test.ts.
        assert.deepStrictEqual(
          Arr.map(resolved.mounts, (entry) => [entry.target, entry.kind]),
          [
            ["/data", "volume"],
            ["/plugins", "volume"],
          ],
        );
        // Inside a volume, a managed file is the volume's: written there, owned by its owner.
        const ops = yield* host.entry(`${world.directory}/ops.json`);
        assert.deepInclude(ops, { type: "file", mode: FileMode.fromStat(0o644) });
        assert.deepInclude(ops, { uid: hostUid(1000), gid: hostGid(1000) });
        assert.deepInclude(resolved.network, { ipv4Address: paper.bridgeIp });
        // How the engine groups published ports: @alloco/runtime/engine/Hardening.test.ts.
        assert.deepStrictEqual(resolved.ports, [
          { containerPort: 25565, protocol: "tcp", hostIp: "0.0.0.0", hostPort: 25565 },
        ]);
        assert.includeMembers(
          [...envLines(resolved.process)],
          ["EULA=true", "RCON_PASSWORD=hunter2"],
        );
        assert.strictEqual(resolved.limits.memoryBytes, 1024 * MiB);
        const engine = yield* Engine;
        const networks = yield* engine.listNetworks();
        assert.deepStrictEqual(
          Arr.map(networks, (network) => ({ subnets: network.subnets, ipv6: network.ipv6 })),
          [{ subnets: [scene.project.subnet], ipv6: false }],
        );

        const properties = yield* host.entry(`${world.directory}/server.properties`);
        assert.strictEqual(
          new TextDecoder().decode(properties?.type === "file" ? properties.content : undefined),
          "motd=paper server\n",
        );
        yield* expectValue(budgetOf(paper.id), [[1000, 1024]]);
        yield* expectValue(runsOf(paper.id), [[1, null]]);
        const unit = yield* runtimeOf(paper.id);
        assert.strictEqual(unit.state, "running");
        assert.deepInclude(unit.run, { generation: 1 });
        const logged = yield* scene.logged;
        assert.include(logged, "unit.keys.applied");
        yield* expectValue(historyOf(paper.id), ["unit.start"]);
      }),
  );

  it.effect(
    "writes in-volume files and keys before the container starts, over hand edits at every start",
    () =>
      onNode(function* (scene) {
        const paper = yield* server(scene, "paper");
        const world = yield* volume(scene, "world");
        yield* mount(paper.id, world.id, "/data");
        const host = yield* FakeHostControl;
        const encode = (text: string) => new TextEncoder().encode(text);
        yield* host.addFile(`${world.directory}/server.properties`, encode("motd=old\n"));
        yield* (yield* ManagedFiles).create(scene.admin, paper.id, {
          target: "/data/ops.json",
          content: "[]",
        });
        yield* (yield* KeyPatches).set(scene.admin, paper.id, {
          target: "/data/server.properties",
          format: "properties",
          entries: [{ key: "motd", value: "managed" }],
        });
        const contents = Effect.fn("contents")(function* () {
          const read = (name: string) =>
            Effect.map(host.entry(`${world.directory}/${name}`), (entry) =>
              entry?.type === "file" ? new TextDecoder().decode(entry.content) : null,
            );
          return [yield* read("ops.json"), yield* read("server.properties")];
        });
        const heldStart = Effect.fn("heldStart")(function* () {
          const held = yield* Deferred.make<void>();
          yield* Ref.set(scene.hooks.start, Option.some(held));
          const start = yield* startNow(paper.id).pipe(Effect.forkChild);
          // The gate empties once `startContainer` reaches it.
          yield* Effect.yieldNow.pipe(
            Effect.andThen(Ref.get(scene.hooks.start)),
            Effect.repeat({ until: Option.isNone }),
          );
          const seen = yield* contents();
          const container = yield* containerOf(paper.id);
          yield* expectValue(isRunning(container), false);
          yield* Deferred.succeed(held, undefined);
          const outcome = yield* Fiber.join(start);
          assert.strictEqual(outcome._tag, "started");
          return seen;
        });

        yield* expectValue(heldStart(), ["[]", "motd=managed\n"]);
        yield* stopNow(scene.admin, paper.id);
        yield* host.addFile(`${world.directory}/ops.json`, encode('["hand"]'));
        yield* host.addFile(`${world.directory}/server.properties`, encode("motd=hand\n"));
        yield* expectValue(heldStart(), ["[]", "motd=managed\n"]);
      }),
  );

  it.effect(
    "creates a dual-stack project network and publishes IPv4 and IPv6 TCP/UDP ports on an IPv6 node",
    () =>
      onNode(function* (scene) {
        const host = yield* FakeHostControl;
        yield* host.setProbe({
          ipv6: { addresses: ["2001:41d0:620:7100:100::24"], defaultRoute: true },
        });
        yield* (yield* NodeProbe).runSystem;
        const paper = yield* server(scene, "dual-stack");
        const tcpPortId = yield* Ids.make("prt");
        const udpPortId = yield* Ids.make("prt");
        yield* write(
          WriteSql.use((sql) =>
            Effect.all(
              [
                sql`INSERT INTO unit_port (id, unit_id, container_port, protocol, created_at) VALUES (${tcpPortId}, ${paper.id}, 25565, 'tcp', 0)`,
                sql`INSERT INTO port_claim (host_port, protocol, port_id, created_at) VALUES (25565, 'tcp', ${tcpPortId}, 0)`,
                sql`INSERT INTO unit_port (id, unit_id, container_port, protocol, created_at) VALUES (${udpPortId}, ${paper.id}, 19132, 'udp', 0)`,
                sql`INSERT INTO port_claim (host_port, protocol, port_id, created_at) VALUES (19132, 'udp', ${udpPortId}, 0)`,
              ],
              { concurrency: 1, discard: true },
            ),
          ),
        );
        const outcome = yield* startNow(paper.id);
        assert.strictEqual(outcome._tag, "started");

        const engine = yield* Engine;
        const networks = yield* engine.listNetworks();
        assert.deepStrictEqual(
          Arr.map(networks, (network) => ({ subnets: network.subnets, ipv6: network.ipv6 })),
          [{ subnets: [scene.project.subnet, "fd0a:42:0:1::/64"], ipv6: true }],
        );
        const [created] = yield* (yield* FakeEngineControl).created;
        // Each container port's bindings in order, whatever order the ports come in.
        assert.deepStrictEqual(
          Arr.groupBy(
            created?.resolved.ports ?? [],
            (port) => `${port.containerPort}/${port.protocol}`,
          ),
          {
            "25565/tcp": [
              { containerPort: 25565, protocol: "tcp", hostIp: "0.0.0.0", hostPort: 25565 },
              { containerPort: 25565, protocol: "tcp", hostIp: "::", hostPort: 25565 },
            ],
            "19132/udp": [
              { containerPort: 19132, protocol: "udp", hostIp: "0.0.0.0", hostPort: 19132 },
              { containerPort: 19132, protocol: "udp", hostIp: "::", hostPort: 19132 },
            ],
          },
        );
      }),
  );

  it.effect(
    "tells a server to listen on :: where its network has IPv6, and on 0.0.0.0 where it has not",
    () =>
      onNode(function* (scene) {
        const host = yield* FakeHostControl;
        const control = yield* FakeEngineControl;
        /** A server of `project` told where to listen, started: its command and sysctls. */
        const started = Effect.fn("started")(function* (
          project: typeof scene.project,
          name: string,
          ipv4Only: boolean = false,
        ) {
          const unit = yield* server({ ...scene, project }, name);
          yield* desire(unit.id, {
            ...SPEC,
            cmd: ["server", "-ip", "{{ALLOCO_BIND_ADDRESS}}", "--at=[{{ALLOCO_BIND_ADDRESS}}]"],
            ...(ipv4Only ? { ipv4Only: true } : {}),
          });
          const outcome = yield* startNow(unit.id);
          assert.strictEqual(outcome._tag, "started");
          const created = yield* control.created;
          const { resolved } = Option.getOrThrow(
            Arr.findLast(created, (made) => made.name.includes(`.${unit.id}.`)),
          );
          return { cmd: resolved.process.cmd, sysctls: resolved.sysctls };
        });

        // A node without public IPv6 makes its project networks IPv4 only.
        const v4 = yield* started(scene.project, "v4");
        assert.deepStrictEqual(v4.cmd, ["server", "-ip", "0.0.0.0", "--at=[0.0.0.0]"]);

        yield* host.setProbe({
          ipv6: { addresses: ["2001:41d0:620:7100:100::24"], defaultRoute: true },
        });
        yield* (yield* NodeProbe).runSystem;
        // The network a project already has decides, not what the node has since.
        assert.deepStrictEqual((yield* started(scene.project, "still-v4")).cmd?.[2], "0.0.0.0");

        const dual = yield* (yield* Projects).create(scene.admin, scene.org, { name: "dual" });
        const both = yield* started(dual, "both");
        assert.deepStrictEqual(both.cmd, ["server", "-ip", "::", "--at=[::]"]);
        assert.notProperty(both.sysctls ?? {}, "net.ipv6.conf.all.disable_ipv6");
        // IPv6 turned off inside: `::` would find no IPv6 to listen on.
        const only = yield* started(dual, "only", true);
        assert.deepStrictEqual(only.cmd?.[2], "0.0.0.0");
        assert.strictEqual(only.sysctls?.["net.ipv6.conf.all.disable_ipv6"], "1");
      }),
  );

  it.effect(
    "refuses Start over the budget, and over a soft disk limit naming volume and sizes",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const big = yield* server(scene, "big", {
          limits: { cpuMillis: 9000, memoryMiB: 1024, pidsLimit: 64 },
        });
        const refused = yield* Effect.flip(supervisor.start(scene.admin, big.id));
        assert.deepInclude(refused, { _tag: "BudgetExceeded", resource: "cpu" });
        yield* expectValue(budgetOf(big.id), []);

        const full = yield* server(scene, "full");
        const data = yield* volume(scene, "data", 64 * MiB);
        yield* mount(full.id, data.id, "/data");
        const host = yield* FakeHostControl;
        yield* host.setUsage(data.directory, { bytesUsed: 70 * MiB, inodesUsed: 10 });
        const over = yield* Effect.flip(supervisor.start(scene.admin, full.id));
        assert.deepStrictEqual(over._tag === "DiskLimitExceeded" ? over.volumes : over, [
          {
            volumeId: data.id,
            name: "data",
            bytesUsed: 70 * MiB,
            capBytes: 64 * MiB,
            inodesUsed: 10,
            inodesCap: ProjectQuota.inodeCapOf(64 * MiB),
          },
        ]);
        assert.include(over.message, "data holds 73400320 of 67108864 bytes");
        const unit = yield* supervisor.view(full.id);
        assert.isTrue(Option.isNone(unit) || Option.getOrThrow(unit).wanted === "stopped");

        const inodeCap = ProjectQuota.inodeCapOf(64 * MiB);
        yield* host.setUsage(data.directory, { bytesUsed: 4096, inodesUsed: inodeCap + 5 });
        yield* (yield* Host).invalidateDiskUsageCache(data.directory);
        const overInodes = yield* Effect.flip(supervisor.start(scene.admin, full.id));
        assert.strictEqual(overInodes._tag, "DiskLimitExceeded");
        assert.include(overInodes.message, `data holds ${inodeCap + 5} of ${inodeCap} entries`);
      }),
  );

  it.effect.each(["stop", "pause"] as const)(
    "never lets an operation %s a server it journaled but did not lock",
    (how) =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const paper = yield* runningServer(scene, "paper");
        const stranger = yield* Ids.make("op");
        const writers = `[{"writer":"${paper.id}","quiesced":"${how === "stop" ? "stopped" : "paused"}","resumeTo":"running"}]`;
        // Its journal holds the server, as an older recipe step's did; no lock does.
        yield* write(
          WriteSql.use((sql) =>
            Effect.andThen(
              sql`
                INSERT INTO operation (id, kind, actor, state, scope, input_json, created_at)
                VALUES (${stranger}, 'volume.backup', 'system', 'running', 'node',
                  '{"input":null}', 0)
              `,
              sql`
                INSERT INTO operation_step (operation_id, idx, tag, state, writer_states_json)
                VALUES (${stranger}, 0, 'lifecycle.backup.copy', 'running', ${writers})
              `,
            ),
          ),
        );
        const quieted = yield* Effect.flip(
          Effect.flatMap(holdUnit(yield* ReadDb, stranger)(paper.id), (hold) =>
            how === "stop"
              ? supervisor.stopFor(hold, { reason: "Stopped for a restore." })
              : supervisor.pauseFor(hold),
          ),
        );
        assert.strictEqual(quieted._tag, "OperationBusy");
        assert.strictEqual((yield* runtimeOf(paper.id)).state, "running");
      }),
  );

  it.effect("refuses a person's stop of a writer an unfinished step journaled, lock or not", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const paper = yield* runningServer(scene, "paper");
      const operation = yield* Ids.make("op");
      const writers = `[{"writer":"${paper.id}","quiesced":"stopped","resumeTo":"running"}]`;
      yield* write(
        WriteSql.use((sql) =>
          Effect.andThen(
            sql`
              INSERT INTO operation (id, kind, actor, state, scope, input_json, created_at)
              VALUES (${operation}, 'unit.update', 'system', 'running', ${`unit:${paper.id}`},
                '{"input":null}', 0)
            `,
            sql`
              INSERT INTO operation_step (operation_id, idx, tag, state, writer_states_json)
              VALUES (${operation}, 0, 'recipe.step', 'running', ${writers})
            `,
          ),
        ),
      );
      // A step that stopped a writer and has not put it back holds it, whatever it locked.
      const stopped = yield* supervisor.stop(scene.admin, paper.id).pipe(
        Effect.as("stopped"),
        Effect.catch((error) => Effect.succeed(error._tag)),
      );
      assert.strictEqual(stopped, "OperationBusy");
    }),
  );

  it.effect("counts a writer its journal holds among the servers an operation holds", () =>
    onNode(function* (scene) {
      const paper = yield* runningServer(scene, "paper");
      const web = yield* runningServer(scene, "web");
      const operation = yield* Ids.make("op");
      const writers = `[{"writer":"${paper.id}","quiesced":"stopped","resumeTo":"running"}]`;
      yield* write(
        WriteSql.use((sql) =>
          Effect.all(
            [
              sql`
              INSERT INTO operation (id, kind, actor, state, scope, input_json, created_at)
              VALUES (${operation}, 'unit.update', 'system', 'running', ${`unit:${web.id}`},
                '{"input":null}', 0)
            `,
              sql`
              INSERT INTO operation_lock (resource_key, operation_id, acquired_at)
              VALUES (${`unit:${web.id}`}, ${operation}, 0)
            `,
              sql`
              INSERT INTO operation_step (operation_id, idx, tag, state, writer_states_json)
              VALUES (${operation}, 0, 'recipe.step', 'running', ${writers})
            `,
            ],
            { concurrency: 1 },
          ),
        ),
      );
      // Each change to the operation wakes these: `paper`, held by the journal alone, as well.
      const held = yield* (yield* ReadDb).read(Holds.unitsOf(operation));
      assert.sameMembers([...held], [paper.id, web.id]);
    }),
  );

  it.effect(
    "pauses a held writer only once a pass under way ended, and no later pass unpauses it (B17)",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const engine = yield* Engine;
        const paper = yield* runningServer(scene, "paper");
        const container = yield* containerOf(paper.id);
        const paused = Effect.map(
          engine.inspectContainer(container),
          (found) => found.state.paused,
        );
        const inspecting = yield* Deferred.make<void>();
        const letInspect = yield* Deferred.make<void>();
        yield* Ref.set(
          scene.hooks.inspect,
          Option.some({
            id: container,
            result: Effect.gen(function* () {
              yield* Ref.set(scene.hooks.inspect, Option.none());
              yield* Deferred.succeed(inspecting, undefined);
              yield* Deferred.await(letInspect);
              return yield* engine.inspectContainer(container);
            }),
          }),
        );
        // A pass reads SQLite before any hold is recorded, then waits in its inspect.
        const pass = yield* Effect.forkChild(supervisor.reconcile(paper.id));
        yield* Deferred.await(inspecting);
        const operation = yield* holdByOperation(paper.id);
        const pausing = yield* Effect.forkChild(
          supervisor.pauseFor(yield* holdUnit(yield* ReadDb, operation)(paper.id)),
        );
        for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
        yield* expectValue(paused, false, "the pause waits for the pass");
        yield* Deferred.succeed(letInspect, undefined);
        yield* Fiber.join(pass);
        yield* Fiber.join(pausing);
        yield* expectValue(paused, true);
        // Every pass after the pause reads the hold and leaves the writer frozen.
        yield* recorded;
        yield* supervisor.reconcile(paper.id);
        yield* expectValue(paused, true, "no pass unpauses a held writer");
        // Another operation trying to pause a unit held by someone else is refused as busy.
        const stranger = yield* Ids.make("op");
        const refused = yield* Effect.flip(holdUnit(yield* ReadDb, stranger)(paper.id));
        assert.strictEqual(refused._tag, "OperationBusy");
        yield* supervisor.unpauseFor(paper.id);
        yield* expectValue(paused, false);
      }),
  );

  it.effect(
    "starts a unit again as soon as its operation lets go, not on a later sweep (B18)",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const watcher = yield* EngineWatcher;
        const operationRunner = yield* OperationRunner;
        const paper = yield* runningServer(scene, "paper");
        const operation = yield* holdByOperation(paper.id);
        yield* supervisor.stopFor(yield* holdUnit(yield* ReadDb, operation)(paper.id), {
          reason: "Restoring.",
        });
        yield* recorded;
        yield* expectRuntime(paper.id, { state: "stopped", wanted: "running", run: null });
        yield* watcher.start;
        // The watcher's own engine-back pass ran while the unit was still held.
        yield* watcher.onEngineBack;
        yield* expectRuntime(paper.id, { state: "stopped" });
        const ended = yield* operationRunner.recover(scene.admin, operation, "abandon");
        assert.strictEqual(ended.state, "cancelled");
        // The clock never moves: the release itself wakes the unit's pass, which starts it.
        yield* unitIs(paper.id, (unit) => unit.state === "running" && unit.run !== null);
      }),
  );

  it.effect("fails a start the host's disk quota cannot measure, recording why (B23)", () =>
    onNode(function* (scene) {
      const paper = yield* server(scene, "paper");
      const world = yield* volume(scene, "world");
      yield* mount(paper.id, world.id, "/data");
      // A hard quota whose project the filesystem has no record of: Q_GETQUOTA says ESRCH.
      yield* write(
        WriteSql.use(
          (sql) => sql`
              UPDATE volume_allocation
              SET preparation_json = json_set(preparation_json, '$.quota', 'hard'),
                quota_project_id = 4242
              WHERE volume_id = ${world.id} AND released_at IS NULL
            `,
        ),
      );
      yield* (yield* QuotaGuard).settle(true);
      const refused = yield* Effect.flip(startNow(paper.id));
      assert.deepInclude(refused, { _tag: "Conflict", code: "unit_not_startable" });
      assert.include(refused.message, "ESRCH");
      yield* unitIs(paper.id, (unit) => unit.state === "stopped");
      assert.include((yield* runtimeOf(paper.id)).cause, "disk quota (ESRCH)");
      yield* check(historyOf(paper.id), (actual) => assert.include(actual, "unit.start.failed"));
      yield* expectValue(startsOf, 0);
    }),
  );

  it.effect("starts an image whose VOLUME no mount covers, and makes no volume for it", () =>
    onNode(function* (scene) {
      const control = yield* FakeEngineControl;
      const engine = yield* Engine;
      yield* control.addImage(IMAGE, { volumes: ["/data"] });
      const paper = yield* server(scene, "paper");
      assert.strictEqual((yield* startNow(paper.id))._tag, "started");
      yield* expectValue(engine.listVolumes(), []);
    }),
  );

  it.effect(
    "refuses to start on an unprepared volume before the engine could make one itself",
    () =>
      onNode(function* (scene) {
        const control = yield* FakeEngineControl;
        const paper = yield* server(scene, "paper");
        const world = yield* volume(scene, "world", 64 * MiB, { prepared: false });
        yield* mount(paper.id, world.id, "/data");
        const refused = yield* Effect.flip(startNow(paper.id));
        assert.strictEqual(refused._tag, "Conflict");
        assert.include(refused.message, `${world.id} (at /data) is not prepared yet`);
        yield* unitIs(paper.id, (unit) => unit.state === "stopped");
        assert.include((yield* runtimeOf(paper.id)).cause, "is not prepared yet");
        yield* expectValue(control.created, []);
      }),
  );

  it.effect("says why a start failed preparing its files, never an empty cause", () =>
    onNode(function* (scene) {
      const host = yield* FakeHostControl;
      const files = yield* ManagedFiles;
      const paper = yield* server(scene, "paper");
      yield* files.create(scene.admin, paper.id, { target: "/srv/ops.json", content: "[]" });
      // The unit's source directory cannot be made: a file squats where it belongs.
      yield* host.addFile(`${MANAGED}/${paper.id}`);
      const refused = yield* Effect.flip(startNow(paper.id));
      assert.strictEqual(refused._tag, "HostFsError");
      yield* unitIs(paper.id, (unit) => unit.state === "stopped");
      const { cause } = yield* runtimeOf(paper.id);
      assert.include(cause, `${MANAGED}/${paper.id} failed: not a directory`);
      const stored =
        yield* TestAccess.select`SELECT observed_cause FROM unit WHERE id = ${paper.id}`;
      assert.deepStrictEqual(stored, [[cause]]);
    }),
  );

  it.effect("refuses a start while another operation holds a volume it mounts, not its own", () =>
    onNode(function* (scene) {
      const paper = yield* server(scene, "paper");
      const world = yield* volume(scene, "world");
      yield* mount(paper.id, world.id, "/data");
      const operation = yield* Ids.make("op");
      yield* write(
        WriteSql.use((sql) =>
          Effect.andThen(
            sql`
              INSERT INTO operation (id, kind, actor, state, scope, input_json, created_at)
              VALUES (${operation}, 'files', 'system', 'running', 'node', '{"input":null}', 0)
            `,
            sql`INSERT INTO operation_lock (resource_key, operation_id, acquired_at) VALUES (${`vol:${world.id}`}, ${operation}, 0)`,
          ),
        ),
      );

      const refused = yield* Effect.flip(startNow(paper.id));
      assert.strictEqual(refused._tag, "Conflict");
      assert.include(refused.message, `busy with operation ${operation}`);
      yield* expectValue(startsOf, 0);

      const own = yield* (yield* UnitReconciler).startFor(paper.id, { operationId: operation });
      assert.strictEqual(own._tag, "started");
    }),
  );

  it.effect("refuses a start this node cannot enforce: a cgroup controller is missing", () =>
    onNode(function* (scene) {
      const host = yield* FakeHostControl;
      yield* host.setProbe({
        cgroup: { version: "2", cpu: true, memory: true, pids: false, io: true },
      });
      yield* (yield* NodeProbe).runSystem;
      const paper = yield* server(scene, "paper");
      const refused = yield* Effect.flip(startNow(paper.id));
      assert.strictEqual(refused._tag, "Conflict");
      assert.include(refused.message, "no pids cgroup controller");
    }),
  );

  it.effect(
    "waits for its dependencies, then starts; after five minutes it starts anyway with a warning",
    () =>
      onNode(function* (scene) {
        const reconciler = yield* UnitReconciler;
        const db = yield* server(scene, "db");
        const web = yield* server(scene, "web", { startsAfter: [db.id] });

        const admitted = yield* reconciler.start(scene.admin, web.id);
        assert.isNotNull(admitted);
        yield* unitIs(web.id, (unit) => unit.state === "waiting");
        // A repeated start while still waiting reuses the same admitted run reservation.
        yield* expectValue(reconciler.start(scene.admin, web.id), admitted);
        yield* startNow(db.id);
        yield* unitIs(web.id, (unit) => unit.run !== null && unit.run.runId === admitted);
        yield* check(historyOf(web.id), (actual) =>
          assert.notInclude(actual, "unit.start.waitTimedOut"),
        );

        const never = yield* server(scene, "never");
        const late = yield* server(scene, "late", { startsAfter: [never.id] });
        yield* reconciler.start(scene.admin, late.id);
        yield* unitIs(late.id, (unit) => unit.state === "waiting");
        yield* TestClock.adjust(WAIT_MS);
        yield* unitIs(late.id, (unit) => unit.run !== null);
        yield* check(historyOf(late.id), (actual) =>
          assert.include(actual, "unit.start.waitTimedOut"),
        );
        yield* check(scene.logged, (actual) => assert.include(actual, "unit.reconcile"));
      }),
  );

  it.effect("starts a waiting server anyway when a person says so, for that one start", () =>
    onNode(function* (scene) {
      const reconciler = yield* UnitReconciler;
      const db = yield* server(scene, "db");
      const web = yield* server(scene, "web", { startsAfter: [db.id] });
      yield* expectValue(
        TestAccess.refusal(reconciler.cancelWait(scene.admin, web.id)),
        "Conflict",
        "only a waiting start goes ahead anyway",
      );

      yield* reconciler.start(scene.admin, web.id);
      yield* unitIs(web.id, (unit) => unit.state === "waiting");
      yield* reconciler.cancelWait(scene.admin, web.id);
      yield* unitIs(web.id, (unit) => unit.state === "running");
      const who = yield* TestAccess.select`
          SELECT actor FROM history_entry WHERE unit_id = ${web.id} AND verb = 'unit.start.now'
        `;
      assert.lengthOf(who, 1);
      assert.notStrictEqual(who[0]?.[0], "system", "History names who asked");
      yield* check(historyOf(web.id), (actual) =>
        assert.notInclude(actual, "unit.start.waitTimedOut"),
      );

      // Its next start waits again.
      yield* reconciler.stop(scene.admin, web.id);
      yield* reconciler.start(scene.admin, web.id);
      yield* unitIs(web.id, (unit) => unit.state === "waiting");
      yield* startNow(db.id);
      yield* unitIs(web.id, (unit) => unit.state === "running");
    }),
  );

  it.effect("withdraws a start waiting on its dependencies on Stop: wanted stopped, freed", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const db = yield* server(scene, "db");
      const web = yield* server(scene, "web", { startsAfter: [db.id] });
      yield* supervisor.start(scene.admin, web.id);
      yield* unitIs(web.id, (unit) => unit.state === "waiting");
      assert.strictEqual((yield* budgetOf(web.id)).length, 1);

      yield* supervisor.stop(scene.admin, web.id);
      const unit = yield* runtimeOf(web.id);
      assert.deepInclude(unit, { wanted: "stopped", state: "stopped" });
      yield* expectValue(budgetOf(web.id), []);
      yield* startNow(db.id);
      yield* expectValue(startsOf, 1);
    }),
  );

  it.effect(
    "restarts a crash with nothing saved since as the same container, then waits on its dependencies",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const activity = yield* supervisor.activity;
        const db = yield* server(scene, "db");
        const web = yield* server(scene, "web", { startsAfter: [db.id] });
        yield* startNow(db.id);
        yield* startNow(web.id);
        const container = yield* containerOf(web.id);
        const admitted = yield* budgetOf(web.id);

        const control = yield* FakeEngineControl;
        yield* control.exit(container, { exitCode: 1 });
        yield* awaitActivity(activity, (entry) => entry._tag === "restartScheduled");
        yield* TestClock.adjust(1000);
        const restarted = yield* awaitActivity(activity, (entry) => entry._tag === "restarted");
        assert.deepInclude(restarted, { outcome: "started" });

        const unit = yield* runtimeOf(web.id);
        assert.strictEqual(unit.containerId, container);
        assert.deepInclude(unit.run, { generation: 2 });
        assert.strictEqual((yield* control.created).length, 2);
        yield* expectValue(budgetOf(web.id), admitted);
        yield* recorded;
        yield* expectValue(runsOf(web.id), [
          [1, "crash"],
          [2, null],
        ]);

        yield* supervisor.stop(scene.admin, db.id);
        yield* control.exit(container, { exitCode: 1 });
        yield* awaitActivity(activity, (entry) => entry._tag === "restartScheduled");
        yield* TestClock.adjust(2000);
        yield* unitIs(web.id, (found) => found.state === "waiting");
        yield* startNow(db.id);
        yield* awaitActivity(activity, (entry) => entry._tag === "restarted");
        assert.strictEqual((yield* runtimeOf(web.id)).state, "running");
      }),
  );

  it.effect(
    "never deadlocks Start, Stop or startUnit against a crash restart held in its dependency wait",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const activity = yield* supervisor.activity;
        const control = yield* FakeEngineControl;
        const db = yield* server(scene, "db");
        const web = yield* server(scene, "web", { startsAfter: [db.id] });
        yield* startNow(db.id);
        yield* startNow(web.id);

        /** `web` crashes while `db` is stopped: its restart from memory waits on `db`, held. */
        const crashIntoHeldWait = Effect.gen(function* () {
          yield* stopNow(scene.admin, db.id);
          const container = yield* containerOf(web.id);
          yield* control.exit(container, { exitCode: 1 });
          const scheduled = yield* awaitActivity(
            activity,
            (entry) => entry._tag === "restartScheduled",
          );
          yield* TestClock.adjust(scheduled._tag === "restartScheduled" ? scheduled.delayMs : 0);
          yield* unitIs(web.id, (unit) => unit.state === "waiting");
        });
        /** The explicit start waits too, until `db` runs. */
        const startedFromWait = Effect.gen(function* () {
          yield* unitIs(web.id, (unit) => unit.state === "waiting");
          yield* startNow(db.id);
        });

        yield* crashIntoHeldWait;
        yield* supervisor.start(scene.admin, web.id);
        yield* startedFromWait;
        yield* unitIs(web.id, (unit) => unit.state === "running");

        yield* crashIntoHeldWait;
        yield* supervisor.stop(scene.admin, web.id);
        const stopped = yield* runtimeOf(web.id);
        assert.deepInclude(stopped, {
          state: "stopped",
          wanted: "stopped",
        });

        yield* startNow(db.id);
        yield* startNow(web.id);
        yield* crashIntoHeldWait;
        const unit = yield* Effect.forkChild(startNow(web.id));
        yield* startedFromWait;
        assert.include(["started", "alreadyRunning"], (yield* Fiber.join(unit))._tag);
        assert.strictEqual((yield* runtimeOf(web.id)).state, "running");
      }),
  );

  it.effect(
    "applies what was saved since on a crash restart, after its back-off: a fresh container, History says so",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const activity = yield* supervisor.activity;
        const control = yield* FakeEngineControl;
        const host = yield* FakeHostControl;
        const files = yield* ManagedFiles;
        const paper = yield* server(scene, "paper");
        const world = yield* volume(scene, "world");
        yield* mount(paper.id, world.id, "/data");
        const ops = yield* files.create(scene.admin, paper.id, {
          target: "/etc/ops.json",
          content: "[]",
        });
        const opsSource = `${MANAGED}/${paper.id}/${ops.id}`;
        yield* startNow(paper.id);
        const container = yield* containerOf(paper.id);

        yield* files.create(scene.admin, paper.id, {
          target: "/etc/whitelist.json",
          content: "[]",
        });
        yield* files.delete(scene.admin, paper.id, ops.id);
        yield* desire(paper.id, { ...SPEC, cmd: ["java", "-Xmx1G", "-jar", "paper.jar"] });
        const kept = yield* host.entry(opsSource);
        assert.strictEqual(kept?.type, "file", "the running container still binds it");

        yield* control.exit(container, { exitCode: 1 });
        const scheduled = yield* awaitActivity(
          activity,
          (entry) => entry._tag === "restartScheduled",
        );
        assert.deepInclude(scheduled, { delayMs: 1000 }, "a bad saved change backs off too");
        yield* TestClock.adjust(1000);
        const restarted = yield* awaitActivity(activity, (entry) => entry._tag === "restarted");
        assert.deepInclude(restarted, { outcome: "started" });
        const replaced = yield* containerOf(paper.id);
        assert.notStrictEqual(replaced, container);
        assert.strictEqual((yield* runtimeOf(paper.id)).state, "running");
        const created = yield* control.created;
        const made = created.at(-1)?.resolved;
        assert.deepStrictEqual(
          Arr.map(made?.mounts ?? [], (one) => one.target),
          ["/data", "/etc/whitelist.json"],
        );
        assert.include(made?.process.cmd ?? [], "-Xmx1G");
        const pruned = yield* host.entry(opsSource);
        assert.isUndefined(pruned);
        yield* check(historyOf(paper.id), (actual) =>
          assert.include(actual, "unit.restarted.applied"),
        );
        yield* expectValue(
          TestAccess.select`SELECT applied_spec_id = desired_spec_id FROM unit WHERE id = ${paper.id}`,
          [[1]],
        );
      }),
  );

  it.effect(
    "keeps the source of a file deleted while its replacement is made: the replacement binds it",
    () =>
      onNode(function* (scene) {
        const host = yield* FakeHostControl;
        const files = yield* ManagedFiles;
        const paper = yield* server(scene, "paper");
        const world = yield* volume(scene, "world");
        yield* mount(paper.id, world.id, "/data");
        const ops = yield* files.create(scene.admin, paper.id, {
          target: "/etc/ops.json",
          content: "[]",
        });
        yield* startNow(paper.id);
        yield* stopNow(scene.admin, paper.id);
        yield* files.create(scene.admin, paper.id, {
          target: "/etc/whitelist.json",
          content: "[]",
        });
        // Deleted once the replacement was built from it, before its start prunes.
        yield* Ref.set(
          scene.hooks.afterCreate,
          Option.some(
            files.delete(scene.admin, paper.id, ops.id).pipe(Effect.asVoid, Effect.orDie),
          ),
        );
        const started = yield* startNow(paper.id);
        assert.strictEqual(started._tag, "started");
        const bound = yield* host.entry(`${MANAGED}/${paper.id}/${ops.id}`);
        assert.strictEqual(bound?.type, "file", "the replacement binds it until it is replaced");

        // The next start replaces it with one made without the file: only now does it go.
        const binding = yield* containerOf(paper.id);
        yield* stopNow(scene.admin, paper.id);
        yield* startNow(paper.id);
        const replacement = yield* containerOf(paper.id);
        assert.notStrictEqual(replacement, binding);
        const pruned = yield* host.entry(`${MANAGED}/${paper.id}/${ops.id}`);
        assert.isUndefined(pruned);
      }),
  );

  it.effect("replaces a stopped container a person disconnected from its project network", () =>
    onNode(function* (scene) {
      const engine = yield* Engine;
      const control = yield* FakeEngineControl;
      const paper = yield* server(scene, "paper");
      const network = ContainerSpec.networkName(engine.installation, scene.project.id);
      yield* startNow(paper.id);
      yield* stopNow(scene.admin, paper.id);
      const first = yield* containerOf(paper.id);
      yield* startNow(paper.id);
      yield* stopNow(scene.admin, paper.id);
      const kept = yield* containerOf(paper.id);
      assert.strictEqual(kept, first, "an attached container is kept");

      yield* control.detachNetwork(first, network);
      yield* startNow(paper.id);
      const second = yield* containerOf(paper.id);
      const inspected = yield* engine.inspectContainer(second);

      assert.notStrictEqual(second, first);
      assert.hasAllKeys(inspected.networks, [network]);
      assert.isTrue(inspected.state.running);
      const gone = yield* Effect.flip(engine.inspectContainer(first));
      assert.strictEqual(gone._tag, "EngineNotFound");
    }),
  );

  it.effect("removes every managed-file source once the unit's container is discarded", () =>
    onNode(function* (scene) {
      const host = yield* FakeHostControl;
      const files = yield* ManagedFiles;
      const paper = yield* server(scene, "paper");
      const world = yield* volume(scene, "world");
      yield* mount(paper.id, world.id, "/data");
      const ops = yield* files.create(scene.admin, paper.id, {
        target: "/etc/ops.json",
        content: "[]",
      });
      yield* startNow(paper.id);
      yield* files.delete(scene.admin, paper.id, ops.id);
      const retained = yield* host.entry(`${MANAGED}/${paper.id}/${ops.id}`);
      assert.strictEqual(retained?.type, "file", "its container still binds it");
      yield* stopNow(scene.admin, paper.id);

      const built = yield* Layer.build(UnitContainersLayer.layer);
      const containers = Context.get(built, UnitContainers);
      yield* containers.discard(paper.id);
      // A recovery retry finds both halves done and changes nothing.
      yield* containers.discard(paper.id);
      const left = yield* host.entry(`${MANAGED}/${paper.id}`);
      assert.isUndefined(left);
    }),
  );

  it.effect(
    "halts on the third crash in 5 minutes: no more restarts, wanted running, reservation freed",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const activity = yield* supervisor.activity;
        const paper = yield* runningServer(scene, "paper");
        const container = yield* containerOf(paper.id);
        const control = yield* FakeEngineControl;
        const crash = Effect.andThen(
          control.exit(container, { exitCode: 1 }),
          awaitActivity(activity, (entry) => entry._tag === "observed" && entry.action === "die"),
        );
        const crashThenRestart = (delay: number) =>
          crash.pipe(
            Effect.andThen(awaitActivity(activity, (entry) => entry._tag === "restartScheduled")),
            Effect.andThen(TestClock.adjust(delay)),
            Effect.andThen(awaitActivity(activity, (entry) => entry._tag === "restarted")),
          );
        yield* crashThenRestart(1000);
        yield* crashThenRestart(2000);
        yield* crash;
        yield* recorded;

        const unit = yield* runtimeOf(paper.id);
        assert.deepInclude(unit, {
          state: "halted",
          wanted: "running",
          cause: HALTED_CAUSE,
        });
        yield* expectValue(startsOf, 3);
        yield* expectValue(budgetOf(paper.id), []);
        yield* check(historyOf(paper.id), (actual) => assert.include(actual, "unit.halted"));
        const states =
          yield* TestAccess.select`SELECT wanted_state, observed_state FROM unit WHERE id = ${paper.id}`;
        assert.deepStrictEqual(states, [["running", "halted"]]);
      }),
  );

  it.effect(
    "stays halted when the third crash is a restart whose start failed after the engine ran it",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const activity = yield* supervisor.activity;
        const paper = yield* runningServer(scene, "paper");
        const container = yield* containerOf(paper.id);
        const control = yield* FakeEngineControl;
        const crash = Effect.andThen(
          control.exit(container, { exitCode: 1 }),
          awaitActivity(activity, (entry) => entry._tag === "observed" && entry.action === "die"),
        );
        yield* crash;
        yield* awaitActivity(activity, (entry) => entry._tag === "restartScheduled");
        yield* TestClock.adjust(1000);
        yield* awaitActivity(activity, (entry) => entry._tag === "restarted");
        yield* crash;
        yield* awaitActivity(activity, (entry) => entry._tag === "restartScheduled");
        // The engine started it and it exited at once, but the start's response was lost.
        yield* Ref.set(
          scene.hooks.afterStart,
          Option.some(
            Effect.gen(function* () {
              yield* control.exit(container, { exitCode: 1 });
              return yield* EngineOffline.make({
                operation: "start container",
                cause: "response lost after start",
              });
            }),
          ),
        );
        yield* TestClock.adjust(2000);
        const restarted = yield* awaitActivity(
          activity,
          (entry) => entry._tag === "restarted" || entry._tag === "restartFailed",
        );
        // The engine's answer was lost, but it ran: the run is recorded, and judged a crash.
        assert.deepInclude(restarted, { _tag: "restarted", outcome: "started" });
        yield* recorded;

        const halted = yield* runtimeOf(paper.id);
        assert.deepInclude(halted, { state: "halted", cause: HALTED_CAUSE });
        yield* expectValue(startsOf, 3);
        yield* expectValue(budgetOf(paper.id), []);
      }),
  );

  it.effect(
    "holds a crash restart while the engine cannot say what runs, keeping its reservation, then restarts",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const activity = yield* supervisor.activity;
        const paper = yield* runningServer(scene, "paper");
        const container = yield* containerOf(paper.id);
        yield* (yield* FakeEngineControl).exit(container, { exitCode: 1 });
        yield* awaitActivity(activity, (entry) => entry._tag === "restartScheduled");
        yield* Ref.set(
          scene.hooks.inspect,
          Option.some({
            id: container,
            result: EngineOffline.make({ operation: "inspect container", cause: "offline" }),
          }),
        );
        yield* TestClock.adjust(1000);
        yield* TestClock.adjust(2000);
        // Nothing decided on what it cannot see: no start, the unit as the crash left it.
        const held = yield* runtimeOf(paper.id);
        assert.deepInclude(held, { state: "starting", cause: "Crashed." });
        yield* expectValue(startsOf, 1);
        yield* check(budgetOf(paper.id), (actual) => assert.lengthOf(actual, 1));
        yield* Ref.set(scene.hooks.inspect, Option.none());
        yield* TestClock.adjust(4000);
        yield* awaitActivity(activity, (entry) => entry._tag === "restarted");
        yield* expectValue(startsOf, 2);
      }),
  );

  it.effect(
    "stops with the intent recorded first: a planned stop, nothing restarted, reservation freed",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const activity = yield* supervisor.activity;
        const paper = yield* runningServer(scene, "paper");
        yield* supervisor.stop(scene.admin, paper.id);
        yield* awaitActivity(
          activity,
          (entry) => entry._tag === "observed" && entry.action === "stop",
        );
        yield* recorded;

        const unit = yield* runtimeOf(paper.id);
        assert.deepInclude(unit, {
          state: "stopped",
          wanted: "stopped",
        });
        yield* expectValue(runsOf(paper.id), [[1, "planned stop"]]);
        yield* expectValue(budgetOf(paper.id), []);
        const intents =
          yield* TestAccess.select`SELECT reason, ended_at IS NOT NULL FROM stop_intent`;
        assert.deepStrictEqual(intents, [["Stopped.", 1]]);
        const control = yield* FakeEngineControl;
        const calls = yield* control.calls;
        assert.include(calls, "stop container");
        yield* expectValue(startsOf, 1);
      }),
  );

  it.effect("serializes starts sharing a volume through the engine's start", () =>
    onNode(function* (scene) {
      const shared = yield* volume(scene, "shared");
      const first = yield* server(scene, "first");
      const second = yield* server(scene, "second");
      yield* mount(first.id, shared.id, "/data");
      yield* mount(second.id, shared.id, "/data");

      const held = yield* Deferred.make<void>();
      yield* Ref.set(scene.hooks.start, Option.some(held));
      const one = yield* Effect.forkChild(startNow(first.id));
      yield* unitIs(first.id, (unit) => unit.starting);
      const two = yield* Effect.forkChild(startNow(second.id));
      // Its container made, its start waits on the volume's start lock.
      yield* (yield* VolumeStartLocks.VolumeStartLocks).waiting.pipe(
        Stream.filter((volumes) => volumes.includes(shared.id)),
        Stream.runHead,
      );
      assert.isFalse((yield* runtimeOf(second.id)).starting, "it waits for the volume");
      yield* Deferred.succeed(held, undefined);
      assert.strictEqual((yield* Fiber.join(one))._tag, "started");
      assert.strictEqual((yield* Fiber.join(two))._tag, "started");
    }),
  );

  it.effect("stops an unadmitted engine start and records one History line", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const activity = yield* supervisor.activity;
      const paper = yield* runningServer(scene, "paper");
      yield* stopNow(scene.admin, paper.id);
      const container = yield* containerOf(paper.id);
      yield* (yield* Engine).startContainer(container);
      yield* awaitActivity(activity, (entry) => entry._tag === "driftStopped");
      yield* recorded;
      assert.isFalse((yield* (yield* Engine).inspectContainer(container)).state.running);
      assert.isNull((yield* runtimeOf(paper.id)).run);
      yield* expectValue(budgetOf(paper.id), []);
      const history = yield* historyOf(paper.id);
      assert.strictEqual(Arr.filter(history, (verb) => verb === "unit.stopped.drift").length, 1);
    }),
  );

  it.effect("keeps the first lines a server prints, attached before the engine's start", () =>
    onNode(function* (scene) {
      const control = yield* FakeEngineControl;
      const broker = yield* ConsoleBrokerLayer.ConsoleBroker;
      const paper = yield* server(scene, "paper");
      const encoder = new TextEncoder();
      // Printed the moment the process starts, before alloco records the run.
      yield* Ref.set(
        scene.hooks.afterStart,
        Option.some(
          Effect.flatMap(control.created, (created) =>
            control.writeOutput(ContainerId.make(created.at(-1)?.id ?? ""), {
              stream: "stdout",
              chunk: encoder.encode("Starting minecraft server version 1.21\n"),
            }),
          ),
        ),
      );
      const live = yield* broker.subscribe(paper.id);
      const first = yield* live.pipe(Stream.runHead, Effect.forkScoped);
      yield* startNow(paper.id);
      const line = yield* Fiber.join(first);
      assert.strictEqual(
        Option.getOrUndefined(Option.map(line, (found) => found.text)),
        "Starting minecraft server version 1.21",
      );
      const container = yield* containerOf(paper.id);
      const active = yield* broker.active(paper.id);
      assert.deepStrictEqual(Option.getOrUndefined(active), {
        containerId: container,
        generation: 1,
      });
    }),
  );

  it.effect("calls a stop by hand a manual stop and does not restart it", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const activity = yield* supervisor.activity;
      const paper = yield* runningServer(scene, "paper");
      const engine = yield* Engine;
      yield* Effect.flatMap(containerOf(paper.id), (id) => engine.stopContainer(id));
      yield* awaitActivity(
        activity,
        (entry) => entry._tag === "observed" && entry.action === "stop",
      );
      // Not started again within the settle window: a stop by hand, not a restart.
      yield* TestClock.adjust("3 seconds");
      yield* recorded;
      yield* expectValue(runsOf(paper.id), [[1, "manual stop"]]);
      yield* expectRuntime(paper.id, {
        state: "stopped",
        cause: "Stopped outside alloco.",
        wanted: "stopped",
      });
      yield* check(historyOf(paper.id), (actual) => assert.include(actual, "unit.stopped.outside"));
      yield* expectValue(budgetOf(paper.id), []);
      yield* expectValue(startsOf, 1);
    }),
  );

  it.effect(
    "samples every 2 s into the ring and the unit.metrics stream, rolls minutes up and prunes 7 days",
    () =>
      Effect.flatMap(toMinuteBoundary, (minute) =>
        onNode(function* (scene) {
          yield* (yield* NodeProbe).runSystem;
          const paper = yield* runningServer(scene, "paper");
          const container = yield* containerOf(paper.id);
          const host = yield* FakeHostControl;
          const control = yield* FakeEngineControl;
          const path = Cgroups.containerPath(container);
          const at = (usageUsec: number, readBytes: number) =>
            host.setCgroup(path, {
              ...FakeHost.freshCgroup,
              cpu: {
                usageUsec,
                userUsec: 0,
                systemUsec: 0,
                nrPeriods: 0,
                nrThrottled: 0,
                throttledUsec: 0,
              },
              memory: { ...FakeHost.freshCgroup.memory, current: 300 * MiB },
              io: { readBytes, writeBytes: 0 },
            });
          yield* control.setStats(container, {
            networks: { rxBytes: 10, txBytes: 20 },
            cpuUsageNanos: 0,
            memoryBytes: 0,
            pids: 1,
          });
          const bus = yield* EventBus.EventBus;
          const live = yield* bus.subscribe({});
          const metrics = yield* MetricsLoop;

          yield* at(0, 0);
          yield* metrics.tickOnce;
          yield* TestClock.adjust(2000);
          yield* at(1_000_000, 4096);
          yield* metrics.tickOnce;

          const signals = yield* Queue.clear(live);
          const samples = Arr.flatMap(signals, (signal) =>
            signal._tag === "metrics" ? [signal.event] : [],
          );
          assert.strictEqual(samples.length, 2);
          assert.deepInclude(samples[1], {
            type: "unit.metrics",
            scope: `unit:${paper.id}`,
            resourceId: paper.id,
          });
          assert.deepInclude(samples[1]?.data, {
            cpuCores: 0.5,
            memoryBytes: 300 * MiB,
            rxBytesTotal: 10,
            readBytesTotal: 4096,
            intervalMs: 2000,
          });

          const old = 0;
          yield* write(
            WriteSql.use(
              (sql) => sql`
            INSERT INTO metric_rollup (unit_id, bucket, cpu_nanos, memory_bytes_max, rx_bytes, tx_bytes, read_bytes, written_bytes)
            VALUES (${paper.id}, ${old}, 1, 1, 1, 1, 1, 1)
          `,
            ),
          );
          yield* TestClock.adjust(60_000);
          yield* metrics.flushRollups;
          const rollups =
            yield* TestAccess.select`SELECT bucket, cpu_nanos, memory_bytes_max, read_bytes FROM metric_rollup`;
          assert.deepStrictEqual(rollups, [[minute, 1_000_000_000, 300 * MiB, 4096]]);

          const read = yield* metrics.readMetrics(scene.admin, paper.id);
          assert.strictEqual(read.value.samples.length, 2);
          assert.strictEqual(read.value.rollups.length, 1);
        }),
      ),
  );

  it.effect("keeps sampling the installed node across a failed inspect until it is gone", () =>
    onNode(function* () {
      const probe = yield* NodeProbe;
      yield* probe.runSystem.pipe(
        Effect.provideService(NodeSelf, {
          storageDir: Effect.succeedNone,
          container: Effect.succeedSome({
            id: "node",
            name: "alloco",
            restartPolicy: "always",
            watched: true,
          }),
          lastUpdate: Effect.succeedNone,
        }),
      );
      const host = yield* FakeHostControl;
      const path = Cgroups.nodePath("node");
      const sample = (usageUsec: number) =>
        host.setCgroup(path, {
          ...FakeHost.freshCgroup,
          cpu: { ...Option.getOrThrow(Option.fromNullishOr(FakeHost.freshCgroup.cpu)), usageUsec },
          memory: { ...FakeHost.freshCgroup.memory, current: 60 * MiB },
        });
      const registry: Metric.MetricRegistry = new Map();
      const metrics = yield* MetricsLoop;
      const tick = metrics.tickOnce.pipe(
        Effect.andThen(Metric.snapshot),
        Effect.map(Arr.filter((m) => m.id.startsWith("alloco_server_"))),
        Effect.provideService(Metric.MetricRegistry, registry),
      );
      yield* sample(5_000_000);
      yield* tick;
      yield* probe.runSystem.pipe(
        Effect.provideService(NodeSelf, {
          storageDir: Effect.succeedNone,
          container: Effect.fail("containerd timed out"),
          lastUpdate: Effect.succeedNone,
        }),
      );
      yield* sample(5_250_000);
      const points = yield* tick;
      const cpu = points.find((m) => m.id === "alloco_server_cpu_seconds_total");
      assert.deepStrictEqual(cpu?.attributes, {
        organisation: "@system",
        project: "alloco",
        server: "alloco",
      });
      assert.isFalse(points.some((m) => m.id.includes("network") || m.id.includes("cpu_limit")));
      assert.strictEqual(cpu?.type === "Counter" && cpu.state.count, 0.25);
      yield* probe.runSystem;
      assert.deepStrictEqual(yield* tick, []);
    }),
  );

  it.effect(
    "exports what each running server uses under its names, and drops it once stopped or renamed",
    () =>
      onNode(function* (scene) {
        const paper = yield* runningServer(scene, "paper");
        const container = yield* containerOf(paper.id);
        const host = yield* FakeHostControl;
        const control = yield* FakeEngineControl;
        const path = Cgroups.containerPath(container);
        const at = (usageUsec: number, readBytes: number, rxBytes: number) =>
          Effect.andThen(
            host.setCgroup(path, {
              ...FakeHost.freshCgroup,
              cpu: {
                usageUsec,
                userUsec: 0,
                systemUsec: 0,
                nrPeriods: 0,
                nrThrottled: 0,
                throttledUsec: 0,
              },
              memory: { ...FakeHost.freshCgroup.memory, current: 300 * MiB },
              io: { readBytes, writeBytes: 0 },
            }),
            control.setStats(container, {
              networks: { rxBytes, txBytes: 0 },
              cpuUsageNanos: 0,
              memoryBytes: 0,
              pids: 1,
            }),
          );
        const registry: Metric.MetricRegistry = new Map();
        const metrics = yield* MetricsLoop;
        const tick = metrics.tickOnce.pipe(Effect.provideService(Metric.MetricRegistry, registry));
        const exported = Effect.map(
          Metric.snapshot.pipe(Effect.provideService(Metric.MetricRegistry, registry)),
          (snapshots) =>
            Arr.flatMap(snapshots, (snapshot) =>
              snapshot.id.startsWith("alloco_server_")
                ? [
                    {
                      id: snapshot.id,
                      attributes: snapshot.attributes,
                      value:
                        snapshot.type === "Counter"
                          ? snapshot.state.count
                          : snapshot.type === "Gauge"
                            ? snapshot.state.value
                            : null,
                    },
                  ]
                : [],
            ),
        );
        const valueOf = (
          found: ReadonlyArray<{ readonly id: string; readonly value: unknown }>,
          id: string,
        ) => found.find((entry) => entry.id === id)?.value;

        // Before the node probe knows the cgroup driver, only the engine answers: no disk counters.
        yield* at(5_000_000, 1_000_000, 100);
        yield* tick;
        const first = yield* exported;
        assert.strictEqual(valueOf(first, "alloco_server_cpu_seconds_total"), 0);
        assert.strictEqual(valueOf(first, "alloco_server_disk_read_bytes_total"), 0);
        assert.deepStrictEqual(first[0]?.attributes, {
          organisation: "xpdustry",
          project: "games",
          server: "paper",
        });

        // The cgroup's first answer only sets where disk and CPU count from: what the run read
        // before is no burst in this interval, and a change of CPU source is no time spent.
        yield* (yield* NodeProbe).runSystem;
        yield* TestClock.adjust(2000);
        yield* at(5_000_000, 1000, 150);
        yield* tick;
        const probed = yield* exported;
        assert.strictEqual(valueOf(probed, "alloco_server_cpu_seconds_total"), 0);
        assert.strictEqual(valueOf(probed, "alloco_server_disk_read_bytes_total"), 0);
        assert.strictEqual(valueOf(probed, "alloco_server_network_receive_bytes_total"), 50);
        assert.strictEqual(valueOf(probed, "alloco_server_memory_bytes"), 300 * MiB);

        yield* TestClock.adjust(2000);
        yield* at(6_500_000, 5096, 150);
        yield* tick;
        const second = yield* exported;
        assert.strictEqual(valueOf(second, "alloco_server_cpu_seconds_total"), 1.5);
        assert.strictEqual(valueOf(second, "alloco_server_disk_read_bytes_total"), 4096);
        assert.strictEqual(valueOf(second, "alloco_server_network_receive_bytes_total"), 50);
        assert.strictEqual(valueOf(second, "alloco_server_cpu_limit_cores"), 1);
        assert.strictEqual(valueOf(second, "alloco_server_memory_limit_bytes"), 512 * MiB);

        // A renamed server's series go by its new name only, counting afresh.
        yield* (yield* Units).update(scene.admin, paper.id, {
          name: "parchment",
          revision: paper.revision,
        });
        yield* TestClock.adjust(2000);
        yield* tick;
        const renamed = yield* exported;
        assert.isNotEmpty(renamed);
        assert.isTrue(Arr.every(renamed, (entry) => entry.attributes?.["server"] === "parchment"));
        assert.strictEqual(valueOf(renamed, "alloco_server_cpu_seconds_total"), 0);

        yield* stopNow(scene.admin, paper.id);
        yield* tick;
        assert.deepStrictEqual(yield* exported, []);
      }),
  );

  it.effect(
    "counts an OOM kill seen in memory.events once, as evidence, while the server runs",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const activity = yield* supervisor.activity;
        yield* (yield* NodeProbe).runSystem;
        const paper = yield* runningServer(scene, "paper");
        const container = yield* containerOf(paper.id);
        const host = yield* FakeHostControl;
        const path = Cgroups.containerPath(container);
        const events = (oomKill: number) =>
          host.setCgroup(path, {
            ...FakeHost.freshCgroup,
            memory: {
              ...FakeHost.freshCgroup.memory,
              events: { low: 0, high: 0, max: 0, oom: oomKill, oomKill },
            },
          });
        const metrics = yield* MetricsLoop;
        yield* events(0);
        yield* metrics.tickOnce;
        yield* events(1);
        yield* metrics.tickOnce;
        yield* metrics.tickOnce;
        const evidence = yield* awaitActivity(activity, (entry) => entry._tag === "oomEvidence");
        assert.deepInclude(evidence, { source: "cgroup" });
        const unit = yield* runtimeOf(paper.id);
        assert.strictEqual(unit.state, "running");
        yield* recorded;
        yield* expectValue(runsOf(paper.id), [[1, null]]);
      }),
  );

  it.effect(
    "re-applies memory limits when something on the host re-enabled swap, and records them",
    () =>
      onNode(function* (scene) {
        const control = yield* FakeEngineControl;
        const paper = yield* runningServer(scene, "paper");
        const container = yield* containerOf(paper.id);
        // Saved limits the engine never took, as a limits step it refused leaves them.
        yield* write(
          WriteSql.use(
            (sql) => sql`
              UPDATE unit SET limits_json = json_set(limits_json, '$.memoryMiB', 2048)
              WHERE id = ${paper.id}
            `,
          ),
        );
        const behind = (yield* ReadDb).read(UnitConfig.limitsBehind(paper.id));
        yield* expectValue(behind, true);
        const host = yield* FakeHostControl;
        const path = Cgroups.containerPath(container);
        yield* host.setCgroup(path, {
          ...FakeHost.freshCgroup,
          memory: { ...FakeHost.freshCgroup.memory, swapMax: null },
        });
        const metrics = yield* MetricsLoop;
        yield* metrics.tickOnce;
        yield* check(control.calls, (actual) => assert.notInclude(actual, "update container"));

        yield* host.setCgroup(path, FakeHost.freshCgroup);
        yield* metrics.tickOnce;
        yield* check(control.calls, (actual) => assert.notInclude(actual, "update container"));

        yield* host.updateCgroup(path, (found) => ({
          ...found,
          memory: { ...found.memory, swapMax: "max" },
        }));
        const live = yield* (yield* EventBus.EventBus).subscribe({});
        yield* metrics.tickOnce;
        yield* Effect.repeat(scene.logged, {
          times: 200,
          until: (actual) => actual.includes("unit.swap.rezeroed"),
        });
        yield* check(control.calls, (actual) => assert.include(actual, "update container"));
        const limits = yield* control.limitsOf(container);
        assert.strictEqual(limits.swapBytes, 0);
        assert.strictEqual(limits.memoryBytes, 2048 * MiB);
        yield* expectValue(behind, false);
        // The server's page said its limits had not applied: whoever shows it hears they now have.
        const told = Arr.flatMap(yield* Queue.clear(live), (signal) =>
          signal._tag === "event" && signal.event.resourceId === paper.id
            ? [signal.event.type]
            : [],
        );
        assert.deepStrictEqual(told, ["resource.changed"]);
        yield* check(scene.logged, (actual) => assert.include(actual, "unit.swap.rezeroed"));
      }),
  );

  it.effect("does not put older limits back when a swap repair overlaps a limits change", () =>
    onNode(function* (scene) {
      const control = yield* FakeEngineControl;
      const containers = yield* UnitContainers;
      const paper = yield* runningServer(scene, "paper");
      const container = yield* containerOf(paper.id);
      yield* (yield* FakeHostControl).setCgroup(Cgroups.containerPath(container), {
        ...FakeHost.freshCgroup,
        memory: { ...FakeHost.freshCgroup.memory, swapMax: "max" },
      });
      const repair = yield* control.pauseNext("update container");
      const tick = yield* Effect.forkChild((yield* MetricsLoop).tickOnce);
      yield* Deferred.await(repair.reached);
      yield* write(
        WriteSql.use(
          (sql) => sql`
            UPDATE unit SET limits_json = json_set(limits_json, '$.memoryMiB', 2048)
            WHERE id = ${paper.id}
          `,
        ),
      );
      const change = yield* Effect.forkChild(containers.applyLimits(paper.id));
      yield* Effect.repeat(Effect.yieldNow, { times: 50 });
      yield* Deferred.succeed(repair.release, undefined);
      yield* Fiber.join(tick);
      yield* Fiber.join(change);
      const { memoryBytes } = yield* control.limitsOf(container);
      assert.strictEqual(memoryBytes, 2048 * MiB);
      yield* expectValue((yield* ReadDb).read(UnitConfig.limitsBehind(paper.id)), false);
    }),
  );

  it.effect("keeps sampling while the engine is slow to repair a server's swap", () =>
    onNode(function* (scene) {
      const control = yield* FakeEngineControl;
      const metrics = yield* MetricsLoop;
      const paper = yield* runningServer(scene, "paper");
      const container = yield* containerOf(paper.id);
      yield* (yield* FakeHostControl).setCgroup(Cgroups.containerPath(container), {
        ...FakeHost.freshCgroup,
        memory: { ...FakeHost.freshCgroup.memory, swapMax: "max" },
      });
      const repair = yield* control.pauseNext("update container");
      const tick = Effect.andThen(metrics.tickOnce, TestClock.adjust("2 seconds"));
      yield* Effect.forkChild(Effect.repeat(tick, { times: 2 }));
      yield* Deferred.await(repair.reached);
      yield* Effect.repeat(Effect.yieldNow, { times: 200 });
      const sampled = yield* metrics.readMetrics(scene.admin, paper.id);
      assert.strictEqual(sampled.value.samples.length, 3);
      const calls = yield* control.calls;
      const repairs = Arr.filter(calls, (call) => call === "update container");
      assert.strictEqual(repairs.length, 1);
      yield* Deferred.succeed(repair.release, undefined);
    }),
  );

  it.effect("stops a server over the cap of a volume whose mount was removed since", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const paper = yield* server(scene, "paper");
      const data = yield* volume(scene, "data", 64 * MiB);
      yield* mount(paper.id, data.id, "/data");
      yield* startNow(paper.id);
      yield* (yield* FakeHostControl).setUsage(data.directory, {
        bytesUsed: 65 * MiB,
        inodesUsed: 3,
      });
      yield* (yield* Host).invalidateDiskUsageCache(data.directory);
      const over = yield* (yield* Volumes).overCapVolumes(paper.id);
      yield* write(WriteSql.use((sql) => sql`DELETE FROM mount WHERE unit_id = ${paper.id}`));
      const run = (yield* runtimeOf(paper.id)).run;
      assert.isNotNull(run);
      yield* supervisor.stopForDiskLimit(paper.id, run.runId, over);
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "stopped");
    }),
  );

  it.effect("stops no server for a measurement its cap or its run has outlived", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const volumes = yield* Volumes;
      const host = yield* FakeHostControl;
      const paper = yield* server(scene, "paper");
      const data = yield* volume(scene, "data", 64 * MiB);
      yield* mount(paper.id, data.id, "/data");
      yield* startNow(paper.id);
      const runNow = Effect.map(supervisor.view(paper.id), (view) =>
        Option.getOrThrow(Option.flatMapNullishOr(view, ({ run }) => run)),
      );
      const { runId } = yield* runNow;
      yield* host.setUsage(data.directory, { bytesUsed: 65 * MiB, inodesUsed: 3 });
      yield* (yield* Host).invalidateDiskUsageCache(data.directory);
      const over = yield* volumes.overCapVolumes(paper.id);
      assert.strictEqual(over.length, 1);

      const setCap = (bytes: number) =>
        write(
          WriteSql.use((sql) => sql`UPDATE volume SET cap_bytes = ${bytes} WHERE id = ${data.id}`),
        );
      yield* setCap(96 * MiB);
      yield* supervisor.stopForDiskLimit(paper.id, runId, over);
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "running", "its cap was raised");

      yield* stopNow(scene.admin, paper.id);
      yield* startNow(paper.id);
      yield* setCap(64 * MiB);
      yield* supervisor.stopForDiskLimit(paper.id, runId, over);
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "running", "another run was measured");
      yield* supervisor.stopForDiskLimit(paper.id, (yield* runNow).runId, over);
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "stopped");
    }),
  );

  it.effect("leaves no spans while it samples, and traces the stop a sample leads to", () =>
    onNode(function* (scene) {
      yield* (yield* NodeProbe).runSystem;
      const paper = yield* server(scene, "paper");
      const data = yield* volume(scene, "data", 64 * MiB);
      yield* mount(paper.id, data.id, "/data");
      yield* startNow(paper.id);
      const container = yield* containerOf(paper.id);
      const host = yield* FakeHostControl;
      yield* host.setCgroup(Cgroups.containerPath(container), FakeHost.freshCgroup);
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const metrics = yield* MetricsLoop;
      const tick = metrics.tickOnce.pipe(Effect.withTracer(tracer));
      const names = () => Arr.map(spans, (span) => span.name);

      // Its first sample also checks the disk limits, as every 30 s.
      yield* tick;
      const sampled = yield* metrics.readMetrics(scene.admin, paper.id);
      assert.strictEqual(sampled.value.samples.length, 1);
      assert.deepStrictEqual(names(), []);

      yield* host.setUsage(data.directory, { bytesUsed: 65 * MiB, inodesUsed: 3 });
      yield* (yield* Host).invalidateDiskUsageCache(data.directory);
      yield* TestClock.adjust(30_000);
      yield* tick;
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "stopped");
      assert.include(names(), "UnitReconciler.stopForDiskLimit");
      assert.notInclude(names(), "MetricsLoop.checkDisk");
    }),
  );

  it.effect("checks a running server's soft disk limit every 30 seconds, not every sample", () =>
    onNode(function* (scene) {
      const paper = yield* server(scene, "paper");
      const data = yield* volume(scene, "data", 64 * MiB);
      yield* mount(paper.id, data.id, "/data");
      yield* startNow(paper.id);
      const container = yield* containerOf(paper.id);
      const host = yield* FakeHostControl;
      yield* host.setCgroup(Cgroups.containerPath(container), FakeHost.freshCgroup);
      const metrics = yield* MetricsLoop;
      yield* metrics.tickOnce;
      yield* host.setUsage(data.directory, { bytesUsed: 65 * MiB, inodesUsed: 3 });
      yield* (yield* Host).invalidateDiskUsageCache(data.directory);
      yield* TestClock.adjust(2000);
      yield* metrics.tickOnce;
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "running");

      yield* TestClock.adjust(28_000);
      yield* metrics.tickOnce;
      const stopped = yield* runtimeOf(paper.id);
      assert.deepInclude(stopped, { state: "stopped", cause: DISK_LIMIT_CAUSE });
    }),
  );

  it.effect(
    "stops a server found over its soft disk limit, saying so, and keeps refusing its start",
    () =>
      onNode(function* (scene) {
        const paper = yield* server(scene, "paper");
        const data = yield* volume(scene, "data", 64 * MiB);
        yield* mount(paper.id, data.id, "/data");
        yield* startNow(paper.id);
        const container = yield* containerOf(paper.id);
        const host = yield* FakeHostControl;
        yield* host.setCgroup(Cgroups.containerPath(container), FakeHost.freshCgroup);
        yield* host.setUsage(data.directory, { bytesUsed: 65 * MiB, inodesUsed: 3 });
        yield* (yield* Host).invalidateDiskUsageCache(data.directory);
        yield* (yield* MetricsLoop).tickOnce;

        const unit = yield* runtimeOf(paper.id);
        assert.deepInclude(unit, {
          state: "stopped",
          cause: DISK_LIMIT_CAUSE,
          wanted: "running",
        });
        yield* check(historyOf(paper.id), (actual) =>
          assert.include(actual, "unit.stopped.diskLimit"),
        );
        const refused = yield* Effect.flip(startNow(paper.id));
        assert.strictEqual(refused._tag, "DiskLimitExceeded");

        const inodeCap = ProjectQuota.inodeCapOf(64 * MiB);
        yield* host.setUsage(data.directory, { bytesUsed: 4096, inodesUsed: 3 });
        yield* (yield* Host).invalidateDiskUsageCache(data.directory);
        yield* startNow(paper.id);
        const restarted = yield* containerOf(paper.id);
        yield* host.setCgroup(Cgroups.containerPath(restarted), FakeHost.freshCgroup);
        yield* host.setUsage(data.directory, { bytesUsed: 4096, inodesUsed: inodeCap + 1 });
        yield* (yield* Host).invalidateDiskUsageCache(data.directory);
        yield* (yield* MetricsLoop).tickOnce;

        const stoppedInodes = yield* runtimeOf(paper.id);
        assert.deepInclude(stoppedInodes, {
          state: "stopped",
          cause: DISK_LIMIT_CAUSE,
          wanted: "running",
        });
        const refusedInodes = yield* Effect.flip(startNow(paper.id));
        assert.strictEqual(refusedInodes._tag, "DiskLimitExceeded");
        assert.include(refusedInodes.message, `data holds ${inodeCap + 1} of ${inodeCap} entries`);
      }),
  );

  it.effect(
    "checks the disk of a unit whose sample hangs, and of the others without waiting on it",
    () =>
      onNode(function* (scene) {
        yield* (yield* NodeProbe).runSystem;
        const host = yield* FakeHostControl;
        const overFull = Effect.fn("overFull")(function* (name: string) {
          const unit = yield* server(scene, name);
          const data = yield* volume(scene, `${name}-data`, 64 * MiB);
          yield* mount(unit.id, data.id, "/data");
          yield* startNow(unit.id);
          yield* host.setUsage(data.directory, { bytesUsed: 65 * MiB, inodesUsed: 3 });
          yield* (yield* Host).invalidateDiskUsageCache(data.directory);
          return unit;
        });
        const stuck = yield* overFull("stuck");
        const other = yield* overFull("other");
        const slow = yield* containerOf(stuck.id);
        yield* Ref.set(scene.hooks.slowStats, Option.some(slow));

        const metrics = yield* MetricsLoop;
        const ticking = yield* Effect.forkChild(metrics.tickOnce, { startImmediately: true });
        yield* unitIs(other.id, (unit) => unit.state === "stopped");
        assert.strictEqual((yield* runtimeOf(other.id)).cause, DISK_LIMIT_CAUSE);
        assert.strictEqual((yield* runtimeOf(stuck.id)).state, "running");

        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(ticking);
        const stopped = yield* runtimeOf(stuck.id);
        assert.deepInclude(stopped, { state: "stopped", cause: DISK_LIMIT_CAUSE });
        const logged = yield* scene.logged;
        assert.include(logged, "unit.metrics.failed");
        assert.include(logged, "unit.cgroup.missing");
      }),
  );
});
