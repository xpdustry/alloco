import type { Ids } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import { TestClock } from "effect/testing";

import * as TestAccess from "#access/TestAccess.ts";
import { Projects } from "#catalog/Projects.ts";
import { Units } from "#catalog/Units.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as ReconcileRows from "./reconciler/ReconcileRows.ts";
import * as RunHistory from "./RunHistory.ts";
import * as TestLifecycle from "./TestLifecycle.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

/** Each run's `[generation, first_seq, last_seq]`, oldest first. */
const spansOf = (unitId: Ids.UnitId) =>
  TestAccess.select`SELECT generation, first_seq, last_seq FROM run WHERE unit_id = ${unitId} ORDER BY generation`;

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

layer(TestStore.platform, { buildPerTest: true })("units/RunLines", (it) => {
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
          const crashAndRestart = Effect.fn("crashAndRestart")(function* (delayMs: number) {
            const container = yield* TestLifecycle.containerOf(unit.id);
            yield* TestLifecycle.exits(container, { exitCode: 1 });
            yield* TestLifecycle.restartsAfter(unit.id, delayMs);
            yield* TestLifecycle.consoleAttached(unit.id);
          });

          yield* TestLifecycle.startNow(unit.id);
          yield* TestLifecycle.started(unit.id);
          yield* TestLifecycle.consoleAttached(unit.id);
          yield* printed(unit.id, "booting\nException: boom\n", "Exception: boom");
          yield* spansAre(unit.id, [[1, 1, null]]);
          // Two exits back to back, the second run silent, before any flush of the runs.
          yield* crashAndRestart(1000);
          yield* crashAndRestart(2000);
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

          const runs = yield* RunHistory.list(admin, unit.id, { limit: 10 });
          const ranges = yield* Effect.forEach(
            runs.value.runs,
            (run) =>
              Effect.map(RunHistory.logRange(admin, unit.id, run.id), (range) => range.value),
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

  it.effect("tells the stream once a run's saved logs start after its row was written", () =>
    TestLifecycle.world(({ admin, org }) =>
      Effect.gen(function* () {
        const project = yield* (yield* Projects).create(admin, org, { name: "games" });
        const unit = yield* (yield* Units).create(admin, project.id, {
          name: "survival",
          kind: "game",
          limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 256 },
        });
        yield* TestLifecycle.desire(unit.id);
        yield* TestLifecycle.startNow(unit.id);
        yield* TestLifecycle.started(unit.id);
        yield* TestLifecycle.consoleAttached(unit.id);
        yield* printed(unit.id, "booting\n", "booting");
        yield* TestLifecycle.recorded;
        yield* spansAre(unit.id, [[1, 1, null]]);
        // As an attach that opened after the run's row was written, while its list was on screen.
        yield* (yield* CommitCoordinator).commit(
          Effect.as(
            WriteSql.use((sql) => sql`UPDATE run SET first_seq = NULL WHERE unit_id = ${unit.id}`),
            { result: undefined },
          ),
        );
        const [shown] = (yield* RunHistory.list(admin, unit.id, { limit: 1 })).value.runs;
        assert.strictEqual(shown?.hasLogs, false);
        const live = yield* (yield* EventBus.EventBus).subscribe({});
        const [run] =
          yield* TestAccess.select`SELECT container_id FROM run WHERE unit_id = ${unit.id}`;
        const placed = (span: ReconcileRows.RunSpan) =>
          Effect.map(
            ReconcileRows.placeRunLines(
              unit.id,
              { containerId: String(run?.[0]), generation: 1 },
              span,
            ),
            (events) => ({ result: undefined, events }),
          );
        yield* (yield* CommitCoordinator).commit(placed({ firstSeq: 1, lastSeq: null }));
        const signals = yield* Queue.clear(live);
        const told = Arr.flatMap(signals, (signal) =>
          signal._tag === "event" && signal.event.resourceId === unit.id ? [signal.event.type] : [],
        );
        assert.deepStrictEqual(told, ["resource.changed"]);
        // Placed again, as the stream drains: nothing new on screen, nothing told.
        yield* (yield* CommitCoordinator).commit(placed({ firstSeq: 1, lastSeq: 1 }));
        const after = yield* Queue.clear(live);
        assert.deepStrictEqual(after, []);
        // An older answer that comes late does not take the end back.
        yield* (yield* CommitCoordinator).commit(placed({ firstSeq: 1, lastSeq: null }));
        yield* spansAre(unit.id, [[1, 1, 1]]);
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

        yield* TestLifecycle.startNow(unit.id);
        const container = yield* TestLifecycle.started(unit.id);
        yield* TestLifecycle.consoleAttached(unit.id);
        yield* printed(unit.id, "first\n", "first");
        yield* TestLifecycle.exits(container, { exitCode: 1 });
        yield* TestLifecycle.restartsAfter(unit.id, 1000);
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
            WriteSql.use(
              (sql) =>
                sql`UPDATE run SET last_seq = NULL WHERE unit_id = ${unit.id} AND generation = 1`,
            ),
            { result: undefined },
          ),
        );
        const runs = yield* RunHistory.list(admin, unit.id, { limit: 10 });
        const ranges = yield* Effect.forEach(
          runs.value.runs,
          (run) => Effect.map(RunHistory.logRange(admin, unit.id, run.id), (range) => range.value),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(ranges, [
          { firstSeq: 2, lastSeq: null },
          { firstSeq: 1, lastSeq: 1 },
        ]);
        const withLogs = Effect.gen(function* () {
          const oldest = yield* (yield* ConsoleBroker).oldestKept(unit.id);
          return RunHistory.keepingLogs(runs.value.runs, oldest).map(({ hasLogs }) => hasLogs);
        });
        const before = yield* withLogs;
        assert.deepStrictEqual(before, [true, true]);
        yield* TestClock.adjust("8 days");
        yield* printed(unit.id, "third\n", "third");
        const after = yield* withLogs;
        assert.deepStrictEqual(after, [true, false], "only the crashed run's lines aged out");
        const restored = RunHistory.keepingLogs(runs.value.runs, null);
        assert.deepStrictEqual(
          restored.map(({ hasLogs }) => hasLogs),
          [true, false],
          "the console was not restored",
        );
      }),
    ),
  );
});
