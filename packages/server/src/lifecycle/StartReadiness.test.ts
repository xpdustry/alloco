import type { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import { SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import * as EventBus from "#events/EventBus.ts";
import * as TestOps from "#ops/TestOps.ts";
import * as TestStore from "#store/TestStore.ts";

import type * as ContainerSpec from "./ContainerSpec.ts";
import { QUEUED_CAUSE, WAITING_CAUSE } from "./reconciler/Causes.ts";
import * as TestLifecycle from "./TestLifecycle.ts";
import {
  automatic,
  awaitActivity,
  cell,
  check,
  containerOf,
  desire,
  doors,
  historyOf,
  IMAGE,
  onNode,
  recorded,
  runtimeOf,
  server,
  SPEC,
  startNow,
  startsOf,
  statesOf,
  stopNow,
  unitIs,
  WAIT_MS,
  wantRunning,
  write,
} from "./TestLifecycleHarness.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

const PORT = 5432;
const LISTENS: ContainerSpec.UnitSpec = { ...SPEC, readiness: { type: "tcp", port: PORT } };
const PROBE_EVERY_MS = 2000;
const LATE_PROBE_EVERY_MS = 30_000;

const readinessOf = (unitId: Ids.UnitId) =>
  TestAccess.select`
    SELECT ready_at IS NOT NULL, json_extract(ready_probe_json, '$.ok'),
      json_extract(ready_probe_json, '$.detail')
    FROM run WHERE unit_id = ${unitId} ORDER BY generation DESC LIMIT 1
  `;

const alertsOn = (unitId: Ids.UnitId) =>
  TestAccess.select`
    SELECT kind, severity, occurrences, resolved_at IS NOT NULL, summary FROM alert
    WHERE scope = ${`unit:${unitId}`} ORDER BY raised_at, id
  `;

const { limitStarts, exits } = TestLifecycle;

/** How many `dependency_ready_timeout` alerts about the unit are open. */
const openWaits = (unitId: Ids.UnitId) =>
  TestAccess.select`
    SELECT count(*) FROM alert
    WHERE kind = 'dependency_ready_timeout' AND subject = ${`unit:${unitId}`}
      AND resolved_at IS NULL
  `.pipe(Effect.map((rows) => rows[0]?.[0]));

/** A recipe whose console says when the server is up. */
const DONE_RECIPE = `
slug: paper
name: Paper
runtime:
  image: ${IMAGE}
  user: { uid: 1000, gid: 1000 }
  cmd: [java, -jar, paper.jar]
  workingDir: /data
  console: true
volumes:
  - { name: world, target: /data }
install:
  - name: Download
    shell: { script: "echo installing" }
readiness:
  doneLine: "Done ("
  timeoutMs: 600000
`;

layer(TestStore.platform, { buildPerTest: true })("readiness, the start queue and alerts", (it) => {
  it.effect(
    "holds a dependent until its dependency answers its check, and leaves it alone when the dependency restarts",
    () => {
      const { open, asked, probe } = doors();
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
            yield* TestClock.adjust(PROBE_EVERY_MS);
            yield* recorded;
            // Running is not ready: the check is made from the node, at the unit's own address.
            assert.deepStrictEqual(new Set(asked), new Set([db.bridgeIp]));
            yield* check(runtimeOf(db.id), (actual) =>
              assert.deepInclude(actual, { state: "running", readyAt: null }),
            );
            yield* check(readinessOf(db.id), (actual) =>
              assert.deepStrictEqual(actual, [[0, 0, `Port ${PORT} refused the connection.`]]),
            );
            yield* check(runtimeOf(web.id), (actual) =>
              assert.strictEqual(actual.state, "waiting"),
            );

            open.add(db.bridgeIp);
            yield* TestClock.adjust(PROBE_EVERY_MS);
            yield* unitIs(db.id, (unit) => unit.readyAt !== null);
            yield* unitIs(web.id, (unit) => unit.state === "running");
            yield* check(readinessOf(db.id), (actual) =>
              assert.deepStrictEqual(actual, [[1, 1, `Port ${PORT} accepts connections.`]]),
            );
            const first = (yield* runtimeOf(web.id)).run?.runId;

            // Readiness belongs to the run: a restart starts over, and its dependents stay up.
            open.delete(db.bridgeIp);
            yield* reconciler.restart(scene.admin, db.id);
            yield* recorded;
            yield* check(runtimeOf(db.id), (actual) =>
              assert.deepInclude(actual, { state: "running", readyAt: null }),
            );
            yield* check(readinessOf(db.id), (actual) =>
              assert.strictEqual(actual[0]?.[0], 0, "the new run has not answered yet"),
            );
            yield* check(runtimeOf(web.id), (actual) =>
              assert.strictEqual(actual.run?.runId, first),
            );
            yield* check(alertsOn(web.id), (actual) => assert.deepStrictEqual(actual, []));
          }),
        { probe },
      );
    },
  );

  it.effect(
    "starts anyway once its dependency had five minutes of its own, raising an alert its stop or the dependency ends",
    () => {
      const { open, probe } = doors();
      return onNode(
        (scene) =>
          Effect.gen(function* () {
            const reconciler = yield* UnitReconciler;
            const bus = yield* EventBus.EventBus;
            const live = yield* bus.subscribe({});
            const db = yield* server(scene, "db");
            yield* desire(db.id, LISTENS);
            const web = yield* server(scene, "web", { startsAfter: [db.id] });
            const alertEvents = Effect.map(Queue.clear(live), (signals) =>
              Arr.flatMap(signals, (signal) =>
                signal._tag === "event" && signal.event.type === "alert.changed"
                  ? [[signal.event.scope, signal.event.data.kind, signal.event.data.state]]
                  : [],
              ),
            );

            yield* startNow(db.id);
            yield* reconciler.start(scene.admin, web.id);
            yield* unitIs(web.id, (unit) => unit.state === "waiting");
            yield* TestClock.adjust(WAIT_MS - PROBE_EVERY_MS);
            yield* recorded;
            yield* check(runtimeOf(web.id), (actual) =>
              assert.strictEqual(actual.state, "waiting"),
            );
            yield* TestClock.adjust(PROBE_EVERY_MS);
            yield* unitIs(web.id, (unit) => unit.run !== null);
            yield* check(historyOf(web.id), (actual) =>
              assert.include(actual, "unit.start.waitTimedOut"),
            );
            yield* check(alertsOn(web.id), (actual) =>
              assert.deepStrictEqual(actual, [
                [
                  "dependency_ready_timeout",
                  "warning",
                  1,
                  0,
                  "web started without 1 unit it starts after: it was not ready in time.",
                ],
              ]),
            );
            yield* check(alertEvents, (actual) =>
              assert.deepStrictEqual(actual, [
                [`unit:${web.id}`, "dependency_ready_timeout", "open"],
              ]),
            );
            // The late dependency is still up, still asked, and is told so in its History.
            yield* check(runtimeOf(db.id), (actual) =>
              assert.deepInclude(actual, { state: "running", readyAt: null }),
            );
            yield* check(historyOf(db.id), (actual) =>
              assert.include(actual, "unit.ready.timedOut"),
            );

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
                Arr.map(actual, ([, , state]) => state),
                ["resolved", "open", "resolved"],
              ),
            );
          }),
        { probe },
      );
    },
  );

  it.effect("ends the alert as a dependency that is ready as it runs starts", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const reconciler = yield* UnitReconciler;
        const db = yield* server(scene, "db");
        const web = yield* server(scene, "web", { startsAfter: [db.id] });
        yield* reconciler.start(scene.admin, web.id);
        yield* unitIs(web.id, (unit) => unit.state === "waiting");
        yield* TestClock.adjust(WAIT_MS);
        yield* unitIs(web.id, (unit) => unit.run !== null);
        yield* check(openWaits(web.id), (actual) => assert.deepStrictEqual(actual, 1));

        // Running is ready for a unit that names no check: its start settles the alert itself.
        yield* startNow(db.id);
        yield* check(openWaits(web.id), (actual) => assert.deepStrictEqual(actual, 0));
      }),
    ),
  );

  it.effect("ends the alert as its dependent is stopped while it has no container", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const reconciler = yield* UnitReconciler;
        const db = yield* server(scene, "db");
        const web = yield* server(scene, "web", { startsAfter: [db.id] });
        yield* reconciler.start(scene.admin, web.id);
        yield* unitIs(web.id, (unit) => unit.state === "waiting");
        yield* TestClock.adjust(WAIT_MS);
        yield* unitIs(web.id, (unit) => unit.run !== null);
        yield* check(openWaits(web.id), (actual) => assert.deepStrictEqual(actual, 1));

        const container = yield* containerOf(web.id);
        yield* exits(container, { exitCode: 1 });
        yield* recorded;
        // The crash restart is waiting out its backoff: no container runs, the unit is still wanted.
        yield* check(runtimeOf(web.id), (actual) =>
          assert.deepStrictEqual([actual.state, actual.cause], ["starting", "Crashed."]),
        );
        yield* check(openWaits(web.id), (actual) => assert.deepStrictEqual(actual, 1));

        yield* reconciler.stop(scene.admin, web.id);
        yield* check(openWaits(web.id), (actual) => assert.deepStrictEqual(actual, 0));
      }),
    ),
  );

  it.effect(
    "does not run a dependency's clock while it waits for its turn: no warning for the queue's wait",
    () => {
      const { probe } = doors();
      return onNode(
        (scene) =>
          Effect.gen(function* () {
            yield* limitStarts(1);
            const slow = yield* server(scene, "slow");
            yield* desire(slow.id, {
              ...SPEC,
              readiness: { type: "tcp", port: PORT, timeoutSeconds: 400 },
            });
            yield* wantRunning([slow.id]);
            yield* automatic;
            yield* check(runtimeOf(slow.id), (actual) =>
              assert.strictEqual(actual.state, "running"),
            );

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

            // Past the five minutes a start waits for a dependency that has its turn.
            yield* TestClock.adjust(WAIT_MS + 30_000);
            yield* recorded;
            yield* check(statesOf([db.id, web.id]), (actual) =>
              assert.deepStrictEqual(actual, [
                `waiting: ${QUEUED_CAUSE}`,
                `waiting: ${WAITING_CAUSE}`,
              ]),
            );

            // The slow start's own wait runs out: it gives its turn back, still running.
            yield* TestClock.adjust(70_000);
            yield* unitIs(web.id, (unit) => unit.run !== null);
            yield* check(statesOf([slow.id, db.id, web.id]), (actual) =>
              assert.deepStrictEqual(actual, ["running", "running", "running"]),
            );
            yield* check(historyOf(web.id), (actual) =>
              assert.notInclude(actual, "unit.start.waitTimedOut"),
            );
            yield* check(alertsOn(web.id), (actual) => assert.deepStrictEqual(actual, []));
          }),
        { probe },
      );
    },
  );

  it.effect(
    "starts at most the node's limit at once, most depended-on first then by name, and a person's start at once",
    () => {
      const { open, probe } = doors();
      return onNode(
        (scene) =>
          Effect.gen(function* () {
            const reconciler = yield* UnitReconciler;
            yield* limitStarts(2);
            const listening = Effect.fn(function* (name: string, startsAfter: Array<Ids.UnitId>) {
              const unit = yield* server(scene, name, { startsAfter });
              yield* desire(unit.id, LISTENS);
              return unit;
            });
            const zeta = yield* listening("zeta", []);
            const alpha = yield* listening("alpha", []);
            const beta = yield* listening("beta", []);
            const gamma = yield* listening("gamma", []);
            const web = yield* listening("web", [zeta.id]);
            const all = [zeta.id, alpha.id, beta.id, gamma.id, web.id];
            yield* wantRunning(all);
            yield* automatic;

            // zeta has a dependent, so it goes first; web holds no turn while it waits on zeta.
            yield* check(statesOf(all), (actual) =>
              assert.deepStrictEqual(actual, [
                "running",
                "running",
                `waiting: ${QUEUED_CAUSE}`,
                `waiting: ${QUEUED_CAUSE}`,
                `waiting: ${WAITING_CAUSE}`,
              ]),
            );
            yield* check(startsOf, (actual) => assert.strictEqual(actual, 2));

            // A person's start does not wait for a turn, and takes none from the queue.
            yield* reconciler.start(scene.admin, gamma.id);
            yield* unitIs(gamma.id, (unit) => unit.run !== null);
            yield* check(runtimeOf(beta.id), (actual) =>
              assert.strictEqual(actual.cause, QUEUED_CAUSE),
            );

            // A turn is held until the start is ready.
            open.add(alpha.bridgeIp);
            yield* TestClock.adjust(PROBE_EVERY_MS);
            yield* unitIs(beta.id, (unit) => unit.run !== null);
            yield* check(runtimeOf(web.id), (actual) =>
              assert.strictEqual(actual.state, "waiting"),
            );

            open.add(zeta.bridgeIp);
            yield* TestClock.adjust(PROBE_EVERY_MS);
            yield* unitIs(web.id, (unit) => unit.run !== null);
            yield* check(startsOf, (actual) => assert.strictEqual(actual, 5));
          }),
        { probe },
      );
    },
  );

  it.effect("hands out the turns a raised limit adds, to starts already queued", () => {
    const { probe } = doors();
    return onNode(
      (scene) =>
        Effect.gen(function* () {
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
          yield* check(startsOf, (actual) => assert.strictEqual(actual, 1));

          yield* limitStarts(2);
          yield* reconciler.dispatch;
          yield* unitIs(second.id, (unit) => unit.run !== null);
          yield* recorded;
          yield* check(statesOf(all), (actual) =>
            assert.deepStrictEqual(actual, ["running", "running", `waiting: ${QUEUED_CAUSE}`]),
          );
          // A lowered limit takes no turn back: the two under way keep theirs.
          yield* limitStarts(1);
          yield* reconciler.dispatch;
          yield* recorded;
          yield* check(startsOf, (actual) => assert.strictEqual(actual, 2));
        }),
      { probe },
    );
  });

  it.effect("calls a run ready when its image's HEALTHCHECK reports healthy", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const control = yield* FakeEngineControl;
        const paper = yield* server(scene, "paper");
        yield* desire(paper.id, { ...SPEC, readiness: { type: "docker" } });
        yield* startNow(paper.id);
        const container = yield* containerOf(paper.id);
        yield* control.setHealth(container, "starting");
        yield* recorded;
        yield* check(runtimeOf(paper.id), (actual) => assert.strictEqual(actual.readyAt, null));
        yield* check(readinessOf(paper.id), (actual) =>
          assert.deepStrictEqual(actual, [[0, 0, "The image's HEALTHCHECK reports starting."]]),
        );

        yield* control.setHealth(container, "healthy");
        yield* unitIs(paper.id, (unit) => unit.readyAt !== null);
        yield* check(readinessOf(paper.id), (actual) =>
          assert.deepStrictEqual(actual, [[1, 1, "The image's HEALTHCHECK reports healthy."]]),
        );
      }),
    ),
  );

  it.effect("calls a run ready once its console prints the line its recipe names", () =>
    onNode((scene) =>
      Effect.gen(function* () {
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
        yield* check(readinessOf(paper.id), (actual) =>
          assert.deepStrictEqual(actual, [[1, 1, 'The console printed "Done (".']]),
        );
      }),
    ),
  );

  it.effect(
    "calls a run ready once, for the rest of that run: a check that fails later changes nothing",
    () => {
      const { open, asked, probe } = doors();
      return onNode(
        (scene) =>
          Effect.gen(function* () {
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
            yield* check(readyAt, (actual) => assert.deepStrictEqual(actual, before));
            assert.strictEqual(asked.length, probed, "a ready run is not checked again");
            yield* check(readinessOf(cache.id), (actual) =>
              assert.deepStrictEqual(actual, [[1, 1, "The image's HEALTHCHECK reports healthy."]]),
            );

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
          }),
        { probe },
      );
    },
  );

  it.effect("gives the first start after its wait is edited the wait that was saved", () => {
    const { probe } = doors();
    const waitOf = (unitId: Ids.UnitId) =>
      cell(
        TestAccess.select`SELECT ready_by - started_at FROM run WHERE unit_id = ${unitId} AND exited_at IS NULL`,
      );
    return onNode(
      (scene) =>
        Effect.gen(function* () {
          const db = yield* server(scene, "db");
          yield* desire(db.id, LISTENS);
          yield* startNow(db.id);
          yield* check(waitOf(db.id), (actual) => assert.strictEqual(actual, WAIT_MS));

          yield* stopNow(db.id);
          yield* desire(db.id, {
            ...SPEC,
            readiness: { type: "tcp", port: PORT, timeoutSeconds: 900 },
          });
          yield* startNow(db.id);
          yield* check(waitOf(db.id), (actual) => assert.strictEqual(actual, 900_000));
        }),
      { probe },
    );
  });

  it.effect(
    "checks a recipe server saved before recipes named a readiness by its recipe's line, from its next run",
    () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const reconciler = yield* UnitReconciler;
          const control = yield* FakeEngineControl;
          const encoder = new TextEncoder();
          const paper = yield* server(scene, "paper");
          // As an upgrade finds it: made from a recipe, its spec naming no readiness, its run ready.
          const revision = yield* TestLifecycle.recipeRevision(DONE_RECIPE);
          yield* TestLifecycle.desire(paper.id, revision);
          yield* startNow(paper.id);
          yield* write(
            SqlClient.SqlClient.use(
              (sql) => sql`UPDATE run SET ready_at = started_at WHERE unit_id = ${paper.id}`,
            ),
          );
          const saved = TestAccess.select`
            SELECT spec_json, hash, (SELECT applied_config FROM unit WHERE id = ${paper.id})
            FROM effective_spec WHERE unit_id = ${paper.id}
          `;
          const before = yield* saved;
          yield* TestClock.adjust(PROBE_EVERY_MS);
          yield* recorded;
          yield* check(runtimeOf(paper.id), (actual) => assert.isNotNull(actual.readyAt));

          yield* reconciler.restart(scene.admin, paper.id);
          yield* recorded;
          yield* check(runtimeOf(paper.id), (actual) => assert.isNull(actual.readyAt));
          yield* check(
            TestAccess.select`SELECT ready_by - started_at FROM run WHERE unit_id = ${paper.id} AND exited_at IS NULL`,
            (actual) => assert.deepStrictEqual(actual, [[600_000]], "the recipe's own wait"),
          );
          const restarted = yield* containerOf(paper.id);
          yield* control.writeOutput(restarted, {
            stream: "stdout",
            chunk: encoder.encode('[12:00:01 INFO]: Done (3.2s)! For help, type "help"\n'),
          });
          yield* TestClock.adjust(PROBE_EVERY_MS);
          yield* unitIs(paper.id, (unit) => unit.readyAt !== null);
          // Its saved configuration is as it was, so nothing asks it to restart.
          yield* check(saved, (actual) => assert.deepStrictEqual(actual, before));
        }),
      ),
  );

  it.effect(
    "raises a critical alert when a crash loop halts a server, ended once a later run lasts ten minutes",
    () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const reconciler = yield* UnitReconciler;
          const activity = yield* reconciler.activity;
          const control = yield* FakeEngineControl;
          const paper = yield* server(scene, "paper");
          yield* startNow(paper.id);
          const container = yield* containerOf(paper.id);
          const crash = Effect.andThen(
            control.exit(container, { exitCode: 1 }),
            awaitActivity(activity, (entry) => entry._tag === "observed" && entry.action === "die"),
          );
          for (const delay of [1000, 2000]) {
            yield* crash;
            yield* awaitActivity(activity, (entry) => entry._tag === "restartScheduled");
            yield* TestClock.adjust(delay);
            yield* awaitActivity(activity, (entry) => entry._tag === "restarted");
          }
          yield* crash;
          yield* recorded;
          yield* check(runtimeOf(paper.id), (actual) => assert.strictEqual(actual.state, "halted"));
          yield* check(alertsOn(paper.id), (actual) =>
            assert.deepStrictEqual(actual, [
              [
                "crash_loop_halted",
                "critical",
                1,
                0,
                "paper keeps crashing: alloco stopped restarting it.",
              ],
            ]),
          );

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
      ),
  );

  it.effect("keeps a queued start out of the budget's way until it is admitted", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        yield* limitStarts(1);
        const first = yield* server(scene, "first");
        const second = yield* server(scene, "second");
        yield* write(
          SqlClient.SqlClient.use(
            (sql) =>
              sql`UPDATE organisation SET budget_cpu_millis = 1000, budget_memory_bytes = ${1024 * 1024 * 1024} WHERE id = ${scene.org}`,
          ),
        );
        yield* wantRunning([first.id, second.id]);
        yield* automatic;
        // One fits: the other is refused as a start is, not left waiting for a turn it cannot use.
        yield* check(statesOf([first.id]), (actual) => assert.deepStrictEqual(actual, ["running"]));
        yield* check(runtimeOf(second.id), (actual) => assert.strictEqual(actual.run, null));
        yield* check(runtimeOf(second.id), (actual) =>
          assert.notStrictEqual(actual.cause, QUEUED_CAUSE),
        );
        yield* check(TestOps.budgetHolds, (actual) =>
          assert.deepStrictEqual(
            Arr.map(actual, ([unit]) => unit),
            [first.id],
          ),
        );
      }),
    ),
  );
});
