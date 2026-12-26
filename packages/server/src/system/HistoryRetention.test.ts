/**
 * A node left alone for a year: operations with their steps, two years of History and a year of
 * runs. Every list page is a bounded query through an index, the backup scheduler's pass reads
 * through indexes, and one retention pass leaves exactly what `RULES` says. The suite seeds a
 * hundredth of a busy year, spread over the same days: no plan or batch depends on how many rows
 * there are (alloco never runs `ANALYZE`). With `ALLOCO_GROWTH_REPORT=<file>`, the whole busy
 * year is seeded and its timings and file sizes are written there.
 */
import { Access, Ids } from "@alloco/contract";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { Statement } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { bootstrapped } from "#access/TestAccess.ts";
import * as BackupScheduler from "#backups/BackupScheduler.ts";
import * as HistoryQueries from "#ops/HistoryQueries.ts";
import * as OperationQueries from "#ops/OperationQueries.ts";
import { Volumes } from "#storage/VolumeService.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteDb } from "#store/WriteDb.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as RunHistory from "#units/RunHistory.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import * as Retention from "./HistoryRetention.ts";

const DAY = 86_400_000;
const YEAR = 365 * DAY;

/** How many of each a year holds. */
interface Year {
  readonly operations: number;
  readonly history: number;
  readonly runs: number;
}

/** A busy node's year: an operation every three minutes, History every 18, a run every 26. */
const BUSY: Year = { operations: 175_000, history: 60_000, runs: 20_000 };
const HUNDREDTH: Year = { operations: 1_750, history: 600, runs: 200 };
/** Units operations, History and runs cycle over; one more holds only old activity. */
const UNITS = 20;

const CountRow = Schema.Struct({ count: Schema.Int });
const IdRow = Schema.Struct({ id: Schema.String });
const PlanRow = Schema.Struct({ detail: Schema.String });

interface Seeded {
  readonly now: number;
  readonly project: Ids.ProjectId;
  readonly units: ReadonlyArray<Ids.UnitId>;
  /** Holds three operations and one run, all 200 days old. */
  readonly quiet: Ids.UnitId;
  readonly kept: ReadonlyArray<string>;
  readonly gone: ReadonlyArray<string>;
}

/** `prefix_` then `n` as twelve digits then the tail of a real id: valid, ordered, distinct. */
const idSql = (prefix: string, n: string, tail: string) =>
  `'${prefix}_' || printf('%012d', ${n}) || '${tail.slice(prefix.length + 13)}'`;

const fixedId = (prefix: string, n: number, tail: string) =>
  `${prefix}_${String(n).padStart(12, "0")}${tail.slice(prefix.length + 13)}`;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const toJson = (value: unknown) => Effect.orDie(encodeJson(value));

/** That `query` counts `expected`. */
const expectCount = (
  query: string,
  params: ReadonlyArray<unknown>,
  expected: number,
  message?: string,
) => Effect.map(count(query, params), (found) => assert.strictEqual(found, expected, message));

const count = (query: string, params: ReadonlyArray<unknown> = []) =>
  WriteDb.use(({ sql }) => sql.unsafe(query, params).pipe(Rows.one(CountRow))).pipe(
    Effect.map((row) => row.count),
  );

/** A year of activity, written as alloco writes it, in one commit. */
const seed = Effect.fn("RetentionTest.seed")(function* (org: Ids.OrgId, year: Year) {
  const { operations: OPERATIONS, history: HISTORY, runs: RUNS } = year;
  const now = yield* Clock.currentTimeMillis;
  const op = yield* Ids.make("op");
  const aud = yield* Ids.make("aud");
  const run = yield* Ids.make("run");
  const unt = yield* Ids.make("unt");
  const ses = yield* Ids.make("ses");
  const inv = yield* Ids.make("inv");
  const alr = yield* Ids.make("alr");
  const project = yield* Ids.make("prj");
  const units = Arr.makeBy(UNITS, (k) => Ids.UnitId.make(fixedId("unt", k, unt)));
  const quiet = Ids.UnitId.make(fixedId("unt", UNITS, unt));
  const scopes = [
    "node",
    Access.orgScope(org),
    Access.projectScope(project),
    ...Arr.map(units, (unit) => Access.unitScope(unit)),
  ];
  const scopesJson = yield* toJson(scopes);
  const unitsJson = yield* toJson(units);
  const inputJson = toJson({ input: {} });
  const old = now - 200 * DAY;
  const locked = fixedId("op", OPERATIONS + 1, op);
  const waiting = fixedId("op", OPERATIONS + 3, op);
  const quietOps = Arr.makeBy(3, (k) => fixedId("op", OPERATIONS + 4 + k, op));
  const openRun = fixedId("run", RUNS + 1, run);
  const shownRun = fixedId("run", RUNS + 2, run);
  const quietRun = fixedId("run", RUNS + 3, run);
  const padding = "x".repeat(120);

  const commits = yield* CommitCoordinator;
  yield* commits.commit(
    WriteSql.use((sql) =>
      Effect.gen(function* () {
        const [person] = yield* sql`SELECT id FROM person LIMIT 1`.pipe(Rows.all(IdRow));
        const [role] = yield* sql`SELECT id FROM role LIMIT 1`.pipe(Rows.all(IdRow));
        const personId = person?.id ?? "";
        yield* sql`
          INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
          VALUES (${project}, ${org}, 'year', '10.250.0.0/24', 0, 0)
        `;
        yield* sql.unsafe(
          `WITH RECURSIVE n(k) AS (SELECT 0 UNION ALL SELECT k + 1 FROM n WHERE k < ${UNITS})
           INSERT INTO unit (id, project_id, name, kind, bridge_ip, limits_json, wanted_state,
             created_at, updated_at, deleted_at)
           SELECT ${idSql("unt", "k", unt)}, ?, 'u' || k, 'game', '10.250.0.' || (k + 2), '{}',
             'stopped', 0, 0, CASE WHEN k = ${UNITS - 1} THEN ? END
           FROM n`,
          [project, now - 10 * DAY],
        );
        yield* sql.unsafe(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${OPERATIONS})
           INSERT INTO operation
             (id, kind, actor, state, scope, volume_id, input_json, created_at, finished_at)
           SELECT ${idSql("op", "i", op)},
             CASE WHEN i % 10 = 0 THEN 'volume.backup' ELSE 'unit.start' END, 'system',
             CASE WHEN i % 50 = 0 THEN 'failed' ELSE 'done' END, s.value,
             'vol_' || printf('%026d', i % 40),
             json_object('input', json_object('kind', 'scheduled',
               'volumeId', 'vol_' || printf('%026d', i % 40), 'note', ?)),
             ? - i * ${Math.floor(YEAR / OPERATIONS)}, ? - i * ${Math.floor(YEAR / OPERATIONS)} + 5000
           FROM n JOIN json_each(?) s ON s.key = i % ${scopes.length}`,
          [padding, now, now, scopesJson],
        );
        const special = (id: string, scope: string, state: string, finished: number | null) =>
          Effect.flatMap(
            inputJson,
            (input) => sql`
              INSERT INTO operation
                (id, kind, actor, state, scope, input_json, created_at, finished_at)
              VALUES (${id}, 'unit.start', 'system', ${state}, ${scope}, ${input}, ${old},
                ${finished})
            `,
          );
        yield* special(locked, Access.unitScope(units[0] ?? quiet), "done", old + 5000);
        yield* special(waiting, Access.unitScope(units[2] ?? quiet), "needs_attention", null);
        const quietInput = yield* inputJson;
        for (const [k, id] of quietOps.entries()) {
          yield* sql`
            INSERT INTO operation
              (id, kind, actor, state, scope, input_json, created_at, finished_at)
            VALUES (${id}, 'unit.start', 'system', 'done', ${Access.unitScope(quiet)},
              ${quietInput}, ${old + k}, ${old + k + 5000})
          `;
        }
        yield* sql`
          INSERT INTO operation_step (operation_id, idx, tag, state, checkpoint_json, attempts)
          SELECT o.id, s.value, 'step', 'done', json_object('input', ${padding}), 1
          FROM operation o, json_each('[0]') s
        `;
        yield* sql`
          INSERT INTO operation_lock (resource_key, operation_id, acquired_at)
          VALUES (${Access.unitScope(units[0] ?? quiet)}, ${locked}, ${old})
        `;
        yield* sql.unsafe(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40)
           INSERT INTO session (id, person_id, secret_hash, created_at, last_seen_at, expires_at)
           SELECT ${idSql("ses", "i", ses)}, ?, 'h' || i, ?, ?,
             CASE WHEN i % 2 = 0 THEN ? ELSE ? END FROM n`,
          [personId, old, old, now - 60 * DAY, now + DAY],
        );
        yield* sql.unsafe(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40)
           INSERT INTO invite (id, organisation_id, role_id, scope, code_hash,
             created_by_person_id, created_at, expires_at)
           SELECT ${idSql("inv", "i", inv)}, ?, ?, ?, 'c' || i, ?, ?,
             CASE WHEN i % 2 = 0 THEN ? ELSE ? END FROM n`,
          [org, role?.id ?? "", Access.orgScope(org), personId, old, now - 60 * DAY, now + DAY],
        );
        // Two years of History, filed at every depth.
        yield* sql.unsafe(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${HISTORY})
           INSERT INTO history_entry (id, at, organisation_id, project_id, unit_id, actor, verb,
             detail_json)
           SELECT ${idSql("aud", "i", aud)}, ? - i * ${Math.floor((2 * YEAR) / HISTORY)},
             CASE WHEN i % 4 = 0 THEN NULL ELSE ? END,
             CASE WHEN i % 4 IN (2, 3) THEN ? END,
             CASE WHEN i % 4 = 3 THEN json_extract(?, '$[' || (i % ${UNITS}) || ']') END,
             'system', 'unit.started', json_object('note', ?)
           FROM n`,
          [now, org, project, unitsJson, padding],
        );
        // A year of runs, and the three no rule may take.
        yield* sql.unsafe(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${RUNS})
           INSERT INTO run (id, unit_id, container_id, generation, started_at, engine_started_at,
             exited_at, exit_code, cause)
           SELECT ${idSql("run", "i", run)}, json_extract(?, '$[' || (i % ${UNITS}) || ']'),
             'c' || i, i, ? - i * ${Math.floor(YEAR / RUNS)}, CAST(? - i * ${Math.floor(YEAR / RUNS)} AS TEXT),
             ? - i * ${Math.floor(YEAR / RUNS)} + 3600000, 0, 'manual stop'
           FROM n`,
          [unitsJson, now, now, now],
        );
        const oldRun = (id: string, unit: Ids.UnitId, exited: number | null) => sql`
          INSERT INTO run (id, unit_id, container_id, generation, started_at, engine_started_at,
            exited_at)
          VALUES (${id}, ${unit}, ${`c-${id}`}, 0, ${old - DAY}, ${String(old - DAY)}, ${exited})
        `;
        yield* oldRun(openRun, units[0] ?? quiet, null);
        yield* oldRun(shownRun, units[1] ?? quiet, old);
        yield* oldRun(quietRun, quiet, old);
        yield* sql`UPDATE unit SET observed_run_id = ${shownRun} WHERE id = ${units[1] ?? quiet}`;
        yield* sql.unsafe(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60)
           INSERT INTO stop_intent (unit_id, container_id, reason, recorded_at, ended_at)
           SELECT json_extract(?, '$[' || (i % ${UNITS}) || ']'), 'c' || i, 'planned stop', ?,
             CASE WHEN i % 3 = 0 THEN NULL WHEN i % 3 = 1 THEN ? ELSE ? END FROM n`,
          [unitsJson, old, now - 60 * DAY, now - DAY],
        );
        // Alerts: a third still open, a third resolved long ago, a third resolved yesterday.
        yield* sql.unsafe(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60)
           INSERT INTO alert (id, kind, severity, scope, subject, summary, raised_at,
             last_raised_at, resolved_at)
           SELECT ${idSql("alr", "i", alr)}, 'backup_failed', 'warning', ?, 'volume:' || i, 's',
             ?, ?, CASE WHEN i % 3 = 0 THEN NULL WHEN i % 3 = 1 THEN ? ELSE ? END FROM n`,
          [Access.projectScope(project), old, old, now - 120 * DAY, now - DAY],
        );
        return { result: undefined };
      }),
    ),
  );
  return {
    now,
    project,
    units,
    quiet,
    kept: [locked, waiting, quietOps[2] ?? "", openRun, shownRun, quietRun],
    gone: [quietOps[0] ?? "", quietOps[1] ?? ""],
  } satisfies Seeded;
});

/** Every statement `effect` runs, as compiled. */
const capturing = Effect.fn("RetentionTest.capturing")(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  const seen = yield* Ref.make<ReadonlyArray<readonly [string, ReadonlyArray<unknown>]>>([]);
  const transformer: Statement.Transformer = (self) =>
    Effect.as(
      Ref.update(seen, (all) => [...all, self.compile()]),
      self,
    );
  const value = yield* effect.pipe(
    Effect.provideService(Statement.CurrentTransformer, transformer),
  );
  const statements = yield* Ref.get(seen);
  return { value, statements };
});

const GROWING = /\b(operation|operation_step|history_entry|run|backup)\b/u;
/** Tables whose size follows what the node holds, never how long it ran: a scan of one is fine. */
const SMALL = new Set([
  "unit",
  "u",
  "project",
  "j",
  "organisation",
  "person",
  "token",
  "volume",
  "v",
  "backup_policy",
  "volume_allocation",
  "a",
]);

/** The plan lines of every statement `effect` ran against a growing table. */
const plansOf = Effect.fn("RetentionTest.plansOf")(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  const { value, statements } = yield* capturing(effect);
  // Bun's cached EXPLAIN statements pin the next WAL snapshot until SQLite finalizes them.
  const { filename } = yield* WriteDb;
  const sql = yield* SqliteClient.make({ filename, readonly: true });
  const lines: Array<string> = [];
  for (const [query, params] of statements) {
    if (!GROWING.test(query)) continue;
    const plan = yield* sql.unsafe(`EXPLAIN QUERY PLAN ${query}`, params).pipe(Rows.all(PlanRow));
    lines.push(...Arr.map(plan, (row) => row.detail));
  }
  return { value, lines };
}, Effect.scoped);

/** A full scan of a table that grows with time: what makes a page cost more every day. */
const fullScans = (lines: ReadonlyArray<string>) =>
  Arr.filter(lines, (line) => {
    const scanned = /^SCAN (\S+)/u.exec(line)?.[1];
    return (
      scanned !== undefined &&
      !line.includes("VIRTUAL TABLE") &&
      scanned !== "CONSTANT" &&
      !SMALL.has(scanned)
    );
  });

const layers = Layer.mergeAll(
  OperationQueries.layer,
  HistoryQueries.layer,
  RunHistory.layer,
  BackupScheduler.layer(),
  Retention.layer({ volumesDir: "/srv/alloco/volumes" }),
);

/** Where the env-gated timing report goes, if anywhere. */
const reportPath = Config.option(Config.String("ALLOCO_GROWTH_REPORT"));

layer(TestStore.platform, { buildPerTest: true })("retention over a year", (it) => {
  describe("a node left alone for a year", () => {
    it.effect(
      "pages through indexes, schedules in constant time, and keeps exactly the table",
      () =>
        // A year of activity up to 2027-01-01T00:00:00Z. The clock is set before the node boots:
        // a jump under a running node replays every periodic pass in between.
        Effect.andThen(
          TestClock.setTime(1_798_761_600_000),
          TestLifecycle.bare(
            Effect.gen(function* () {
              const { admin, org } = yield* bootstrapped;
              const path = yield* reportPath;
              const year = Option.isSome(path) ? BUSY : HUNDREDTH;
              const seeded = yield* seed(org, year);
              const operations = yield* OperationQueries.OperationQueries;
              const history = yield* HistoryQueries.HistoryQueries;
              const runs = yield* RunHistory.RunHistory;
              const scheduler = yield* BackupScheduler.BackupScheduler;
              const retention = yield* Retention.Retention;
              const unit = seeded.units[3] ?? seeded.quiet;
              const unitScope = Access.unitScope(unit);
              const seededOperations = yield* count("SELECT count(*) AS count FROM operation");
              assert.isAtLeast(seededOperations, year.operations);

              // Every list, first page and the next, scoped and not: no full scan of what grows.
              const page = <A, E>(list: Effect.Effect<A, E>) =>
                list.pipe(Effect.asVoid, Effect.orDie);
              const pages = [
                page(operations.list(admin, { limit: 25 })),
                page(operations.list(admin, { scope: Access.orgScope(org), limit: 25 })),
                page(operations.list(admin, { scope: unitScope, state: "failed", limit: 25 })),
                page(history.list(admin, { scope: Access.orgScope(org), limit: 25 })),
                page(history.list(admin, { scope: unitScope, limit: 25 })),
                page(history.list(admin, { scope: "node", limit: 25 })),
                page(runs.list(admin, unit, { limit: 25 })),
              ];
              for (const page of pages) {
                const { lines } = yield* plansOf(page);
                assert.isNotEmpty(lines);
                assert.deepStrictEqual(fullScans(lines), [], lines.join("\n"));
              }
              const first = yield* operations.list(admin, { scope: unitScope, limit: 25 });
              const expected = yield* ReadDb.use((readDb) =>
                readDb.read(
                  ReadSql.use((sql) =>
                    sql`
                  SELECT id FROM operation WHERE scope = ${unitScope}
                  ORDER BY created_at DESC, id DESC LIMIT 50
                `.pipe(Rows.all(IdRow)),
                  ),
                ),
              );
              assert.deepStrictEqual(
                Arr.map(first.value.items, (item) => item.id),
                Arr.map(Arr.take(expected, 25), (row) => row.id),
              );
              const second = yield* plansOf(
                operations.list(admin, {
                  scope: unitScope,
                  before: first.value.nextBefore ?? undefined,
                  limit: 25,
                }),
              );
              assert.deepStrictEqual(fullScans(second.lines), []);
              assert.deepStrictEqual(
                Arr.map(second.value.value.items, (item) => item.id),
                Arr.map(Arr.drop(expected, 25), (row) => row.id),
              );
              const nextHistory = yield* history.list(admin, { scope: unitScope, limit: 25 });
              const { lines: historyCursor } = yield* plansOf(
                history.list(admin, {
                  scope: unitScope,
                  before: nextHistory.value.nextBefore ?? undefined,
                  limit: 25,
                }),
              );
              assert.deepStrictEqual(fullScans(historyCursor), []);

              // The scheduler reads each volume's last backup and last failure through an index.
              const { lines: scheduling } = yield* plansOf(scheduler.tickOnce);
              assert.deepStrictEqual(fullScans(scheduling), [], scheduling.join("\n"));
              assert.isTrue(
                Arr.some(scheduling, (line) =>
                  line.includes("USING INDEX operation_failed_scheduled_backup"),
                ),
                scheduling.join("\n"),
              );

              // What the table keeps, counted independently of how retention finds it.
              const cutoff = (days: number) => seeded.now - days * DAY;
              const expectOperations = yield* count(
                `SELECT count(*) AS count FROM operation o
             WHERE o.finished_at IS NULL OR o.finished_at >= ?
               OR o.id IN (SELECT operation_id FROM operation_lock)
               OR o.id IN (SELECT id FROM (SELECT id, row_number() OVER (
                 PARTITION BY scope ORDER BY created_at DESC, id DESC) AS rank FROM operation)
                 WHERE rank = 1)`,
                [cutoff(30)],
              );
              const expectHistory = yield* count(
                "SELECT count(*) AS count FROM history_entry WHERE at >= ?",
                [cutoff(365)],
              );
              const expectRuns = yield* count(
                `SELECT count(*) AS count FROM run r
             WHERE r.exited_at IS NULL OR r.exited_at >= ?
               OR r.id IN (SELECT observed_run_id FROM unit WHERE observed_run_id IS NOT NULL)
               OR r.id IN (SELECT id FROM (SELECT id, row_number() OVER (
                 PARTITION BY unit_id ORDER BY started_at DESC, id DESC) AS rank FROM run)
                 WHERE rank = 1)`,
                [cutoff(90)],
              );
              const lapsed = (table: string) =>
                count(`SELECT count(*) AS count FROM ${table} WHERE expires_at >= ?`, [cutoff(30)]);
              const expectSessions = yield* lapsed("session");
              const expectInvites = yield* lapsed("invite");
              const expectStops = yield* count(
                "SELECT count(*) AS count FROM stop_intent WHERE ended_at IS NULL OR ended_at >= ?",
                [cutoff(30)],
              );
              const expectAlerts = yield* count(
                "SELECT count(*) AS count FROM alert WHERE resolved_at IS NULL OR resolved_at >= ?",
                [cutoff(90)],
              );
              assert.strictEqual(expectAlerts, 40);
              const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                effect.pipe(
                  Effect.timed,
                  TestClock.withLive,
                  Effect.map(([took]) => Duration.toMillis(took).toFixed(1)),
                );
              const timings = (label: string) =>
                Option.isNone(path)
                  ? Effect.succeed([])
                  : Effect.gen(function* () {
                      const orgPage = yield* timed(
                        operations.list(admin, { scope: Access.orgScope(org), limit: 25 }),
                      );
                      const allPage = yield* timed(operations.list(admin, { limit: 25 }));
                      const historyPage = yield* timed(
                        history.list(admin, { scope: Access.orgScope(org), limit: 25 }),
                      );
                      const runsPage = yield* timed(runs.list(admin, unit, { limit: 25 }));
                      const tick = yield* timed(scheduler.tickOnce);
                      return [
                        `${label}: operations page (org) ms=${orgPage} (node admin, all) ms=${allPage}`,
                        `${label}: history page (org) ms=${historyPage} runs page ms=${runsPage}`,
                        `${label}: scheduler tick ms=${tick}`,
                      ];
                    });
              const beforePass = yield* timings("before pass");
              const pageBytes = yield* count(
                "SELECT page_count * page_size AS count FROM pragma_page_count(), pragma_page_size()",
              );

              // A writer beside the pass waits at most one batch.
              const commits = yield* CommitCoordinator;
              const worstWait = yield* Ref.make(0);
              const touch = WriteSql.use((sql) =>
                Effect.as(sql`UPDATE installation SET updated_at = updated_at`, {
                  result: undefined,
                }),
              );
              const writer = yield* commits.commit(touch).pipe(
                Effect.timed,
                Effect.flatMap(([took]) =>
                  Ref.update(worstWait, (worst) => Math.max(worst, Duration.toMillis(took))),
                ),
                Effect.andThen(Effect.sleep("5 millis")),
                Effect.forever,
                TestClock.withLive,
                Effect.forkChild,
              );
              // Retention reads the test clock; only the stopwatch around it is real.
              const liveNow = TestClock.withLive(Clock.currentTimeMillis);
              const passStarted = yield* liveNow;
              const report = yield* retention.pass;
              const passMillis = (yield* liveNow) - passStarted;
              yield* Fiber.interrupt(writer);

              yield* expectCount("SELECT count(*) AS count FROM operation", [], expectOperations);
              yield* expectCount(
                "SELECT count(*) AS count FROM operation_step WHERE operation_id NOT IN (SELECT id FROM operation)",
                [],
                0,
              );
              yield* expectCount("SELECT count(*) AS count FROM history_entry", [], expectHistory);
              yield* expectCount("SELECT count(*) AS count FROM run", [], expectRuns);
              yield* expectCount("SELECT count(*) AS count FROM session", [], expectSessions);
              yield* expectCount("SELECT count(*) AS count FROM invite", [], expectInvites);
              yield* expectCount("SELECT count(*) AS count FROM stop_intent", [], expectStops);
              yield* expectCount("SELECT count(*) AS count FROM alert", [], expectAlerts);
              for (const id of seeded.kept) {
                yield* expectCount(
                  `SELECT (SELECT count(*) FROM operation WHERE id = ?1)
                   + (SELECT count(*) FROM run WHERE id = ?1) AS count`,
                  [id],
                  1,
                  `${id} is one no rule may take`,
                );
              }
              for (const id of seeded.gone) {
                yield* expectCount("SELECT count(*) AS count FROM operation WHERE id = ?", [id], 0);
              }

              // The freed pages went back to the file system, and the next pass finds nothing.
              yield* expectCount("SELECT auto_vacuum AS count FROM pragma_auto_vacuum()", [], 2);
              yield* expectCount(
                "SELECT freelist_count AS count FROM pragma_freelist_count()",
                [],
                0,
              );
              const prunedBytes = yield* count(
                "SELECT page_count * page_size AS count FROM pragma_page_count(), pragma_page_size()",
              );
              assert.isBelow(prunedBytes, pageBytes / 2);
              const again = yield* retention.pass;
              assert.strictEqual(again.removed["operation"], 0);
              assert.strictEqual(again.removed["history_entry"], 0);
              // Only this seed has a finished operation hold a lock; alloco never commits one.
              yield* commits.commit(
                WriteSql.use((sql) =>
                  Effect.as(
                    sql`
                      DELETE FROM operation_lock WHERE operation_id IN
                        (SELECT id FROM operation WHERE finished_at IS NOT NULL)
                    `,
                    { result: undefined },
                  ),
                ),
              );

              if (Option.isSome(path)) {
                const fs = yield* FileSystem.FileSystem;
                const worst = yield* Ref.get(worstWait);
                const afterPass = yield* timings("after pass");
                const lines = [
                  `operations=${year.operations} history=${year.history} runs=${year.runs}`,
                  ...beforePass,
                  `db bytes before pass=${pageBytes} after pass=${prunedBytes}`,
                  `pass ms=${passMillis} vacuumed pages=${report.vacuumedPages}`,
                  `removed ${Object.entries(report.removed)
                    .map(([rule, n]) => `${rule}=${n}`)
                    .join(" ")}`,
                  `worst writer wait during pass ms=${worst.toFixed(1)}`,
                  ...afterPass,
                ];
                yield* fs.writeFileString(path.value, `${lines.join("\n")}\n`);
              }
            }).pipe(Effect.provide(layers)),
          ),
        ),
    );
  });

  describe("the rule table", () => {
    it.effect("names a rule for every table, or why the table cannot outgrow the node", () =>
      TestLifecycle.world(() =>
        Effect.gen(function* () {
          // Rows a person or the node configures: they grow with what the node holds, not with time.
          const configured = new Set([
            "installation",
            "bootstrap_token",
            "person",
            "organisation",
            "port_range",
            "role",
            "membership",
            "token",
            "token_grant",
            "project",
            "recipe",
            "recipe_revision",
            // At most one per revision, written only by the migration that rewrote it.
            "recipe_revision_rewrite",
            "unit",
            "unit_dependency",
            "unit_port",
            // At most the current and the previous source of a server.
            "unit_source",
            "port_claim",
            "domain_claim",
            // One row per path a domain routes to another port, gone with the domain or the port.
            "domain_route",
            // One row per zone an organisation proved, and one per organisation a node admin approved domains for.
            "domain_zone",
            "domain_approval",
            // One row per record kept at Cloudflare for a domain, gone with it.
            "dns_record",
            "effective_spec",
            "backup_policy",
            "volume",
            "volume_allocation",
            "mount",
            // One row per mod file Alloco installed in a volume, gone with the volume or the mod.
            "mod_source",
            // What people pinned, gone with the project or server.
            "pin",
            "managed_file",
            "key_patch",
            "variable",
            "operation_lock",
            "share",
            "integration",
            // One row per Discord webhook and alert it posted, gone with either.
            "discord_message",
            "effect_sql_migrations",
            // One row per kind of finding a loop reports, replaced in place.
            "health_finding",
            // One row per address or hostname, gone once Caddy is read back without it.
            "gateway_fence",
            // At most one per place a server managed a secret file, gone once it is redacted.
            "file_redaction",
          ]);
          // Bounded where they are written, as `RULES` lists.
          const boundedByWriter = new Set([
            "metric_rollup",
            "backup",
            "build",
            // At most 32 per build, gone with it.
            "build_arg",
            "build_quota",
            "upload",
            "secret_version",
          ]);
          const tables = yield* ReadDb.use((readDb) =>
            readDb.read(
              ReadSql.use((sql) =>
                sql`
                  SELECT name AS id FROM sqlite_schema
                  WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
                `.pipe(Rows.all(IdRow)),
              ),
            ),
          );
          const unruled = Arr.filter(
            Arr.map(tables, (table) => table.id),
            (table) =>
              !configured.has(table) &&
              !boundedByWriter.has(table) &&
              !Retention.PRUNED_TABLES.includes(table),
          );
          assert.deepStrictEqual(unruled, [], "a new table that grows with time needs a rule");
          for (const rule of Retention.RULES) {
            assert.isNotEmpty(rule.keep);
            assert.isNotEmpty(rule.why);
          }
        }),
      ),
    );

    it.effect("expires failed backups and sweeps scratch no unfinished operation names", () =>
      // Set before the node boots, as above: a jump under a running node replays every pass.
      Effect.andThen(
        TestClock.setTime(100 * DAY),
        TestLifecycle.world(({ org }) =>
          Effect.gen(function* () {
            const project = yield* TestAccess.project(org, "kept");
            const volume = yield* TestAccess.volume(project, "gone", []);
            const host = yield* FakeHostControl;
            const commits = yield* CommitCoordinator;
            const backup = (state: string, kind: string, at: number) =>
              Effect.flatMap(Ids.make("bak"), (id) =>
                commits.commit(
                  WriteSql.use((sql) =>
                    Effect.as(
                      sql`
                      INSERT INTO backup (id, project_id, volume_id, volume_name,
                        destination_json, kind, format, object_key, state, size_bytes, sha256,
                        created_at, finished_at)
                      VALUES (${id}, ${project}, ${volume}, 'gone', '{"kind":"local"}', ${kind}, 'tar',
                        ${`gone/${id}.tar`}, ${state}, ${state === "done" ? 1 : null},
                        ${state === "done" ? "0" : null}, ${at}, ${at})
                    `,
                      { result: id },
                    ),
                  ),
                ),
              );
            const expired = yield* backup("failed", "scheduled", 60 * DAY);
            const recent = yield* backup("failed", "manual", 90 * DAY);
            const manual = yield* backup("done", "manual", DAY);
            const running = yield* Ids.make("op");
            const nodeInput = yield* toJson({ input: {} });
            yield* commits.commit(
              WriteSql.use((sql) =>
                Effect.as(
                  sql`
                  INSERT INTO operation (id, kind, actor, state, scope, input_json, created_at)
                  VALUES (${running}, 'volume.restore', 'system', 'running', 'node',
                    ${nodeInput}, ${99 * DAY})
                `,
                  { result: undefined },
                ),
              ),
            );
            const scratch = "/srv/alloco/volumes/.scratch";
            yield* host.addDirectory(scratch);
            yield* host.addDirectory(`${scratch}/${running}`);
            const stuck = `${scratch}/bak_0000000000000000000000000!`;
            yield* host.addDirectory(stuck);
            yield* host.failRemovals(stuck, "EIO");
            yield* host.addDirectory(`${scratch}/bak_00000000000000000000000000`);

            const retention = yield* Retention.Retention;
            const report = yield* retention.pass;
            assert.strictEqual(report.removed["failed_backups"], 1);
            assert.strictEqual(report.removed["scratch"], 1);
            const left = yield* ReadDb.use((readDb) =>
              readDb.read(
                ReadSql.use((sql) =>
                  sql`SELECT id FROM backup ORDER BY created_at`.pipe(Rows.all(IdRow)),
                ),
              ),
            );
            assert.deepStrictEqual(
              Arr.map(left, (row) => row.id),
              [manual, recent],
            );
            assert.notInclude(
              Arr.map(left, (row) => row.id),
              expired,
            );
            const realHost = yield* Host;
            const listing = yield* realHost.listDir(scratch, "", { limit: 10 });
            assert.deepStrictEqual(
              listing._tag === "listed" ? Arr.map(listing.entries, (entry) => entry.name) : [],
              ["bak_0000000000000000000000000!", running],
            );
          }).pipe(Effect.provide(Retention.layer({ volumesDir: "/srv/alloco/volumes" }))),
        ),
      ),
    );
    it.effect(
      "keeps the newest resolved alerts up to a count, however recent, and every open one",
      () =>
        TestLifecycle.world(({ org }) =>
          Effect.gen(function* () {
            const project = yield* TestAccess.project(org, "flapping");
            const retention = yield* Retention.Retention;
            const commits = yield* CommitCoordinator;
            const now = yield* Clock.currentTimeMillis;
            const over = 30;
            const tail = yield* Ids.make("alr");
            // A condition that flapped all week: each a few minutes apart, all within the window.
            yield* commits.commit(
              WriteSql.use((sql) =>
                Effect.as(
                  sql.unsafe(
                    `WITH RECURSIVE n(i) AS (
                     SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${Retention.ALERTS_KEPT + over}
                   )
                   INSERT INTO alert (id, kind, severity, scope, subject, summary, raised_at,
                     last_raised_at, resolved_at)
                   SELECT ${idSql("alr", "i", tail)}, 'crash_loop_halted', 'critical', ?,
                     'unit:' || i, 's', ? + i * 60000, ? + i * 60000,
                     CASE WHEN i <= 5 THEN NULL ELSE ? + i * 60000 END FROM n`,
                    [Access.projectScope(project), now - 30 * DAY, now - 30 * DAY, now - 30 * DAY],
                  ),
                  { result: undefined },
                ),
              ),
            );
            const report = yield* retention.pass;
            assert.strictEqual(report.removed["alert"], over - 5);
            const left = yield* TestAccess.select`
            SELECT count(*), sum(resolved_at IS NULL), min(id) FILTER (WHERE resolved_at IS NOT NULL)
            FROM alert
          `;
            assert.deepStrictEqual(left, [
              [Retention.ALERTS_KEPT + 5, 5, fixedId("alr", over + 1, tail)],
            ]);
          }).pipe(Effect.provide(Retention.layer({ volumesDir: "/srv/alloco/volumes" }))),
        ),
    );

    it.effect("removes a volume's cut-off temporaries once no write can be filling them", () =>
      TestLifecycle.world(({ admin, org }) =>
        Effect.gen(function* () {
          const commits = yield* CommitCoordinator;
          yield* commits.commit(
            WriteSql.use((sql) =>
              Effect.as(
                sql`UPDATE organisation SET budget_disk_bytes = ${1 << 30} WHERE id = ${org}`,
                { result: undefined },
              ),
            ),
          );
          const project = yield* TestAccess.project(org, "kept");
          const volumes = yield* Volumes;
          const volume = yield* volumes.create(admin, project, {
            name: "world",
            capBytes: 64 * 1024 * 1024,
            ownerUid: 1000,
            ownerGid: 1000,
          });
          const directory = yield* TestLifecycle.holds(volume.id, 0);
          const host = yield* FakeHostControl;
          for (const name of [".alloco-0a1b2c.tmp", ".alloco-pack-00ff.tmp", "keep.tmp"]) {
            yield* host.addFile(`${directory}/${name}`, new Uint8Array(8));
          }
          yield* host.addDirectory(`${directory}/.alloco-extract-op_x`);
          const writes = yield* VolumeWrites;
          const saving = yield* Deferred.make<void>();
          const saved = yield* Deferred.make<void>();
          const save = yield* Effect.forkChild(
            writes.serialize(
              volume.id,
              Deferred.succeed(saving, undefined).pipe(Effect.andThen(Deferred.await(saved))),
            ),
          );
          yield* Deferred.await(saving);
          const retention = yield* Retention.Retention;
          const passing = yield* Effect.forkChild(retention.pass);
          yield* Effect.yieldNow;
          const during = yield* host.entry(`${directory}/.alloco-0a1b2c.tmp`);
          assert.isDefined(during, "a temporary went while a save held the volume");
          yield* Deferred.succeed(saved, undefined);
          yield* Fiber.join(save);
          const report = yield* Fiber.join(passing);
          assert.strictEqual(report.removed["volume_temporaries"], 2);
          const realHost = yield* Host;
          const listing = yield* realHost.listDir(directory, "", { limit: 10 });
          assert.deepStrictEqual(
            listing._tag === "listed" ? Arr.map(listing.entries, (entry) => entry.name) : [],
            [".alloco-extract-op_x", "keep.tmp"],
          );
        }).pipe(Effect.provide(Retention.layer({ volumesDir: "/srv/alloco/volumes" }))),
      ),
    );
  });
});
