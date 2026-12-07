import type { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import { SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { Projects } from "#catalog/Projects.ts";
import { Units } from "#catalog/Units.ts";
import { ConsoleBroker } from "#console/ConsoleBroker.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import * as RunHistoryLayer from "./RunHistory.ts";
import { RunHistory } from "./RunHistory.ts";
import * as TestLifecycle from "./TestLifecycle.ts";
import { type Activity, UnitReconciler } from "./UnitReconciler.ts";

const awaitActivity = (
  subscription: PubSub.Subscription<Activity>,
  tag: Activity["_tag"],
): Effect.Effect<Activity> =>
  PubSub.take(subscription).pipe(
    Effect.filterOrElse(
      (activity) => activity._tag === tag,
      () => awaitActivity(subscription, tag),
    ),
  );

/** Each run's `[generation, first_seq, last_seq]`, oldest first. */
const spansOf = (unitId: Ids.UnitId) =>
  TestAccess.select`SELECT generation, first_seq, last_seq FROM runs WHERE unit_id = ${unitId} ORDER BY generation`;

/** The server prints `text`, and the console has it: an exit right after keeps it. */
const printed = Effect.fn("printed")(function* (unitId: Ids.UnitId, text: string, last: string) {
  const container = yield* TestLifecycle.containerOf(unitId);
  yield* TestLifecycle.print(container, text);
  yield* (yield* ConsoleBroker).waitForLine(unitId, last, { timeoutMs: 5000, afterSeq: 0 });
});

const flat = (rows: ReadonlyArray<ReadonlyArray<unknown>>) =>
  rows.map((row) => row.map(String).join(",")).join(";");

/** Until SQLite holds `expected`: the console's own writes land after the stream drained. */
const spansAre = (unitId: Ids.UnitId, expected: ReadonlyArray<ReadonlyArray<number | null>>) =>
  spansOf(unitId).pipe(
    Effect.tap(() => Effect.yieldNow),
    Effect.repeat({
      until: (rows) => flat(rows) === flat(expected),
      times: 10_000,
    }),
    Effect.map((rows) => assert.deepStrictEqual(rows, expected)),
  );

layer(TestStore.platform, { buildPerTest: true })("lifecycle/RunLines", (it) => {
  it.effect(
    "bounds back-to-back runs by their own lines: crashes, a silent run and a planned stop",
    () =>
      TestLifecycle.world(({ admin, org }) =>
        Effect.gen(function* () {
          const project = yield* (yield* Projects).create(admin, org, { name: "games" });
          const unit = yield* (yield* Units).create(admin, project.id, {
            name: "survival",
            kind: "game",
            limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 256 },
          });
          yield* TestLifecycle.desire(unit.id);
          const supervisor = yield* UnitReconciler;
          const history = yield* Effect.provide(Effect.service(RunHistory), RunHistoryLayer.layer);
          const activity = yield* supervisor.activity;
          const crashAndRestart = Effect.fn("crashAndRestart")(function* () {
            const container = yield* TestLifecycle.containerOf(unit.id);
            yield* TestLifecycle.exits(container, { exitCode: 1 });
            const scheduled = yield* awaitActivity(activity, "restartScheduled");
            yield* TestClock.adjust(scheduled._tag === "restartScheduled" ? scheduled.delayMs : 0);
            yield* awaitActivity(activity, "restarted");
            yield* TestLifecycle.consoleAttached(unit.id);
          });

          yield* TestLifecycle.startNow(unit.id);
          yield* TestLifecycle.started(unit.id);
          yield* TestLifecycle.consoleAttached(unit.id);
          yield* printed(unit.id, "booting\nException: boom\n", "Exception: boom");
          yield* spansAre(unit.id, [[1, 1, null]]);
          // Two exits back to back, the second run silent, before any flush of the runs.
          yield* crashAndRestart();
          yield* crashAndRestart();
          yield* printed(unit.id, "third run\n", "third run");
          yield* TestLifecycle.recorded;
          yield* spansAre(unit.id, [
            [1, 1, 2],
            [2, 3, 2],
            [3, 3, null],
          ]);

          yield* supervisor.stop(admin, unit.id);
          yield* TestLifecycle.consoleDetached(unit.id);
          yield* TestLifecycle.recorded;
          yield* spansAre(unit.id, [
            [1, 1, 2],
            [2, 3, 2],
            [3, 3, 3],
          ]);

          const runs = yield* history.list(admin, unit.id, { limit: 10 });
          const ranges = yield* Effect.forEach(
            runs.value.runs,
            (run) => Effect.map(history.logRange(admin, unit.id, run.id), (range) => range.value),
            { concurrency: 1 },
          );
          assert.deepStrictEqual(ranges, [
            { firstSeq: 3, lastSeq: 3 },
            { firstSeq: 3, lastSeq: 2 },
            { firstSeq: 1, lastSeq: 2 },
          ]);
        }),
      ),
  );

  it.effect("ends a run that ended unseen where the next run's own lines start", () =>
    TestLifecycle.world(({ admin, org }) =>
      Effect.gen(function* () {
        const project = yield* (yield* Projects).create(admin, org, { name: "games" });
        const unit = yield* (yield* Units).create(admin, project.id, {
          name: "survival",
          kind: "game",
          limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 256 },
        });
        yield* TestLifecycle.desire(unit.id);
        const supervisor = yield* UnitReconciler;
        const history = yield* Effect.provide(Effect.service(RunHistory), RunHistoryLayer.layer);
        const activity = yield* supervisor.activity;

        yield* TestLifecycle.startNow(unit.id);
        const container = yield* TestLifecycle.started(unit.id);
        yield* TestLifecycle.consoleAttached(unit.id);
        yield* printed(unit.id, "first\n", "first");
        yield* TestLifecycle.exits(container, { exitCode: 1 });
        const scheduled = yield* awaitActivity(activity, "restartScheduled");
        yield* TestClock.adjust(scheduled._tag === "restartScheduled" ? scheduled.delayMs : 0);
        yield* awaitActivity(activity, "restarted");
        yield* TestLifecycle.consoleAttached(unit.id);
        yield* printed(unit.id, "second\n", "second");
        yield* TestLifecycle.recorded;
        yield* spansAre(unit.id, [
          [1, 1, 1],
          [2, 2, null],
        ]);

        // As a restart that lost the first run's end: it reads up to the second run's start.
        yield* (yield* CommitCoordinator).commit(
          Effect.as(
            SqlClient.SqlClient.use(
              (sql) =>
                sql`UPDATE runs SET last_seq = NULL WHERE unit_id = ${unit.id} AND generation = 1`,
            ),
            { result: undefined },
          ),
        );
        const runs = yield* history.list(admin, unit.id, { limit: 10 });
        const ranges = yield* Effect.forEach(
          runs.value.runs,
          (run) => Effect.map(history.logRange(admin, unit.id, run.id), (range) => range.value),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(ranges, [
          { firstSeq: 2, lastSeq: null },
          { firstSeq: 1, lastSeq: 1 },
        ]);
      }),
    ),
  );
});
