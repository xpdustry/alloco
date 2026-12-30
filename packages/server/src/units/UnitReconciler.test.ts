import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { Units } from "#catalog/Units.ts";
import { holdUnit } from "#ops/Holds.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { NOT_ENOUGH_BUDGET } from "./reconciler/Causes.ts";
import { expectValue } from "./TestLifecycle.ts";
import {
  containerOf,
  exactRuns,
  holdByOperation,
  mount,
  onNode,
  runningServer,
  runtimeOf,
  server,
  startNow,
  startsOf,
  unitIs,
  volume,
  write,
} from "./TestLifecycleHarness.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

const letGo = write(WriteSql.use((sql) => sql`DELETE FROM operation_lock`));

layer(TestStore.platform, { buildPerTest: true })("unit reconciler", (it) => {
  it.effect("cannot tell the health of a server that alloco paused", () =>
    onNode(function* (scene) {
      const reconciler = yield* UnitReconciler;
      const paper = yield* runningServer(scene, "paper");
      const hold = yield* holdUnit(yield* ReadDb, yield* holdByOperation(paper.id))(paper.id);
      const freezer = yield* (yield* Engine).freezerOf(yield* containerOf(paper.id));
      const health = reconciler.healthOf(paper.id);
      assert.strictEqual((yield* health)._tag, "healthy");
      const paused = yield* reconciler.whilePaused([{ hold, freezer }], "20 seconds", health);
      assert.strictEqual(Option.getOrNull(paused)?._tag, "unknown");
      assert.strictEqual((yield* health)._tag, "healthy");
    }),
  );

  it.effect("does nothing more for an operation that let go of the server", () =>
    onNode(function* (scene) {
      const reconciler = yield* UnitReconciler;
      const engine = yield* Engine;
      const paper = yield* runningServer(scene, "paper");
      const container = yield* containerOf(paper.id);
      const operation = yield* holdByOperation(paper.id);
      const hold = yield* holdUnit(yield* ReadDb, operation)(paper.id);

      const stopping = yield* (yield* FakeEngineControl).pauseNext("stop container");
      const restart = yield* Effect.forkChild(TestAccess.refusal(reconciler.restartFor(hold)));
      yield* Deferred.await(stopping.reached);
      yield* letGo;
      yield* Deferred.succeed(stopping.release, undefined);
      assert.strictEqual(yield* Fiber.join(restart), "OperationBusy");
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "stopped");
      yield* expectValue(startsOf, 1);

      yield* reconciler.startFor(paper.id, { operationId: null });
      const freezer = yield* engine.freezerOf(container);
      const refused = yield* Effect.all(
        [
          TestAccess.refusal(
            reconciler.whilePaused([{ hold, freezer }], "20 seconds", Effect.succeed("paused")),
          ),
          TestAccess.refusal(reconciler.stopFor(hold, { reason: "Stopped for a restore." })),
          TestAccess.refusal(reconciler.pauseFor(hold)),
        ],
        { concurrency: 1 },
      );
      assert.deepStrictEqual(refused, ["OperationBusy", "OperationBusy", "OperationBusy"]);
      const { state } = yield* engine.inspectContainer(container);
      assert.deepInclude(state, { running: true, paused: false });
    }),
  );

  it.effect("gives the run the ID that whoever asked for the start was told", () =>
    onNode(function* (scene) {
      const paper = yield* server(scene, "paper");
      const promised = yield* (yield* UnitReconciler).start(scene.admin, paper.id);
      yield* unitIs(paper.id, (unit) => unit.state === "running");
      assert.strictEqual((yield* runtimeOf(paper.id)).run?.runId, promised);
    }),
  );

  it.effect("refuses to start a server that has no saved configuration", () =>
    onNode(function* (scene) {
      const { id: bare } = yield* (yield* Units).create(scene.admin, scene.project.id, {
        name: "bare",
        kind: "game",
        limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 256 },
      });
      const start = (yield* UnitReconciler).startFor(bare, { operationId: null });
      const refused = yield* Effect.flip(start);
      assert.include(refused.message, "This server has no saved configuration to run.");
      const wanted = yield* TestAccess.select`SELECT wanted_state FROM unit WHERE id = ${bare}`;
      assert.deepStrictEqual(wanted, [["stopped"]]);
    }),
  );

  it.effect("gives up on a container that does not answer an inspection within 5 seconds", () =>
    onNode(function* (scene) {
      const paper = yield* runningServer(scene, "paper");
      const id = yield* containerOf(paper.id);
      yield* Ref.set(scene.hooks.inspect, Option.some({ id, result: Effect.never }));
      const stop = yield* Effect.forkChild(
        Effect.flip((yield* UnitReconciler).stop(scene.admin, paper.id)),
      );
      yield* TestClock.adjust("5 seconds");
      const error = yield* Fiber.join(stop);
      assert.instanceOf(error, EngineOffline);
    }),
  );

  it.effect("makes a new container when someone disconnected the server's from its network", () =>
    onNode(function* (scene) {
      const reconciler = yield* UnitReconciler;
      const engine = yield* Engine;
      const paper = yield* runningServer(scene, "paper");
      const before = yield* containerOf(paper.id);
      yield* reconciler.stop(scene.admin, paper.id);
      const found = yield* engine.inspectContainer(before);
      yield* Ref.set(
        scene.hooks.inspect,
        Option.some({ id: before, result: Effect.succeed({ ...found, networks: {} }) }),
      );
      yield* reconciler.startFor(paper.id, { operationId: null });
      assert.notStrictEqual(yield* containerOf(paper.id), before);
    }),
  );

  it.effect("keeps a server running rather than restart it on files that are incomplete", () =>
    onNode(function* (scene) {
      const reconciler = yield* UnitReconciler;
      const paper = yield* server(scene, "paper");
      const world = yield* volume(scene, "world");
      yield* mount(paper.id, world.id, "/data");
      yield* startNow(paper.id);
      const operation = yield* holdByOperation(paper.id);
      const hold = yield* holdUnit(yield* ReadDb, operation)(paper.id);
      yield* write(
        WriteSql.use(
          (sql) =>
            sql`UPDATE volume SET interrupted_write = json_object('operation', ${operation})`,
        ),
      );
      const refused = yield* Effect.flip(reconciler.restartFor(hold));
      assert.deepInclude(refused, { _tag: "Conflict", code: "volume_incomplete" });
      yield* letGo;
      const again = yield* Effect.flip(reconciler.restart(scene.admin, paper.id));
      assert.deepInclude(again, { _tag: "Conflict", code: "volume_incomplete" });
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "running");
      yield* expectValue(startsOf, 1);
    }),
  );

  it.effect("keeps what a server wrote over a managed file when it restarts after a crash", () =>
    onNode(function* (scene) {
      const host = yield* FakeHostControl;
      const paper = yield* server(scene, "paper");
      const world = yield* volume(scene, "world");
      yield* mount(paper.id, world.id, "/data");
      yield* (yield* ManagedFiles).create(scene.admin, paper.id, {
        target: "/data/ops.json",
        content: "[]",
      });
      yield* startNow(paper.id);
      yield* host.addFile(`${world.directory}/ops.json`, new TextEncoder().encode("[1]"));
      yield* (yield* FakeEngineControl).exit(yield* containerOf(paper.id), { exitCode: 1 });
      yield* unitIs(paper.id, (unit) => unit.run === null && unit.state === "starting");
      yield* TestClock.adjust("1 second");
      yield* unitIs(paper.id, (unit) => unit.state === "running");
      const kept = yield* host.entry(`${world.directory}/ops.json`);
      assert.strictEqual(
        kept?.type === "file" ? new TextDecoder().decode(kept.content) : kept?.type,
        "[1]",
      );
    }),
  );

  it.effect(
    "calls a start that never reached the engine failed, not one whose answer was lost",
    () =>
      onNode(function* (scene) {
        const reconciler = yield* UnitReconciler;
        const paper = yield* runningServer(scene, "paper");
        yield* reconciler.stop(scene.admin, paper.id);
        yield* (yield* FakeEngineControl).failNext("start container");
        const failed = yield* TestAccess.refusal(
          reconciler.startFor(paper.id, { operationId: null }),
        );
        assert.strictEqual(failed, "EngineOffline");
        assert.isNull((yield* runtimeOf(paper.id)).run);

        const offline = EngineOffline.make({ operation: "start container", cause: "no answer" });
        yield* Ref.set(scene.hooks.afterStart, Option.some(Effect.fail(offline)));
        yield* reconciler.startFor(paper.id, { operationId: null });
        assert.strictEqual((yield* runtimeOf(paper.id)).state, "running");
        yield* expectValue(exactRuns(paper.id), [
          [1, 0, "planned stop", 143, 0],
          [2, 1, null, null, 0],
        ]);
      }),
  );

  it.effect("leaves a server its budget no longer fits wanted running, and starts the others", () =>
    onNode(function* (scene) {
      const reconciler = yield* UnitReconciler;
      const paper = yield* server(scene, "paper");
      const lobby = yield* server(scene, "lobby");
      yield* TestAccess.setBudget(scene.admin, scene.org, {
        cpuMillis: 1000,
        memoryMiB: null,
        diskMiB: null,
      });
      const outcomes = yield* reconciler.startAllFor([paper.id, lobby.id], { operationId: null });
      const refused = [paper.id, lobby.id].filter((id) => outcomes.get(id) !== null);
      assert.deepStrictEqual(
        refused.map((id) => outcomes.get(id)),
        [NOT_ENOUGH_BUDGET],
      );
      const wanted = yield* TestAccess.select`
        SELECT wanted_state, observed_state FROM unit ORDER BY observed_state
      `;
      assert.deepStrictEqual(wanted, [
        ["running", "running"],
        ["running", "stopped"],
      ]);
    }),
  );

  it.effect("forgets what a container ran once it is gone", () =>
    onNode(function* (scene) {
      const reconciler = yield* UnitReconciler;
      const paper = yield* runningServer(scene, "paper");
      yield* reconciler.stop(scene.admin, paper.id);
      yield* (yield* Engine).removeContainer(yield* containerOf(paper.id));
      yield* reconciler.wake(paper.id);
      const applied = TestAccess.select`SELECT applied_container_id, applied_spec_id FROM unit`;
      yield* Effect.repeat(applied, { until: ([row]) => row?.[0] === null });
      yield* expectValue(applied, [[null, null]]);
    }),
  );

  it.effect("counts no crash when it stops a server that should not run", () =>
    onNode(function* (scene) {
      const paper = yield* runningServer(scene, "paper");
      yield* write(WriteSql.use((sql) => sql`UPDATE unit SET wanted_state = 'stopped'`));
      yield* (yield* UnitReconciler).wake(paper.id);
      yield* unitIs(paper.id, (unit) => unit.state === "stopped" && unit.run === null);
      yield* expectValue(exactRuns(paper.id), [[1, 0, "planned stop", 143, 0]]);
    }),
  );
});
