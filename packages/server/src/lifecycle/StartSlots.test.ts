import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { Projects } from "#catalog/Projects.ts";
import { EngineOffline } from "#engine/Errors.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import * as TestStore from "#store/TestStore.ts";

import type * as ContainerSpec from "./ContainerSpec.ts";
import { QUEUED_CAUSE, WAITING_CAUSE } from "./reconciler/Causes.ts";
import * as TestLifecycle from "./TestLifecycle.ts";
import {
  automatic,
  awaitActivity,
  check,
  containerOf,
  desire,
  doors,
  historyOf,
  idleHooks,
  IMAGE,
  killedInto,
  machine,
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
    "gives a start's turn to the next once its readiness wait ran out, even when Docker stops answering for it",
    () => {
      const { probe } = doors();
      return onNode(
        (scene) =>
          Effect.gen(function* () {
            yield* limitStarts(1);
            const first = yield* server(scene, "first");
            yield* desire(first.id, LISTENS);
            const second = yield* server(scene, "second");
            yield* wantRunning([first.id, second.id]);
            yield* automatic;
            yield* check(statesOf([first.id, second.id]), (actual) =>
              assert.deepStrictEqual(actual, ["running", `waiting: ${QUEUED_CAUSE}`]),
            );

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
            yield* check(statesOf([second.id]), (actual) =>
              assert.deepStrictEqual(actual, [`waiting: ${QUEUED_CAUSE}`]),
            );
            yield* TestClock.adjust(2 * PROBE_EVERY_MS);
            yield* recorded;
            yield* check(statesOf([second.id]), (actual) =>
              assert.deepStrictEqual(
                actual,
                ["running"],
                "the turn was given back by its deadline",
              ),
            );
          }),
        { probe },
      );
    },
  );

  it.effect("gives the turn back at its deadline while the launch it was for still hangs", () => {
    const { probe } = doors();
    return onNode(
      (scene) =>
        Effect.gen(function* () {
          const reconciler = yield* UnitReconciler;
          yield* limitStarts(1);
          const first = yield* server(scene, "first");
          yield* desire(first.id, {
            ...SPEC,
            readiness: { type: "tcp", port: PORT, timeoutSeconds: 5 },
          });
          const second = yield* server(scene, "second");
          // `docker start` never returns: alloco gives it a minute, the turn was for five seconds.
          const held = yield* Deferred.make<void>();
          yield* Ref.set(scene.hooks.start, Option.some(held));
          yield* wantRunning([first.id]);
          yield* reconciler.sweep;
          yield* unitIs(first.id, (unit) => unit.starting);
          yield* wantRunning([second.id]);
          yield* reconciler.wake(second.id);
          yield* unitIs(second.id, (unit) => unit.cause === QUEUED_CAUSE);
          yield* TestClock.adjust(5000);
          yield* unitIs(second.id, (unit) => unit.run !== null);
          yield* check(runtimeOf(first.id), (actual) => assert.isNull(actual.run));
        }),
      { probe },
    );
  });

  it.effect("queues the crash restart of a server somebody started while it already ran", () => {
    const { probe } = doors();
    return onNode(
      (scene) =>
        Effect.gen(function* () {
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
          yield* check(statesOf([holder.id, paper.id]), (actual) =>
            assert.deepStrictEqual(actual, ["running", `waiting: ${QUEUED_CAUSE}`]),
          );
        }),
      { probe },
    );
  });

  it.effect(
    "frees the turn of an automatic start that somebody's start takes over, mid-launch or running unready",
    () => {
      const { probe } = doors();
      return onNode(
        (scene) =>
          Effect.gen(function* () {
            const reconciler = yield* UnitReconciler;
            yield* limitStarts(1);
            const first = yield* server(scene, "first");
            yield* desire(first.id, LISTENS);
            const second = yield* server(scene, "second");
            yield* desire(second.id, LISTENS);
            const third = yield* server(scene, "third");

            // The node's start of `first` has its turn and hangs in `docker start`.
            const held = yield* Deferred.make<void>();
            yield* Ref.set(scene.hooks.start, Option.some(held));
            yield* wantRunning([first.id]);
            yield* reconciler.sweep;
            yield* unitIs(first.id, (unit) => unit.starting);
            yield* wantRunning([second.id, third.id]);
            yield* Ref.set(scene.hooks.start, Option.none());
            yield* reconciler.start(scene.admin, first.id);
            yield* unitIs(first.id, (unit) => unit.run !== null);
            yield* recorded;
            yield* check(statesOf([first.id, second.id, third.id]), (actual) =>
              assert.deepStrictEqual(actual, ["running", "running", `waiting: ${QUEUED_CAUSE}`]),
            );

            // `second` runs unready on the turn `first` gave back: asking for it frees that too.
            yield* reconciler.start(scene.admin, second.id);
            yield* recorded;
            yield* check(statesOf([third.id]), (actual) =>
              assert.deepStrictEqual(actual, ["running"]),
            );
            yield* check(runtimeOf(second.id), (actual) => assert.isNull(actual.readyAt));
          }),
        { probe },
      );
    },
  );

  it.effect(
    "keeps an unready dependency's deadline where its start set it, through an alloco restart",
    () =>
      Effect.gen(function* () {
        const { probe } = doors();
        const directory = yield* TestStore.dataDir;
        const copy = yield* TestStore.dataDir;
        const hooks = yield* idleHooks;
        const logged = yield* Ref.make<ReadonlyArray<string>>([]);
        const outside = yield* machine;
        const before = 270_000;
        const { db, web } = yield* Effect.gen(function* () {
          const { admin, org } = yield* TestAccess.bootstrapped;
          const project = yield* (yield* Projects).create(admin, org, { name: "games" });
          const scene = { directory, admin, org, project, hooks, logged: Ref.get(logged) };
          yield* (yield* FakeEngineControl).addImage(IMAGE);
          const reconciler = yield* UnitReconciler;
          yield* reconciler.boot;
          const db = yield* server(scene, "db");
          yield* desire(db.id, LISTENS);
          const web = yield* server(scene, "web", { startsAfter: [db.id] });
          yield* startNow(db.id);
          yield* reconciler.start(admin, web.id);
          yield* unitIs(web.id, (unit) => unit.state === "waiting");
          yield* TestClock.adjust(before);
          yield* recorded;
          yield* killedInto(directory, copy);
          return { db: db.id, web: web.id };
        }).pipe(TestStore.boot(zone(directory, hooks, logged, { probe }, outside)));

        // Docker and the unready run stayed up: only alloco restarted.
        yield* Effect.gen(function* () {
          const reconciler = yield* UnitReconciler;
          yield* reconciler.boot;
          yield* recorded;
          yield* check(statesOf([db, web]), (actual) =>
            assert.deepStrictEqual(actual, ["running", `waiting: ${WAITING_CAUSE}`]),
          );
          yield* TestClock.adjust(WAIT_MS - before + PROBE_EVERY_MS);
          yield* recorded;
          yield* check(statesOf([web]), (actual) =>
            assert.deepStrictEqual(actual, ["running"], "the 30 s left, not five minutes more"),
          );
          yield* check(historyOf(web), (actual) =>
            assert.include(actual, "unit.start.waitTimedOut"),
          );
        }).pipe(TestStore.boot(zone(copy, hooks, logged, { probe }, outside)));
      }),
  );

  it.effect("does not move a deadline when the node's wait is changed under it", () => {
    const { probe } = doors();
    return onNode(
      (scene) =>
        Effect.gen(function* () {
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
          yield* check(statesOf([web.id]), (actual) => assert.deepStrictEqual(actual, ["running"]));
          yield* check(historyOf(db.id), (actual) => assert.include(actual, "unit.ready.timedOut"));
        }),
      { probe },
    );
  });

  it.effect(
    "wakes the servers that start after a queued one when it is stopped: their own wait starts then",
    () => {
      const { open, probe } = doors();
      return onNode(
        (scene) =>
          Effect.gen(function* () {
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
            yield* check(statesOf([db.id, web.id]), (actual) =>
              assert.deepStrictEqual(actual, [
                `waiting: ${QUEUED_CAUSE}`,
                `waiting: ${WAITING_CAUSE}`,
              ]),
            );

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
          }),
        { probe },
      );
    },
  );

  it.effect("looks again, at the next sweep, at a start whose order was edited away", () => {
    const { probe } = doors();
    return onNode(
      (scene) =>
        Effect.gen(function* () {
          const reconciler = yield* UnitReconciler;
          yield* limitStarts(1);
          const holder = yield* server(scene, "holder");
          yield* desire(holder.id, LISTENS);
          yield* wantRunning([holder.id]);
          yield* automatic;
          const db = yield* server(scene, "db");
          const web = yield* server(scene, "web", { startsAfter: [db.id] });
          yield* wantRunning([db.id, web.id]);
          yield* automatic;
          yield* check(statesOf([web.id]), (actual) =>
            assert.deepStrictEqual(actual, [`waiting: ${WAITING_CAUSE}`]),
          );

          // Saved without an operation, as an edit of only the start order is: nothing wakes `web`.
          yield* write(
            SqlClient.SqlClient.use(
              (sql) => sql`DELETE FROM unit_dependency WHERE unit_id = ${web.id}`,
            ),
          );
          yield* reconciler.sweep;
          yield* unitIs(web.id, (unit) => unit.cause === QUEUED_CAUSE);
        }),
      { probe },
    );
  });
  it.effect(
    "says a boot's starts are pending until each server it owed one is through, whatever else waits",
    () =>
      Effect.gen(function* () {
        const { open, probe } = doors();
        const directory = yield* TestStore.dataDir;
        const copy = yield* TestStore.dataDir;
        const hooks = yield* idleHooks;
        const logged = yield* Ref.make<ReadonlyArray<string>>([]);
        const outside = yield* machine;
        const made = yield* Effect.gen(function* () {
          const { admin, org } = yield* TestAccess.bootstrapped;
          const project = yield* (yield* Projects).create(admin, org, { name: "games" });
          const scene = { directory, admin, org, project, hooks, logged: Ref.get(logged) };
          yield* (yield* FakeEngineControl).addImage(IMAGE);
          const reconciler = yield* UnitReconciler;
          yield* reconciler.boot;
          yield* check(reconciler.startsPending, (actual) =>
            assert.isFalse(actual, "a boot that owes no start"),
          );
          const db = yield* server(scene, "db");
          yield* desire(db.id, LISTENS);
          const web = yield* server(scene, "web");
          const off = yield* server(scene, "off");
          yield* wantRunning([db.id, web.id]);
          yield* killedInto(directory, copy);
          return { scene, db, web, off };
        }).pipe(TestStore.boot(zone(directory, hooks, logged, { probe }, outside)));

        yield* Effect.gen(function* () {
          const reconciler = yield* UnitReconciler;
          const control = yield* FakeEngineControl;
          const { scene, db, web, off } = made;
          yield* check(reconciler.startsPending, (actual) =>
            assert.isTrue(actual, "nothing was read yet"),
          );
          // Docker does not answer as alloco boots: every first pass fails.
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
          yield* check(reconciler.startsPending, (actual) =>
            assert.isTrue(actual, "a pass that failed started nothing"),
          );

          yield* control.reconnect;
          yield* reconciler.boot;
          yield* recorded;
          yield* check(statesOf([db.id, web.id]), (actual) =>
            assert.deepStrictEqual(actual, ["running", "running"]),
          );
          yield* check(reconciler.startsPending, (actual) =>
            assert.isTrue(actual, "`db` is up, and not ready yet"),
          );

          // Somebody's start of a server the boot owed nothing, waiting on one that is off.
          const extra = yield* server(scene, "extra", { startsAfter: [off.id] });
          yield* reconciler.start(scene.admin, extra.id);
          yield* unitIs(extra.id, (unit) => unit.cause === WAITING_CAUSE);
          open.add(db.bridgeIp);
          yield* TestClock.adjust(PROBE_EVERY_MS);
          yield* unitIs(db.id, (unit) => unit.readyAt !== null);
          yield* recorded;
          yield* check(reconciler.startsPending, (actual) =>
            assert.isFalse(actual, "the boot's own starts are through"),
          );
          // Later starts are not the boot's.
          const container = yield* containerOf(web.id);
          yield* control.exit(container, { exitCode: 1 });
          yield* unitIs(web.id, (unit) => unit.run === null);
          yield* check(reconciler.startsPending, (actual) => assert.isFalse(actual));
        }).pipe(TestStore.boot(zone(copy, hooks, logged, { probe }, outside)));
      }),
  );
});
