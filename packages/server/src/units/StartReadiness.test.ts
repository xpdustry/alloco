import type { Ids } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { UnitSpec } from "#catalog/UnitRows.ts";
import { holdUnit, type OperationUnitHold } from "#ops/Holds.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import { QUEUED_CAUSE } from "./reconciler/Causes.ts";
import { expectValue } from "./TestLifecycle.ts";
import * as TestLifecycle from "./TestLifecycle.ts";
import {
  automatic,
  restartsAfter,
  check,
  expectRuntime,
  containerOf,
  desire,
  doors,
  historyOf,
  holdByOperation,
  killedInto,
  onMachine,
  onNode,
  recorded,
  runtimeOf,
  server,
  SPEC,
  startNow,
  startsOf,
  statesOf,
  unitIs,
  WAIT_MS,
  wantRunning,
  zone,
} from "./TestLifecycleHarness.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

const PORT = 5432;
const LISTENS: UnitSpec = { ...SPEC, readiness: { type: "tcp", port: PORT } };
const PROBE_EVERY_MS = 2000;
const LATE_PROBE_EVERY_MS = 30_000;

/** What `whilePaused` pauses of the unit that `hold` is on. */
const frozenBy = Effect.fn("frozenBy")(function* (hold: OperationUnitHold) {
  const engine = yield* Engine;
  const container = yield* TestLifecycle.containerOf(hold.unitId);
  return { hold, freezer: yield* engine.freezerOf(container) };
});

const readinessOf = (unitId: Ids.UnitId) =>
  TestAccess.select`
    SELECT ready_at IS NOT NULL, json_extract(ready_probe_json, '$.ok'),
      json_extract(ready_probe_json, '$.detail')
    FROM run WHERE unit_id = ${unitId} ORDER BY generation DESC LIMIT 1
  `;

const alertsOn = (unitId: Ids.UnitId) =>
  TestAccess.select`
    SELECT kind, severity, occurrences, resolved_at IS NOT NULL, summary FROM alert
    WHERE scope = ${`unit:${unitId}`} ORDER BY raised_at, resolved_at IS NULL, resolved_at
  `;

const { limitStarts } = TestLifecycle;

layer(TestStore.platform, { buildPerTest: true })("readiness, the start queue and alerts", (it) => {
  it.effect("asks a ready server's port again, and leaves it ready", () => {
    const { open, probe } = doors();
    return onNode(
      function* (scene) {
        const { healthOf } = yield* UnitReconciler;
        const db = yield* server(scene, "db");
        yield* desire(db.id, LISTENS);
        yield* startNow(db.id);
        assert.strictEqual((yield* healthOf(db.id))._tag, "unknown", "it is not ready yet");
        open.add(db.bridgeIp);
        yield* TestClock.adjust(PROBE_EVERY_MS);
        yield* unitIs(db.id, (unit) => unit.readyAt !== null);
        assert.strictEqual((yield* healthOf(db.id))._tag, "healthy");
        open.delete(db.bridgeIp);
        const detail = `Port ${PORT} refused the connection.`;
        const failing = yield* healthOf(db.id);
        assert.deepInclude(failing, { _tag: "failing", detail });
        assert.isNotNull((yield* runtimeOf(db.id)).readyAt);
      },
      { readiness: probe },
    );
  });

  it.effect(
    "holds a dependent until its dependency answers its check, and leaves it alone when the dependency restarts",
    () => {
      const { open, asked, probe } = doors();
      return onNode(
        function* (scene) {
          const reconciler = yield* UnitReconciler;
          const db = yield* server(scene, "db");
          yield* desire(db.id, LISTENS);
          const web = yield* server(scene, "web", { startsAfter: [db.id] });

          yield* startNow(db.id);
          yield* reconciler.start(scene.admin, web.id);
          yield* unitIs(web.id, (unit) => unit.state === "waiting");
          yield* TestClock.adjust(PROBE_EVERY_MS);
          yield* recorded;
          // Running is not ready: the check is made from the node, at the unit's own address.
          assert.deepStrictEqual(new Set(asked), new Set([db.bridgeIp]));
          yield* expectRuntime(db.id, { state: "running", readyAt: null });
          yield* expectValue(readinessOf(db.id), [[0, 0, `Port ${PORT} refused the connection.`]]);
          yield* expectRuntime(web.id, { state: "waiting" });

          open.add(db.bridgeIp);
          yield* TestClock.adjust(PROBE_EVERY_MS);
          yield* unitIs(db.id, (unit) => unit.readyAt !== null);
          yield* unitIs(web.id, (unit) => unit.state === "running");
          yield* expectValue(readinessOf(db.id), [[1, 1, `Port ${PORT} accepts connections.`]]);
          const first = (yield* runtimeOf(web.id)).run?.runId;

          // Readiness belongs to the run: a restart starts over, and its dependents stay up.
          open.delete(db.bridgeIp);
          yield* reconciler.restart(scene.admin, db.id);
          yield* recorded;
          yield* expectRuntime(db.id, { state: "running", readyAt: null });
          yield* check(readinessOf(db.id), (actual) =>
            assert.strictEqual(actual[0]?.[0], 0, "the new run has not answered yet"),
          );
          yield* check(runtimeOf(web.id), (actual) => assert.strictEqual(actual.run?.runId, first));
          yield* expectValue(alertsOn(web.id), []);
        },
        { readiness: probe },
      );
    },
  );

  it.effect(
    "starts anyway once its dependency had five minutes of its own, raising an alert its stop or the dependency ends",
    () => {
      const { open, probe } = doors();
      return onNode(
        function* (scene) {
          const reconciler = yield* UnitReconciler;
          const bus = yield* EventBus.EventBus;
          const live = yield* bus.subscribe({});
          const db = yield* server(scene, "db");
          yield* desire(db.id, LISTENS);
          const web = yield* server(scene, "web", { startsAfter: [db.id] });
          const alertEvents = Effect.map(Queue.clear(live), (signals) =>
            Arr.flatMap(signals, (signal) =>
              signal._tag === "event" && signal.event.type === "alert.changed"
                ? [[signal.event.data.kind, signal.event.data.state, signal.event.scope]]
                : [],
            ).toSorted((left, right) => Arr.join(left, " ").localeCompare(Arr.join(right, " "))),
          );

          yield* startNow(db.id);
          yield* reconciler.start(scene.admin, web.id);
          yield* unitIs(web.id, (unit) => unit.state === "waiting");
          yield* TestClock.adjust(WAIT_MS - PROBE_EVERY_MS);
          yield* recorded;
          yield* expectRuntime(web.id, { state: "waiting" });
          yield* TestClock.adjust(PROBE_EVERY_MS);
          yield* unitIs(web.id, (unit) => unit.run !== null);
          yield* check(historyOf(web.id), (actual) =>
            assert.include(actual, "unit.start.waitTimedOut"),
          );
          yield* expectValue(alertsOn(web.id), [
            [
              "dependency_ready_timeout",
              "warning",
              1,
              0,
              "web started without a server it starts after: it was not ready in time.",
            ],
          ]);
          yield* expectValue(alertEvents, [
            ["dependency_ready_timeout", "open", `unit:${web.id}`],
            ["ready_timeout", "open", `unit:${db.id}`],
          ]);
          yield* expectValue(alertsOn(db.id), [
            ["ready_timeout", "warning", 1, 0, "db is running, but did not become ready in time."],
          ]);
          // The late dependency is still up, still asked, and is told so in its History.
          yield* expectRuntime(db.id, { state: "running", readyAt: null });
          yield* check(historyOf(db.id), (actual) => assert.include(actual, "unit.ready.timedOut"));

          // Stopping the dependent ends it; the same condition again is a new alert.
          yield* reconciler.stop(scene.admin, web.id);
          yield* reconciler.start(scene.admin, web.id);
          yield* unitIs(web.id, (unit) => unit.run !== null);
          yield* check(alertsOn(web.id), (actual) =>
            assert.deepStrictEqual(
              Arr.map(actual, ([kind, , occurrences, resolved]) => [kind, occurrences, resolved]),
              [
                ["dependency_ready_timeout", 1, 1],
                ["dependency_ready_timeout", 1, 0],
              ],
            ),
          );

          // The late dependency becoming ready ends it, the dependent left as it runs.
          const running = (yield* runtimeOf(web.id)).run?.runId;
          open.add(db.bridgeIp);
          yield* TestClock.adjust(LATE_PROBE_EVERY_MS);
          yield* unitIs(db.id, (unit) => unit.readyAt !== null);
          yield* recorded;
          yield* check(runtimeOf(web.id), (actual) =>
            assert.strictEqual(actual.run?.runId, running),
          );
          yield* check(alertsOn(web.id), (actual) =>
            assert.deepStrictEqual(
              Arr.map(actual, ([kind, , occurrences, resolved]) => [kind, occurrences, resolved]),
              [
                ["dependency_ready_timeout", 1, 1],
                ["dependency_ready_timeout", 1, 1],
              ],
            ),
          );
          yield* check(alertEvents, (actual) =>
            assert.deepStrictEqual(
              Arr.map(actual, ([kind, state]) => [kind, state]),
              [
                ["dependency_ready_timeout", "open"],
                ["dependency_ready_timeout", "resolved"],
                ["dependency_ready_timeout", "resolved"],
                ["ready_timeout", "resolved"],
              ],
            ),
          );
          yield* check(alertsOn(db.id), (actual) => assert.strictEqual(actual[0]?.[3], 1));
        },
        { readiness: probe },
      );
    },
  );

  it.effect(
    "keeps to the node's limit until a start is ready, but starts at once what is asked",
    () => {
      const { open, probe } = doors();
      return onNode(
        function* (scene) {
          const reconciler = yield* UnitReconciler;
          yield* limitStarts(1);
          const first = yield* server(scene, "first");
          yield* desire(first.id, LISTENS);
          yield* wantRunning([first.id]);
          yield* automatic;
          const asked = yield* server(scene, "asked");
          const last = yield* server(scene, "last");
          yield* wantRunning([asked.id, last.id]);
          yield* automatic;
          const queued = `waiting: ${QUEUED_CAUSE}`;
          yield* expectValue(statesOf([first.id, asked.id, last.id]), ["running", queued, queued]);

          yield* reconciler.start(scene.admin, asked.id);
          yield* unitIs(asked.id, (unit) => unit.run !== null);
          yield* expectValue(statesOf([last.id]), [queued], "a person's start gives no turn away");

          open.add(first.bridgeIp);
          yield* TestClock.adjust(PROBE_EVERY_MS);
          yield* unitIs(last.id, (unit) => unit.run !== null);
        },
        { readiness: probe },
      );
    },
  );

  it.effect("hands out the turns a raised limit adds, to starts already queued", () => {
    const { probe } = doors();
    return onNode(
      function* (scene) {
        const reconciler = yield* UnitReconciler;
        yield* limitStarts(1);
        const first = yield* server(scene, "first");
        const second = yield* server(scene, "second");
        const third = yield* server(scene, "third");
        const all = [first.id, second.id, third.id];
        yield* Effect.forEach(all, (unitId) => desire(unitId, LISTENS), {
          concurrency: 1,
          discard: true,
        });
        yield* wantRunning(all);
        yield* automatic;
        yield* expectValue(startsOf, 1);

        yield* limitStarts(2);
        yield* reconciler.dispatch;
        yield* recorded;
        yield* expectValue(startsOf, 2);
        // A lowered limit takes no turn back: the two under way keep theirs.
        yield* limitStarts(1);
        yield* reconciler.dispatch;
        yield* recorded;
        yield* expectValue(startsOf, 2);
      },
      { readiness: probe },
    );
  });

  it.effect("calls a run ready when its image's HEALTHCHECK reports healthy", () =>
    onNode(function* (scene) {
      const control = yield* FakeEngineControl;
      const paper = yield* server(scene, "paper");
      yield* desire(paper.id, { ...SPEC, readiness: { type: "docker" } });
      yield* startNow(paper.id);
      const container = yield* containerOf(paper.id);
      yield* control.setHealth(container, "starting");
      yield* recorded;
      yield* check(runtimeOf(paper.id), (actual) => assert.strictEqual(actual.readyAt, null));
      yield* expectValue(readinessOf(paper.id), [
        [0, 0, "The image's HEALTHCHECK reports starting."],
      ]);

      yield* control.setHealth(container, "healthy");
      yield* unitIs(paper.id, (unit) => unit.readyAt !== null);
      yield* expectValue(readinessOf(paper.id), [
        [1, 1, "The image's HEALTHCHECK reports healthy."],
      ]);
    }),
  );

  it.effect("calls a run ready once its console prints the line its recipe names", () =>
    onNode(function* (scene) {
      const control = yield* FakeEngineControl;
      const encoder = new TextEncoder();
      const paper = yield* server(scene, "paper");
      yield* desire(paper.id, { ...SPEC, readiness: { type: "console", doneLine: "Done (" } });
      yield* startNow(paper.id);
      const container = yield* containerOf(paper.id);
      const prints = (text: string) =>
        control.writeOutput(container, { stream: "stdout", chunk: encoder.encode(`${text}\n`) });

      yield* prints('Preparing level "world"');
      yield* TestClock.adjust(PROBE_EVERY_MS);
      yield* recorded;
      yield* check(runtimeOf(paper.id), (actual) => assert.strictEqual(actual.readyAt, null));

      yield* prints('[12:00:01 INFO]: Done (3.2s)! For help, type "help"');
      yield* TestClock.adjust(PROBE_EVERY_MS);
      yield* unitIs(paper.id, (unit) => unit.readyAt !== null);
      yield* expectValue(readinessOf(paper.id), [[1, 1, 'The console printed "Done (".']]);
    }),
  );

  it.effect("resumes a server in time while an engine that hangs keeps its calls from ending", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const paper = yield* server(scene, "paper");
      yield* desire(paper.id, SPEC);
      yield* startNow(paper.id);
      const hold = yield* holdUnit(yield* ReadDb, yield* holdByOperation(paper.id))(paper.id);
      const freezer = yield* frozenBy(hold);
      const hung = yield* Deferred.make<void>();
      const pausing = supervisor.whilePaused(
        [freezer],
        "20 seconds",
        Effect.uninterruptible(Deferred.await(hung)),
      );
      const state = Effect.gen(function* () {
        yield* Effect.replicateEffect(Effect.yieldNow, 100);
        const engine = yield* Engine;
        const { state: seen } = yield* engine.inspectContainer(freezer.freezer.id);
        return seen.status;
      });
      const late = yield* Effect.forkChild(pausing);
      yield* check(state, (status) => assert.strictEqual(status, "paused"));
      yield* TestClock.adjust("20 seconds");
      yield* check(state, (status) => assert.strictEqual(status, "running"));

      const cut = yield* Effect.forkChild(pausing);
      yield* check(state, (status) => assert.strictEqual(status, "paused"));
      const cutting = yield* Effect.forkChild(Fiber.interrupt(cut));
      yield* check(state, (status) => assert.strictEqual(status, "running", "as alloco stops"));
      yield* Deferred.succeed(hung, undefined);
      yield* Fiber.join(cutting);
      assert.isTrue(Option.isNone(yield* Fiber.join(late)));
    }),
  );

  it.effect.each([{ alloco: "goes on" }, { alloco: "restarts meanwhile" }] as const)(
    "runs no readiness wait, start turn or dependent's wait while it holds a server paused, and $alloco",
    ({ alloco }) =>
      Effect.gen(function* () {
        const { probe } = doors();
        const { directory, hooks, logged, outside, boot, arrive } = yield* onMachine({
          readiness: probe,
        });
        const copy = yield* TestStore.dataDir;
        const left = 5000;
        /** `db` had five seconds left as it was paused, whatever time went by since. */
        const goesOn = Effect.fn(function* (db: Ids.UnitId, others: ReadonlyArray<Ids.UnitId>) {
          yield* TestClock.adjust(left - 1000);
          yield* recorded;
          yield* check(historyOf(db), (verbs) => assert.notInclude(verbs, "unit.ready.timedOut"));
          yield* check(statesOf(others), (states) =>
            assert.isTrue(Arr.every(states, Str.startsWith("waiting")), Arr.join(states, ", ")),
          );
          yield* TestClock.adjust(2 * PROBE_EVERY_MS);
          yield* recorded;
          yield* check(historyOf(db), (verbs) => assert.include(verbs, "unit.ready.timedOut"));
          yield* expectValue(statesOf(others), Arr.replicate("running", others.length));
        });
        const made = yield* Effect.gen(function* () {
          const scene = yield* arrive;
          const reconciler = yield* UnitReconciler;
          yield* limitStarts(1);
          const { id: db } = yield* server(scene, "db");
          yield* desire(db, LISTENS);
          yield* wantRunning([db]);
          yield* automatic;
          const { id: web } = yield* server(scene, "web", { startsAfter: [db] });
          yield* reconciler.start(scene.admin, web);
          const { id: next } = yield* server(scene, "next");
          yield* wantRunning([next]);
          yield* automatic;
          yield* TestClock.adjust(WAIT_MS - left);
          yield* recorded;
          const operation = yield* holdByOperation(db);
          const readDb = yield* ReadDb;
          const hold = yield* holdUnit(readDb, operation)(db);
          const paused = yield* frozenBy(hold);
          const pausing = yield* reconciler
            .whilePaused([paused], "20 seconds", Effect.never)
            .pipe(Effect.forkChild);
          yield* TestClock.adjust("19 seconds");
          yield* recorded;
          yield* check(statesOf([web, next]), (states) =>
            assert.isTrue(Arr.every(states, Str.startsWith("waiting")), Arr.join(states, ", ")),
          );
          if (alloco === "restarts meanwhile") yield* killedInto(directory, copy);
          yield* TestClock.adjust("1 second");
          yield* Fiber.join(pausing);
          yield* recorded;
          if (alloco === "goes on") yield* goesOn(db, [web, next]);
          return { db, web };
        }).pipe(boot);
        if (alloco === "goes on") return;
        // alloco was gone for ten minutes, and thaws the server as it starts.
        yield* TestClock.adjust("10 minutes");
        yield* Effect.gen(function* () {
          const reconciler = yield* UnitReconciler;
          yield* TestLifecycle.recovered;
          yield* reconciler.boot;
          yield* recorded;
          // Which servers had a start turn is not kept, so only the dependent still waits.
          yield* goesOn(made.db, [made.web]);
        }).pipe(TestStore.boot(zone(copy, hooks, logged, { readiness: probe, outside })));
      }),
  );

  it.effect(
    "calls a run ready once, for the rest of that run: a check that fails later changes nothing",
    () => {
      const { open, asked, probe } = doors();
      return onNode(
        function* (scene) {
          const reconciler = yield* UnitReconciler;
          const control = yield* FakeEngineControl;
          const db = yield* server(scene, "db");
          yield* desire(db.id, LISTENS);
          const cache = yield* server(scene, "cache");
          yield* desire(cache.id, { ...SPEC, readiness: { type: "docker" } });
          open.add(db.bridgeIp);
          yield* startNow(db.id);
          yield* startNow(cache.id);
          const container = yield* containerOf(cache.id);
          yield* control.setHealth(container, "healthy");
          yield* TestClock.adjust(PROBE_EVERY_MS);
          yield* unitIs(db.id, (unit) => unit.readyAt !== null);
          yield* unitIs(cache.id, (unit) => unit.readyAt !== null);
          const readyAt = Effect.map(
            Effect.all([runtimeOf(db.id), runtimeOf(cache.id)], { concurrency: 1 }),
            Arr.map((unit) => unit.readyAt),
          );
          const before = yield* readyAt;
          const probed = asked.length;

          // The port closes and the image's HEALTHCHECK turns unhealthy, for good.
          open.delete(db.bridgeIp);
          yield* control.setHealth(container, "unhealthy");
          yield* TestClock.adjust("10 minutes");
          yield* recorded;
          yield* expectValue(readyAt, before);
          assert.strictEqual(asked.length, probed, "a ready run is not checked again");
          yield* expectValue(readinessOf(cache.id), [
            [1, 1, "The image's HEALTHCHECK reports healthy."],
          ]);

          // So a server started after them now does not wait for either.
          const web = yield* server(scene, "web", { startsAfter: [db.id, cache.id] });
          yield* reconciler.start(scene.admin, web.id);
          yield* unitIs(web.id, (unit) => unit.run !== null);
          yield* check(historyOf(web.id), (actual) =>
            assert.notInclude(actual, "unit.start.waitTimedOut"),
          );

          // Only a new run is judged again.
          yield* reconciler.restart(scene.admin, db.id);
          yield* recorded;
          yield* check(runtimeOf(db.id), (actual) => assert.isNull(actual.readyAt));
        },
        { readiness: probe },
      );
    },
  );

  it.effect(
    "raises a critical alert when a crash loop halts a server, ended once a later run lasts ten minutes",
    () =>
      onNode(function* (scene) {
        const reconciler = yield* UnitReconciler;
        const control = yield* FakeEngineControl;
        const paper = yield* server(scene, "paper");
        yield* startNow(paper.id);
        const container = yield* containerOf(paper.id);
        const crash = Effect.andThen(
          control.exit(container, { exitCode: 1 }),
          unitIs(paper.id, (unit) => unit.run === null),
        );
        for (const delay of [1000, 2000]) {
          yield* crash;
          yield* restartsAfter(paper.id, delay);
        }
        yield* crash;
        yield* recorded;
        yield* expectRuntime(paper.id, { state: "halted" });
        yield* expectValue(alertsOn(paper.id), [
          [
            "crash_loop_halted",
            "critical",
            1,
            0,
            "paper keeps crashing, so Alloco stopped restarting it.",
          ],
        ]);

        yield* reconciler.start(scene.admin, paper.id);
        yield* unitIs(paper.id, (unit) => unit.run !== null);
        yield* TestClock.adjust(9 * 60_000);
        yield* recorded;
        yield* check(alertsOn(paper.id), (actual) =>
          assert.strictEqual(actual[0]?.[3], 0, "a run that might still crash ends nothing"),
        );
        yield* TestClock.adjust(60_000);
        yield* recorded;
        yield* check(alertsOn(paper.id), (actual) =>
          assert.deepStrictEqual(
            Arr.map(actual, ([kind, , occurrences, resolved]) => [kind, occurrences, resolved]),
            [["crash_loop_halted", 1, 1]],
          ),
        );
      }),
  );
});
