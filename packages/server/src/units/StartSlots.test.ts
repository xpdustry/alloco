import type { Ids } from "@alloco/contract";
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import type * as ContainerSpec from "./ContainerSpec.ts";
import { EngineWatcher } from "./EngineWatcher.ts";
import { QUEUED_CAUSE, WAITING_CAUSE } from "./reconciler/Causes.ts";
import * as StartQueue from "./reconciler/StartQueue.ts";
import * as Supervision from "./reconciler/Supervision.ts";
import { expectValue } from "./TestLifecycle.ts";
import * as TestLifecycle from "./TestLifecycle.ts";
import {
  automatic,
  awaitActivity,
  check,
  containerOf,
  desire,
  doors,
  historyOf,
  killedInto,
  onMachine,
  onNode,
  recorded,
  runtimeOf,
  server,
  SPEC,
  startNow,
  statesOf,
  unitIs,
  WAIT_MS,
  wantRunning,
  write,
  zone,
} from "./TestLifecycleHarness.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

const PORT = 5432;
const LISTENS: ContainerSpec.UnitSpec = { ...SPEC, readiness: { type: "tcp", port: PORT } };
const PROBE_EVERY_MS = 2000;

const { limitStarts, readyWithin } = TestLifecycle;

layer(TestStore.platform, { buildPerTest: true })("start slots and readiness deadlines", (it) => {
  it.effect(
    "discards grants from before a reconnect and retires a slot before reassigning it",
    () =>
      onNode(function* (scene) {
        yield* limitStarts(1);
        const first = yield* server(scene, "first");
        const next = yield* server(scene, "next");
        const memories = new Map<Ids.UnitId, Supervision.Memory>([
          [first.id, { ...Supervision.EMPTY, slot: { _tag: "held", readyBy: 10 } }],
          [
            next.id,
            { ...Supervision.EMPTY, slot: { _tag: "queued", readyBy: null, withinMs: 20 } },
          ],
        ]);
        const reading = yield* Deferred.make<void>();
        const clock = yield* Deferred.make<number>();
        const queue = yield* StartQueue.make({
          memories,
          wake: (id) =>
            Effect.sync(() => {
              if (id !== next.id) return;
              const expired = memories.get(first.id);
              assert.isDefined(expired);
              memories.set(first.id, Supervision.extended(expired, 5, 10));
            }),
          mono: Effect.andThen(Deferred.succeed(reading, undefined), Deferred.await(clock)),
        });
        const stale = yield* Effect.forkChild(queue.grant);
        yield* Deferred.await(reading);
        yield* queue.gather([next.id]);
        yield* Deferred.succeed(clock, 10);
        yield* Fiber.join(stale);
        assert.strictEqual(memories.get(next.id)?.slot._tag, "queued");
        yield* queue.passed(next.id);
        assert.strictEqual(memories.get(next.id)?.slot._tag, "held");
        assert.deepStrictEqual(memories.get(first.id)?.slot, {
          _tag: "none",
          readyBy: 15,
        });
      }),
  );

  it.effect(
    "gives a start's turn to the next once its readiness wait ran out, even when the engine stops answering for it",
    () => {
      const { probe } = doors();
      return onNode(
        function* (scene) {
          yield* limitStarts(1);
          const first = yield* server(scene, "first");
          yield* desire(first.id, LISTENS);
          const second = yield* server(scene, "second");
          yield* wantRunning([first.id, second.id]);
          yield* automatic;
          yield* expectValue(statesOf([first.id, second.id]), [
            "running",
            `waiting: ${QUEUED_CAUSE}`,
          ]);

          // Every later look at the unready start's container fails.
          yield* Ref.set(
            scene.hooks.inspect,
            Option.some({
              id: yield* containerOf(first.id),
              result: Effect.fail(
                EngineOffline.make({ operation: "inspect container", cause: "no answer" }),
              ),
            }),
          );
          yield* TestClock.adjust(WAIT_MS - PROBE_EVERY_MS);
          yield* recorded;
          yield* expectValue(statesOf([second.id]), [`waiting: ${QUEUED_CAUSE}`]);
          yield* TestClock.adjust(2 * PROBE_EVERY_MS);
          yield* recorded;
          yield* expectValue(
            statesOf([second.id]),
            ["running"],
            "the turn was given back by its deadline",
          );
        },
        { probe },
      );
    },
  );

  it.effect("gives the turn back at its deadline while the launch it was for still hangs", () => {
    const { probe } = doors();
    return onNode(
      function* (scene) {
        const reconciler = yield* UnitReconciler;
        yield* limitStarts(1);
        const first = yield* server(scene, "first");
        yield* desire(first.id, {
          ...SPEC,
          readiness: { type: "tcp", port: PORT, timeoutSeconds: 5 },
        });
        const second = yield* server(scene, "second");
        // The engine's start never returns: alloco gives it a minute, the turn was for five seconds.
        const held = yield* Deferred.make<void>();
        yield* Ref.set(scene.hooks.start, Option.some(held));
        yield* wantRunning([first.id]);
        yield* reconciler.wake(first.id);
        yield* unitIs(first.id, (unit) => unit.starting);
        yield* wantRunning([second.id]);
        yield* reconciler.wake(second.id);
        yield* unitIs(second.id, (unit) => unit.cause === QUEUED_CAUSE);
        yield* TestClock.adjust(5000);
        yield* unitIs(second.id, (unit) => unit.run !== null);
        yield* check(runtimeOf(first.id), (actual) => assert.isNull(actual.run));
      },
      { probe },
    );
  });

  it.effect("queues the crash restart of a server somebody started while it already ran", () => {
    const { probe } = doors();
    return onNode(
      function* (scene) {
        const reconciler = yield* UnitReconciler;
        const activity = yield* reconciler.activity;
        const control = yield* FakeEngineControl;
        yield* limitStarts(1);
        const holder = yield* server(scene, "holder");
        yield* desire(holder.id, LISTENS);
        yield* wantRunning([holder.id]);
        yield* automatic;
        const paper = yield* server(scene, "paper");
        yield* startNow(paper.id);
        // Asked again while it runs: nothing to start, so nothing to remember.
        yield* reconciler.start(scene.admin, paper.id);
        yield* recorded;

        const container = yield* containerOf(paper.id);
        yield* control.exit(container, { exitCode: 1 });
        yield* awaitActivity(activity, (entry) => entry._tag === "restartScheduled");
        yield* TestClock.adjust(1000);
        yield* recorded;
        yield* expectValue(statesOf([holder.id, paper.id]), [
          "running",
          `waiting: ${QUEUED_CAUSE}`,
        ]);
      },
      { probe },
    );
  });

  it.effect(
    "frees the turn of an automatic start that somebody's start takes over, mid-launch or running unready",
    () => {
      const { probe } = doors();
      return onNode(
        function* (scene) {
          const reconciler = yield* UnitReconciler;
          yield* limitStarts(1);
          const first = yield* server(scene, "first");
          yield* desire(first.id, LISTENS);
          const second = yield* server(scene, "second");
          yield* desire(second.id, LISTENS);
          const third = yield* server(scene, "third");
          yield* desire(third.id, LISTENS);

          // The node's start of `first` has its turn and hangs in an engine start.
          const held = yield* Deferred.make<void>();
          yield* Ref.set(scene.hooks.start, Option.some(held));
          yield* wantRunning([first.id]);
          yield* reconciler.wake(first.id);
          yield* unitIs(first.id, (unit) => unit.starting);
          yield* wantRunning([second.id, third.id]);
          yield* Ref.set(scene.hooks.start, Option.none());
          yield* reconciler.start(scene.admin, first.id);
          yield* unitIs(first.id, (unit) => unit.run !== null);
          yield* recorded;
          // Whichever of the two passed first has the turn `first` gave back; the other waits.
          yield* expectValue(statesOf([first.id]), ["running"]);
          const waits = `waiting: ${QUEUED_CAUSE}`;
          yield* check(statesOf([second.id, third.id]), (actual) =>
            assert.sameMembers([...actual], ["running", waits]),
          );
          const [turn, next] = yield* Effect.map(
            statesOf([second.id, third.id]),
            (states): readonly [Ids.UnitId, Ids.UnitId] =>
              states[0] === "running" ? [second.id, third.id] : [third.id, second.id],
          );

          // It runs unready on that turn: asking for it frees that too.
          yield* reconciler.start(scene.admin, turn);
          yield* recorded;
          yield* expectValue(statesOf([next]), ["running"]);
          yield* check(runtimeOf(turn), (actual) => assert.isNull(actual.readyAt));
        },
        { probe },
      );
    },
  );

  it.effect(
    "keeps an unready dependency's deadline where its start set it, through an alloco restart",
    () =>
      Effect.gen(function* () {
        const { probe } = doors();
        const { directory, hooks, logged, outside, boot, arrive } = yield* onMachine({ probe });
        const copy = yield* TestStore.dataDir;
        const before = 270_000;
        const { db, web } = yield* Effect.gen(function* () {
          const scene = yield* arrive;
          const reconciler = yield* UnitReconciler;
          const db = yield* server(scene, "db");
          yield* desire(db.id, LISTENS);
          const web = yield* server(scene, "web", { startsAfter: [db.id] });
          yield* startNow(db.id);
          yield* reconciler.start(scene.admin, web.id);
          yield* unitIs(web.id, (unit) => unit.state === "waiting");
          yield* TestClock.adjust(before);
          yield* recorded;
          yield* killedInto(directory, copy);
          return { db: db.id, web: web.id };
        }).pipe(boot);

        // The engine and the unready run stayed up: only alloco restarted.
        yield* Effect.gen(function* () {
          const reconciler = yield* UnitReconciler;
          yield* TestLifecycle.recovered;
          yield* reconciler.boot;
          yield* recorded;
          yield* expectValue(statesOf([db, web]), ["running", `waiting: ${WAITING_CAUSE}`]);
          yield* TestClock.adjust(WAIT_MS - before + PROBE_EVERY_MS);
          yield* recorded;
          yield* expectValue(statesOf([web]), ["running"], "the 30 s left, not five minutes more");
          yield* check(historyOf(web), (actual) =>
            assert.include(actual, "unit.start.waitTimedOut"),
          );
        }).pipe(TestStore.boot(zone(copy, hooks, logged, { probe }, outside)));
      }),
  );

  it.effect("does not move a deadline when the node's wait is changed under it", () => {
    const { probe } = doors();
    return onNode(
      function* (scene) {
        const reconciler = yield* UnitReconciler;
        const db = yield* server(scene, "db");
        yield* desire(db.id, LISTENS);
        const web = yield* server(scene, "web", { startsAfter: [db.id] });
        yield* startNow(db.id);
        yield* reconciler.start(scene.admin, web.id);
        yield* unitIs(web.id, (unit) => unit.state === "waiting");
        yield* TestClock.adjust(100_000);
        yield* readyWithin(3600);
        yield* reconciler.dispatch;
        yield* recorded;

        yield* TestClock.adjust(WAIT_MS - 100_000 + PROBE_EVERY_MS);
        yield* recorded;
        yield* expectValue(statesOf([web.id]), ["running"]);
        yield* check(historyOf(db.id), (actual) => assert.include(actual, "unit.ready.timedOut"));
      },
      { probe },
    );
  });

  it.effect(
    "wakes the servers that start after a queued one when it is stopped: their own wait starts then",
    () => {
      const { open, probe } = doors();
      return onNode(
        function* (scene) {
          const reconciler = yield* UnitReconciler;
          yield* limitStarts(1);
          const holder = yield* server(scene, "holder");
          yield* desire(holder.id, {
            ...SPEC,
            readiness: { type: "tcp", port: PORT, timeoutSeconds: 3600 },
          });
          yield* wantRunning([holder.id]);
          yield* automatic;
          const db = yield* server(scene, "db");
          const web = yield* server(scene, "web", { startsAfter: [db.id] });
          yield* wantRunning([db.id, web.id]);
          yield* automatic;
          yield* expectValue(statesOf([db.id, web.id]), [
            `waiting: ${QUEUED_CAUSE}`,
            `waiting: ${WAITING_CAUSE}`,
          ]);

          yield* reconciler.stop(scene.admin, db.id);
          // The turn is free for whoever is next, and nothing but the stop wakes `web`.
          open.add(holder.bridgeIp);
          yield* TestClock.adjust(PROBE_EVERY_MS);
          yield* unitIs(holder.id, (unit) => unit.readyAt !== null);
          // Five minutes from the stop, not from whenever `web` would next have looked.
          yield* TestClock.adjust(WAIT_MS - PROBE_EVERY_MS + 1000);
          yield* unitIs(web.id, (unit) => unit.run !== null);
          yield* check(historyOf(web.id), (actual) =>
            assert.include(actual, "unit.start.waitTimedOut"),
          );
        },
        { probe },
      );
    },
  );

  it.effect("looks again, at the next sweep, at a start whose order was edited away", () => {
    const { probe } = doors();
    return onNode(
      function* (scene) {
        yield* limitStarts(1);
        const holder = yield* server(scene, "holder");
        yield* desire(holder.id, LISTENS);
        yield* wantRunning([holder.id]);
        yield* automatic;
        const db = yield* server(scene, "db");
        const web = yield* server(scene, "web", { startsAfter: [db.id] });
        yield* wantRunning([db.id, web.id]);
        yield* automatic;
        yield* expectValue(statesOf([web.id]), [`waiting: ${WAITING_CAUSE}`]);

        // Saved without an operation, as an edit of only the start order is: nothing wakes `web`.
        yield* write(
          WriteSql.use((sql) => sql`DELETE FROM unit_dependency WHERE unit_id = ${web.id}`),
        );
        yield* (yield* EngineWatcher).reconcile;
        yield* unitIs(web.id, (unit) => unit.cause === QUEUED_CAUSE);
      },
      { probe },
    );
  });

  it.effect("starts a server at once after a sweep, while another server's pass hangs", () =>
    onNode(function* (scene) {
      const reconciler = yield* UnitReconciler;
      const stuck = yield* server(scene, "stuck");
      yield* startNow(stuck.id);
      yield* recorded;
      // Every later look at its container hangs.
      yield* Ref.set(
        scene.hooks.inspect,
        Option.some({ id: yield* containerOf(stuck.id), result: Effect.never }),
      );
      yield* (yield* EngineWatcher).reconcile;
      const paper = yield* server(scene, "paper");
      yield* wantRunning([paper.id]);
      yield* reconciler.wake(paper.id);
      yield* unitIs(paper.id, (unit) => unit.run !== null);
    }),
  );

  it.effect("starts, at the next sweep, a server made since the last one that nothing woke", () =>
    onNode(function* (scene) {
      yield* automatic;
      // Made after the boot read its servers, and wanted running without a wake.
      const paper = yield* server(scene, "paper");
      yield* wantRunning([paper.id]);
      yield* (yield* EngineWatcher).reconcile;
      yield* unitIs(paper.id, (unit) => unit.run !== null);
      const runs = TestAccess.select`SELECT count(*) FROM run WHERE unit_id = ${paper.id}`;
      assert.deepStrictEqual(yield* runs, [[1]], "one pass, not two");
    }),
  );

  it.effect("stops waiting for a server it starts after once that one is deleted", () =>
    onNode(function* (scene) {
      const db = yield* server(scene, "db");
      const web = yield* server(scene, "web", { startsAfter: [db.id] });
      yield* wantRunning([web.id]);
      yield* automatic;
      yield* expectValue(statesOf([web.id]), [`waiting: ${WAITING_CAUSE}`]);
      // Deleting `db` leaves `web`'s start order naming it.
      yield* write(WriteSql.use((sql) => sql`UPDATE unit SET deleted_at = 1 WHERE id = ${db.id}`));
      yield* automatic;
      yield* expectValue(statesOf([web.id]), ["running"]);
    }),
  );

  it.effect("starts, at the next sweep, a server wanted running that nothing woke", () =>
    onNode(function* (scene) {
      const paper = yield* server(scene, "paper");
      yield* automatic;
      // Its view matches the engine: no run, no container. Only the sweep's pass can find it owed.
      yield* wantRunning([paper.id]);
      yield* (yield* EngineWatcher).reconcile;
      yield* unitIs(paper.id, (unit) => unit.run !== null);
    }),
  );
  it.effect(
    "says a boot's starts are pending until each server it owed one is through, whatever else waits",
    () =>
      Effect.gen(function* () {
        const { open, probe } = doors();
        const { directory, hooks, logged, outside, boot, arrive } = yield* onMachine({ probe });
        const copy = yield* TestStore.dataDir;
        const made = yield* Effect.gen(function* () {
          const scene = yield* arrive;
          const reconciler = yield* UnitReconciler;
          yield* expectValue(reconciler.startsPending, false, "a boot that owes no start");
          const db = yield* server(scene, "db");
          yield* desire(db.id, LISTENS);
          const web = yield* server(scene, "web");
          const off = yield* server(scene, "off");
          yield* wantRunning([db.id, web.id]);
          yield* killedInto(directory, copy);
          return { scene, db, web, off };
        }).pipe(boot);

        yield* Effect.gen(function* () {
          const reconciler = yield* UnitReconciler;
          const control = yield* FakeEngineControl;
          const { scene, db, web, off } = made;
          yield* expectValue(reconciler.startsPending, true, "nothing was read yet");
          // The engine does not answer as alloco boots: every first pass fails.
          yield* control.disconnect;
          yield* reconciler.boot;
          yield* Ref.get(logged).pipe(
            Effect.tap(() => Effect.yieldNow),
            Effect.repeat({
              until: (all) =>
                Arr.filter(all, (event) => event === "unit.reconcile.failed").length >= 2,
              times: 10_000,
            }),
          );
          yield* expectValue(reconciler.startsPending, true, "a pass that failed started nothing");

          yield* control.reconnect;
          yield* TestLifecycle.recovered;
          yield* reconciler.boot;
          yield* recorded;
          yield* expectValue(statesOf([db.id, web.id]), ["running", "running"]);
          yield* expectValue(reconciler.startsPending, true, "`db` is up, and not ready yet");

          // Somebody's start of a server the boot owed nothing, waiting on one that is off.
          const extra = yield* server(scene, "extra", { startsAfter: [off.id] });
          yield* reconciler.start(scene.admin, extra.id);
          yield* unitIs(extra.id, (unit) => unit.cause === WAITING_CAUSE);
          open.add(db.bridgeIp);
          yield* TestClock.adjust(PROBE_EVERY_MS);
          yield* unitIs(db.id, (unit) => unit.readyAt !== null);
          yield* recorded;
          yield* expectValue(reconciler.startsPending, false, "the boot's own starts are through");
          // Later starts are not the boot's.
          const container = yield* containerOf(web.id);
          yield* control.exit(container, { exitCode: 1 });
          yield* unitIs(web.id, (unit) => unit.run === null);
          yield* expectValue(reconciler.startsPending, false);
        }).pipe(TestStore.boot(zone(copy, hooks, logged, { probe }, outside)));
      }),
  );
});
