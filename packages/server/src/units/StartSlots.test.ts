import type { Catalog, Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { UnitSpec } from "#catalog/UnitRows.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { QUEUED_CAUSE, RECOVERING_CAUSE, WAITING_CAUSE } from "./reconciler/Causes.ts";
import * as StartSlots from "./reconciler/StartSlots.ts";
import { expectValue } from "./TestLifecycle.ts";
import * as TestLifecycle from "./TestLifecycle.ts";
import {
  automatic,
  check,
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
  statesOf,
  unitIs,
  WAIT_MS,
  wantRunning,
  write,
  zone,
} from "./TestLifecycleHarness.ts";
import { UnitReconciler, type UnitView } from "./UnitReconciler.ts";

const PORT = 5432;
const LISTENS: UnitSpec = { ...SPEC, readiness: { type: "tcp", port: PORT } };
const PROBE_EVERY_MS = 2000;

const { limitStarts } = TestLifecycle;

layer(TestStore.platform, { buildPerTest: true })("start slots and readiness deadlines", (it) => {
  it.effect(
    "gives a start's turn to the next once its readiness wait ran out, even when the engine stops answering for it",
    () => {
      const { probe } = doors();
      return onNode(
        function* (scene) {
          yield* limitStarts(1);
          const first = yield* server(scene, "first");
          yield* desire(first.id, LISTENS);
          yield* wantRunning([first.id]);
          yield* automatic;
          const second = yield* server(scene, "second");
          yield* wantRunning([second.id]);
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
        { readiness: probe },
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
      { readiness: probe },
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
        { readiness: probe },
      );
    },
  );

  /** Servers up as the node reboots, listed as they should start: two start after `core`, one of them through another. */
  const rebooted = Effect.fn("rebooted")(function* (slots: number) {
    const { open, probe } = doors();
    const machine = yield* onMachine({ readiness: probe });
    const made = yield* Effect.gen(function* () {
      const scene = yield* machine.arrive;
      yield* limitStarts(slots);
      const listening = Effect.fnUntraced(function* (name: string) {
        const unit = yield* server(scene, name);
        yield* desire(unit.id, LISTENS);
        yield* startNow(unit.id);
        return { ...unit, container: yield* containerOf(unit.id) };
      });
      const beta = yield* listening("beta");
      const alpha = yield* listening("alpha");
      const db = yield* listening("db");
      const core = yield* listening("proxy");
      yield* server(scene, "web", { startsAfter: [db.id] });
      const api = yield* server(scene, "api", { startsAfter: [core.id] });
      yield* server(scene, "bot", { startsAfter: [api.id] });
      yield* (yield* FakeEngineControl).reboot;
      return { core, db, alpha, beta };
    }).pipe(machine.boot);
    const { db, alpha, beta } = made;
    const back = Effect.gen(function* () {
      yield* TestLifecycle.recovered;
      yield* (yield* UnitReconciler).boot;
    });
    /** alloco starts before the engine is ready, then the engine is. */
    const booted = Effect.gen(function* () {
      yield* (yield* UnitReconciler).boot;
      for (const { id } of [db, alpha, beta]) {
        yield* unitIs(id, (unit) => unit.cause === RECOVERING_CAUSE);
      }
      yield* back;
    });
    /** Its port answers: it is ready, and gives its turn back. */
    const answers = Effect.fnUntraced(function* (unit: Catalog.Unit) {
      open.add(unit.bridgeIp);
      yield* TestClock.adjust(PROBE_EVERY_MS);
      yield* unitIs(unit.id, (seen) => seen.readyAt !== null);
    });
    return { ...machine, ...made, open, back, booted, answers };
  });
  const QUEUED = `waiting: ${QUEUED_CAUSE}`;
  const queued = (unit: UnitView) => unit.cause === QUEUED_CAUSE;
  /** The unit has looked for a turn and found none, and none of its passes is still to come. */
  const passedOver = Effect.fn("passedOver")(function* (unitId: Ids.UnitId) {
    yield* (yield* UnitReconciler).reconcile(unitId);
    yield* Effect.replicateEffect(Effect.yieldNow, 500);
    yield* expectValue(statesOf([unitId]), [QUEUED]);
  });
  const runs = (unit: UnitView) => unit.run !== null && unit.cause === null;

  it.effect("gives the first turns to the servers most others start after, at each reboot", () =>
    Effect.gen(function* () {
      const { core, db, alpha, beta, open, logged, back, booted, answers, boot } =
        yield* rebooted(2);
      const inOrder = expectValue(statesOf([core.id, db.id, alpha.id, beta.id]), [
        "running",
        "running",
        QUEUED,
        QUEUED,
      ]);
      yield* Effect.gen(function* () {
        yield* booted;
        yield* recorded;
        yield* inOrder;

        // The engine alone goes away and comes back, with every server up.
        for (const unit of [core, db, alpha, beta]) yield* answers(unit);
        open.clear();
        const ended = Effect.map(
          Ref.get(logged),
          (all) => Arr.filter(all, (event) => event === "unit.events.ended").length,
        );
        const before = yield* ended;
        yield* (yield* FakeEngineControl).reboot;
        yield* ended.pipe(
          Effect.tap(() => Effect.yieldNow),
          Effect.repeat({ until: (count) => count > before, times: 10_000 }),
        );
        yield* back;
        yield* recorded;
        yield* inOrder;
      }).pipe(boot);
    }),
  );

  it.effect("gives each turn that frees later to the next by rank, then by name", () =>
    Effect.gen(function* () {
      const { core, db, alpha, beta, booted, answers, boot } = yield* rebooted(1);
      yield* Effect.gen(function* () {
        yield* booted;
        yield* recorded;
        const order = [core, db, alpha, beta];
        for (const [turn, unit] of order.entries()) {
          const after = order.slice(turn + 1);
          yield* expectValue(
            statesOf([unit.id, ...Arr.map(after, ({ id }) => id)]),
            ["running", ...Arr.map(after, () => QUEUED)],
            `the turn of ${unit.name}`,
          );
          yield* answers(unit);
          yield* recorded;
        }
      }).pipe(boot);
    }),
  );

  it.effect.each(
    Arr.cartesian(["hangs", "fails", "is held"] as const, ["at boot", "later"] as const),
  )(
    "gives the turn to the next server when the pass of the one before it %s, %s",
    ([trouble, when]) =>
      Effect.gen(function* () {
        const { core, db, alpha, hooks, booted, answers, boot } = yield* rebooted(1);
        const hung = yield* Deferred.make<void>();
        const offline = EngineOffline.make({ operation: "inspect container", cause: "no answer" });
        /** The unit's next pass stays in its look at the engine until `hung` is through. */
        const troubled = Effect.fnUntraced(function* (unit: {
          readonly id: Ids.UnitId;
          readonly container: ContainerId;
        }) {
          const seen = yield* (yield* Engine).inspectContainer(unit.container);
          if (trouble === "is held") yield* holdByOperation(unit.id);
          const result = Effect.andThen(
            Effect.uninterruptible(Deferred.await(hung)),
            trouble === "is held" ? Effect.succeed(seen) : Effect.fail(offline),
          );
          yield* Ref.set(hooks.inspect, Option.some({ id: unit.container, result }));
        });
        /** `next` is passed over, and runs once the turn was kept long enough, not before. */
        const goesOn = Effect.fnUntraced(function* (next: Ids.UnitId) {
          const reconciler = yield* UnitReconciler;
          yield* passedOver(next);
          if (trouble === "hangs") {
            yield* TestClock.adjust(StartSlots.KEPT_MS - 1);
            yield* reconciler.reconcile(next);
            yield* expectValue(statesOf([next]), [QUEUED]);
            yield* TestClock.adjust(1);
          } else yield* Deferred.succeed(hung, undefined);
          yield* unitIs(next, runs);
        });
        yield* Effect.gen(function* () {
          if (when === "at boot") {
            yield* troubled(core);
            yield* booted;
            return yield* goesOn(db.id);
          }
          yield* booted;
          yield* recorded;
          yield* troubled(db);
          yield* answers(core);
          yield* goesOn(alpha.id);
        }).pipe(Effect.ensuring(Deferred.succeed(hung, undefined)), boot);
      }),
  );

  it.effect("gives a turn back at once when the store refuses the start it was for", () =>
    Effect.gen(function* () {
      const { db, alpha, booted, hooks, boot } = yield* rebooted(1);
      yield* Effect.gen(function* () {
        const reconciler = yield* UnitReconciler;
        yield* booted;
        yield* recorded;
        yield* write(
          WriteSql.use((sql) =>
            sql.unsafe(`CREATE TRIGGER refuse_db BEFORE UPDATE OF observed_state ON unit
              WHEN NEW.id = '${db.id}' BEGIN SELECT RAISE(ABORT, 'refused'); END`),
          ),
        );
        const seen = yield* (yield* Engine).inspectContainer(db.container);
        const looked = yield* Deferred.make<void>();
        const result = Effect.as(Deferred.await(looked), seen);
        yield* Ref.set(hooks.inspect, Option.some({ id: db.container, result }));
        yield* limitStarts(2);
        yield* reconciler.dispatch;
        yield* passedOver(alpha.id);
        yield* Deferred.succeed(looked, undefined);
        yield* unitIs(alpha.id, runs);
        yield* check(runtimeOf(db.id), (unit) => assert.isNull(unit.run));
      }).pipe(boot);
    }),
  );

  it.effect("gives away the turn of a start an operation takes over, while that start hangs", () =>
    Effect.gen(function* () {
      const { core, db, hooks, booted, boot } = yield* rebooted(1);
      yield* Effect.gen(function* () {
        const never = Effect.flatMap(Deferred.make<void>(), (held) =>
          Ref.set(hooks.start, Option.some(held)),
        );
        yield* never;
        yield* booted;
        yield* unitIs(db.id, queued);
        yield* Ref.get(hooks.start).pipe(
          Effect.tap(() => Effect.yieldNow),
          Effect.repeat({ until: Option.isNone, times: 10_000 }),
        );
        yield* never;
        yield* Effect.forkChild(startNow(core.id));
        yield* unitIs(db.id, runs);
        yield* check(runtimeOf(core.id), (unit) => assert.isNull(unit.run));
      }).pipe(boot);
    }),
  );

  it.effect("keeps no turn for a server deleted while it was queued", () =>
    Effect.gen(function* () {
      const { core, db, alpha, booted, answers, boot } = yield* rebooted(1);
      yield* Effect.gen(function* () {
        yield* booted;
        yield* recorded;
        yield* write(
          WriteSql.use((sql) => sql`UPDATE unit SET deleted_at = 1 WHERE id = ${db.id}`),
        );
        yield* (yield* UnitReconciler).retired(db.id);
        yield* answers(core);
        yield* unitIs(alpha.id, runs);
      }).pipe(boot);
    }),
  );

  it.effect(
    "keeps an unready dependency's deadline where its start set it, through an alloco restart",
    () =>
      Effect.gen(function* () {
        const { probe } = doors();
        const { directory, hooks, logged, outside, boot, arrive } = yield* onMachine({
          readiness: probe,
        });
        const copy = yield* TestStore.dataDir;
        const last = yield* TestStore.dataDir;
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
          yield* killedInto(copy, last);
        }).pipe(TestStore.boot(zone(copy, hooks, logged, { readiness: probe, outside })));

        // Nobody is told of the same late run again.
        yield* Effect.gen(function* () {
          yield* TestLifecycle.recovered;
          yield* (yield* UnitReconciler).boot;
          yield* TestClock.adjust(PROBE_EVERY_MS);
          yield* recorded;
          const told = Effect.map(historyOf(db), (verbs) =>
            verbs.filter((verb) => verb === "unit.ready.timedOut"),
          );
          yield* expectValue(told, ["unit.ready.timedOut"]);
        }).pipe(TestStore.boot(zone(last, hooks, logged, { readiness: probe, outside })));
      }),
  );

  it.effect(
    "says a boot's starts are pending until each server it owed one is through, whatever else waits",
    () =>
      Effect.gen(function* () {
        const { open, probe } = doors();
        const { directory, hooks, logged, outside, boot, arrive } = yield* onMachine({
          readiness: probe,
        });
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
        }).pipe(TestStore.boot(zone(copy, hooks, logged, { readiness: probe, outside })));
      }),
  );
});
