/**
 * Scheduled backup runner and housekeeping loop.
 *
 * Submits a scheduled backup for each prepared volume whose last backup is older than its
 * policy's shortest kept tier interval (skipping busy volumes and cooling down failed ones for
 * `RETRY_AFTER` so an unreachable destination does not repeatedly pause writers). A pass submits
 * only as many as can copy now, the oldest due first: a backup that waits would keep its servers
 * locked. After a boot it submits nothing until the servers that boot starts are through their
 * start queue, for `STARTS_WAIT` at most, and later nothing for a volume whose server is still
 * starting. Only scheduled backups wait: one a person asks for is never held.
 *
 * Age is the max of monotonic elapsed time since first observation and wall-clock elapsed time:
 * monotonic time prevents backward wall-clock jumps from stalling backups, while wall-clock time
 * survives VM suspension (where the monotonic clock freezes).
 *
 * Each pass also finishes pending deletions, reconciles archive inventory, and reports to Node
 * Health the volumes that are overdue (`OVERDUE_INTERVALS`), follow a policy that schedules
 * nothing, or are mounted without a policy. Hanging parts time out without stopping the loop.
 */
import { Backups as Wire, Catalog, Ids } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Struct from "effect/Struct";

import * as HealthVolumes from "#storage/HealthVolumes.ts";
import { startingUntil } from "#storage/VolumeRows.ts";
import { type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import type { StoreFailure } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as BackupHealth from "./BackupHealth.ts";
import { Backups } from "./BackupService.ts";
import { COPIES_AT_ONCE } from "./CopyStep.ts";

const HOUR = 60 * 60 * 1000;

type ScheduledTier = (typeof Wire.SCHEDULING_TIERS)[number];

const INTERVALS: Readonly<Record<ScheduledTier, number>> = {
  hourly: HOUR,
  daily: 24 * HOUR,
  weekly: 7 * 24 * HOUR,
  monthly: 30 * 24 * HOUR,
};

const TICK = Duration.minutes(1);
const RETRY_AFTER = 15 * 60 * 1000;
const PASS_TIMEOUT = Duration.minutes(5);
/** Interval between destination inventory listings (each listing costs paginated S3 requests). */
const CHECK_EVERY = HOUR;
const OVERDUE_INTERVALS = 2;
/**
 * How long scheduled backups wait for a boot's starts, from the first pass that found them
 * pending. Half the shortest interval a policy can ask for: a start that never ends costs a volume
 * half an interval at worst, which alone never makes it overdue (`OVERDUE_INTERVALS`).
 */
const STARTS_WAIT = INTERVALS.hourly / 2;
/** Re-write interval for unchanged Node Health findings so they do not go stale. */
const REFRESH_EVERY = 15 * 60 * 1000;

const Candidate = Schema.Struct({
  volume_id: Ids.VolumeId,
  volume_name: Schema.String,
  tiers_json: Schema.fromJsonString(Wire.BackupTiers),
  last_id: Schema.NullOr(Ids.BackupId),
  last_at: Schema.NullOr(Schema.Int),
  done_id: Schema.NullOr(Ids.BackupId),
  done_at: Schema.NullOr(Schema.Int),
  /** Its last scheduled backup to fail, by when it was submitted: the clock may have gone back. */
  failed_id: Schema.NullOr(Ids.OperationId),
  failed_at: Schema.NullOr(Schema.Int),
  failed_error: Schema.NullOr(Schema.String),
  /** Its last scheduled backup has not ended: until `store` begins, no backup row says so. */
  underway: Schema.Literals([0, 1]),
  /** Until when a server that writes to it may still be starting, if one is. */
  starting_until: Schema.NullOr(Schema.Int),
});
type Candidate = typeof Candidate.Type;

const Unprotected = Schema.Struct({ id: Ids.VolumeId });

const encodeCheck = Schema.encodeEffect(Schema.fromJsonString(Catalog.NodeHealthCheck));

const intervalOf = (tiers: Wire.BackupTiers): Option.Option<number> =>
  Arr.reduce(
    Arr.filter(Record.toEntries(INTERVALS), ([tier]) => (tiers[tier] ?? 0) > 0),
    Option.none<number>(),
    (shortest, [, every]) =>
      Option.some(
        Option.match(shortest, { onNone: () => every, onSome: (at) => Math.min(at, every) }),
      ),
  );

const agoOf = (millis: number) =>
  millis < 2 * INTERVALS.daily
    ? `${Math.floor(millis / HOUR)} hours ago`
    : `${Math.floor(millis / INTERVALS.daily)} days ago`;

interface Now {
  /** Epoch ms; used only for timestamps written before this process started or across VM sleep. */
  readonly wall: number;
  readonly mono: number;
}

const now = Effect.zipWith(Clock.currentTimeMillis, Clock.monotonicTimeNanos, (wall, nanos) => ({
  wall,
  mono: Number(nanos / 1_000_000n),
}));

/** Tracks hybrid monotonic + wall-clock age per key (clamping future timestamps to now). */
const ages = () => {
  const seen = new Map<string, { readonly key: string; readonly at: number }>();
  return (slot: string, key: string, at: number, current: Now) => {
    const wall = Math.max(0, current.wall - at);
    const known = seen.get(slot);
    if (known?.key === key) return Math.max(current.mono - known.at, wall);
    seen.set(slot, { key, at: current.mono - wall });
    return wall;
  };
};

interface Shape {
  /** Runs one pass per minute until the scope closes. */
  readonly start: Effect.Effect<void, never, Scope.Scope>;
  /** Runs a single scheduling pass and returns volumes submitted for backup (empty while `held`). */
  readonly tickOnce: Effect.Effect<ReadonlyArray<Ids.VolumeId>, StoreFailure | CommitFailure>;
}

export interface Options {
  /**
   * Whether this pass submits nothing: an update still in its health window, whose rollback
   * would bring back a store naming backups a scheduled one pruned meanwhile.
   */
  readonly held?: Effect.Effect<boolean> | undefined;
  /**
   * Whether the servers this boot starts are still starting: a backup pauses its volume's
   * writers, so the overdue ones wait until the node is up, or `STARTS_WAIT` at most.
   */
  readonly starting?: Effect.Effect<boolean> | undefined;
  /**
   * Whether the engine is ready. Before alloco has recorded its volumes again, a backup could
   * find one missing and refuse it as lost.
   */
  readonly engineReady?: Effect.Effect<boolean> | undefined;
}

export class BackupScheduler extends Context.Service<BackupScheduler, Shape>()(
  "alloco/backups/BackupScheduler",
) {}

const make = Effect.fn("BackupScheduler.make")(function* (options: Options) {
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const backups = yield* Backups;
  const age = ages();
  let checkedAt: number | undefined;
  /** When a pass first found the boot's starts pending. */
  let startsSeenAt: number | undefined;
  const reported = new Map<
    string,
    { readonly said: Omit<Catalog.NodeHealthCheck, "ranAt">; readonly at: number }
  >();

  const ofVolume = (sql: Query, column: string, where: string) =>
    sql`(
      SELECT ${sql.literal(column)} FROM backup b
      WHERE b.volume_id = v.id AND b.kind = 'scheduled' AND ${sql.literal(where)}
      ORDER BY b.seq DESC LIMIT 1
    )`;

  /** The prepared volumes that follow a policy. */
  const candidates = readDb.read(
    ReadSql.use((sql) =>
      sql`
      SELECT v.id AS volume_id, v.name AS volume_name, p.tiers_json,
        ${ofVolume(sql, "b.id", "b.state IN ('running', 'done')")} AS last_id,
        ${ofVolume(sql, "b.created_at", "b.state IN ('running', 'done')")} AS last_at,
        ${ofVolume(sql, "b.id", "b.state = 'done'")} AS done_id,
        ${ofVolume(sql, "b.created_at", "b.state = 'done'")} AS done_at,
        f.id AS failed_id, coalesce(f.finished_at, f.created_at) AS failed_at,
        f.error AS failed_error,
        EXISTS (
          SELECT 1 FROM operation o
          WHERE o.kind = 'volume.backup' AND o.state = 'running' AND o.finished_at IS NULL
            AND o.actor = 'system' AND o.volume_id = v.id
        ) AS underway,
        ${startingUntil(sql, sql.literal("v.id"))} AS starting_until
      FROM volume v
      JOIN project j ON j.id = v.project_id AND j.deleted_at IS NULL
      JOIN backup_policy p ON p.id = v.backup_policy_id AND p.deleted_at IS NULL
      JOIN volume_allocation a ON a.volume_id = v.id AND a.released_at IS NULL
      LEFT JOIN operation f ON f.rowid = (
        -- The scheduler is the only system actor that submits backups.
        SELECT max(o.rowid) FROM operation o
        WHERE o.kind = 'volume.backup' AND o.state = 'failed' AND o.actor = 'system'
          AND o.volume_id = v.id
      )
      WHERE v.deleted_at IS NULL AND v.interrupted_write IS NULL AND v.backup_policy_id IS NOT NULL
        AND json_extract(a.preparation_json, '$.engineVolume') IS NOT NULL
        AND json_extract(a.preparation_json, '$.seed') IS NOT 'started'
        AND json_extract(a.preparation_json, '$.handOver') = 1
        AND json_extract(a.preparation_json, '$.permissions') IS NOT NULL
      ORDER BY v.id
    `.pipe(Rows.all(Candidate)),
    ),
  );

  /** Prepared volumes a server mounts, which no one gave a policy or marked as not needing one. */
  const unprotected = readDb.read(
    ReadSql.use((sql) =>
      sql`
      SELECT v.id
      FROM volume v
      JOIN project j ON j.id = v.project_id AND j.deleted_at IS NULL
      JOIN volume_allocation a ON a.volume_id = v.id AND a.released_at IS NULL
      JOIN mount m ON m.volume_id = v.id
      JOIN unit u ON u.id = m.unit_id AND u.deleted_at IS NULL
      WHERE v.deleted_at IS NULL AND v.backup_policy_id IS NULL AND v.backups_not_needed = 0
        AND json_extract(a.preparation_json, '$.engineVolume') IS NOT NULL
      GROUP BY v.id ORDER BY v.name, v.id
    `.pipe(Rows.all(Unprotected)),
    ),
  );

  /** For how long the volume has been due, or due again after a failure; `null` if it is not. */
  const dueFor = (row: Candidate, every: number, current: Now) => {
    const sinceLast =
      row.last_id === null || row.last_at === null
        ? Number.POSITIVE_INFINITY
        : age(`last ${row.volume_id}`, row.last_id, row.last_at, current);
    const sinceFailure =
      row.failed_id === null || row.failed_at === null
        ? Number.POSITIVE_INFINITY
        : age(`failed ${row.volume_id}`, row.failed_id, row.failed_at, current);
    const since = Math.min(sinceLast - every, sinceFailure - Math.min(every, RETRY_AFTER));
    const due = row.underway === 0 && (row.starting_until ?? 0) <= current.wall && since >= 0;
    return due ? since : null;
  };

  const timeWithout = (row: Candidate, current: Now) =>
    row.done_id === null || row.done_at === null
      ? age(`done ${row.volume_id}`, "none", current.wall, current)
      : age(`done ${row.volume_id}`, row.done_id, row.done_at, current);

  /** Persists the Node Health finding on change (announcing) or quietly every `REFRESH_EVERY`. */
  const report = Effect.fn("BackupScheduler.report")(function* (
    finding: Catalog.NodeHealthCheck,
    current: Now,
  ) {
    const said = Struct.omit(finding, ["ranAt"]);
    const before = reported.get(finding.id);
    const changed = before === undefined || !Equal.equals(said, before.said);
    if (!changed && current.mono - before.at < REFRESH_EVERY) return;
    const json = yield* Effect.orDie(encodeCheck(finding));
    yield* commits.commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        yield* sql`
          INSERT INTO health_finding (id, check_json) VALUES (${finding.id}, ${json})
          ON CONFLICT (id) DO UPDATE SET check_json = excluded.check_json
        `;
        return {
          result: undefined,
          events: changed
            ? [
                resourceChanged({
                  scope: "node",
                  resourceId: null,
                  revision: null,
                  kind: "node_health",
                  now: DateTime.toEpochMillis(finding.ranAt),
                }),
              ]
            : [],
        };
      }),
    );
    reported.set(finding.id, { said, at: current.mono });
  });

  /** Backups that hold their servers' locks: once a volume is copied, its backup lets go of them. */
  const copying = readDb.read(
    ReadSql.use((sql) =>
      sql`
        SELECT count(DISTINCT o.id) AS count FROM operation_lock l
        CROSS JOIN operation o ON o.id = l.operation_id
        WHERE o.kind = 'volume.backup' AND o.state = 'running'
      `.pipe(Rows.count),
    ),
  );

  const submit = (volume: Ids.VolumeId) =>
    backups.scheduled(volume).pipe(
      Effect.as(Option.some(volume)),
      Effect.catchTags({
        OperationBusy: (busy) =>
          Effect.as(
            Effect.logInfo("scheduled backup skipped: the volume is busy").pipe(
              Effect.annotateLogs({ volume, locks: busy.locks.join(", ") }),
            ),
            Option.none(),
          ),
        NotFound: () => Effect.succeedNone,
        // What it was planned from changed meanwhile; the next pass looks again.
        Conflict: () => Effect.succeedNone,
      }),
    );

  /** Whether this pass still waits for the boot's starts: never past `STARTS_WAIT`. */
  const awaitingStarts = Effect.fnUntraced(function* (current: Now) {
    if (options.starting === undefined || !(yield* options.starting)) return false;
    const first = startsSeenAt === undefined;
    startsSeenAt ??= current.mono;
    if (current.mono - startsSeenAt < STARTS_WAIT) {
      if (first) yield* Effect.logInfo("scheduled backups held: servers are still starting");
      return true;
    }
    return false;
  });

  const tickOnce: Shape["tickOnce"] = Effect.gen(function* () {
    const rows = yield* candidates;
    const uncovered = yield* unprotected;
    const current = yield* now;
    const paced = Arr.flatMap(rows, (row) =>
      Option.match(intervalOf(row.tiers_json), {
        onNone: () => [],
        onSome: (every) => [{ row, every }],
      }),
    );
    const overdue = Arr.flatMap(paced, ({ row, every }) => {
      const without = timeWithout(row, current);
      if (without < OVERDUE_INTERVALS * every) return [];
      const last =
        row.done_at === null
          ? "No scheduled backup has succeeded yet"
          : `Last scheduled backup ${agoOf(without)}`;
      const failure =
        row.done_at === null || (row.failed_at ?? 0) > row.done_at ? row.failed_error : null;
      return [
        {
          id: row.volume_id,
          note: failure === null ? last : `${last}. The latest one failed: ${failure}`,
          action: "check_backups" as const,
          why: failure === null ? ("late" as const) : ("failed" as const),
        },
      ];
    });
    const choosing = [
      ...Arr.map(
        Arr.filter(rows, (row) => !Wire.schedules(row.tiers_json)),
        ({ volume_id: id }) => ({ id, note: "Its policy has no schedule", why: "never" as const }),
      ),
      ...Arr.map(uncovered, ({ id }) => ({ id, why: "undecided" as const })),
    ];
    const listed = [
      ...overdue,
      ...Arr.map(choosing, (each) => ({ ...each, action: "choose_backup_policy" as const })),
    ];
    const named = listed.length === 0 ? [] : yield* readDb.read(HealthVolumes.describe(listed));
    const those = (reason: "failed" | "late" | "never" | "undecided") =>
      Arr.filterMap(named, ({ why, ...volume }) =>
        why === reason ? Result.succeed(volume) : Result.failVoid,
      );
    const scheduled = {
      paced: paced.length,
      waiting: Arr.flatMap(paced, ({ row }) => (row.done_id === null ? [row.volume_name] : [])),
      failed: those("failed"),
      late: those("late"),
      unscheduled: those("never"),
    };
    yield* report(BackupHealth.scheduledBackups(scheduled, current.wall), current);
    yield* report(BackupHealth.unprotectedVolumes(those("undecided"), current.wall), current);
    if (options.held !== undefined && (yield* options.held)) {
      yield* Effect.logInfo("scheduled backups held: an update is still settling");
      return [];
    }
    if (options.engineReady !== undefined && !(yield* options.engineReady)) {
      yield* Effect.logInfo("scheduled backups held: the engine is not ready");
      return [];
    }
    if (yield* awaitingStarts(current)) return [];
    const due = Arr.sort(
      Arr.flatMap(paced, ({ row, every }) => {
        const since = dueFor(row, every, current);
        return since === null ? [] : [{ volume: row.volume_id, since }];
      }),
      Order.mapInput(Order.flip(Order.Number), ({ since }: { readonly since: number }) => since),
    );
    if (due.length === 0) return [];
    const places = COPIES_AT_ONCE - (yield* copying);
    const submitted: Array<Ids.VolumeId> = [];
    for (const { volume } of due) {
      if (submitted.length >= places) break;
      const accepted = yield* submit(volume);
      submitted.push(...Option.toArray(accepted));
    }
    return submitted;
  }).pipe(Effect.withSpan("BackupScheduler.tickOnce"));

  const part = <A, E>(name: string, effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: PASS_TIMEOUT,
        orElse: () => Effect.logWarning(`backup ${name} took too long; the next pass tries again`),
      }),
      Effect.catchCause((cause) => Effect.logWarning(`backup ${name} failed`, cause)),
      Effect.asVoid,
    );

  // Deletions wait for any update health window; archive checks are read-only and never delete.
  const housekeeping = Effect.gen(function* () {
    if (options.held === undefined || !(yield* options.held)) {
      yield* part("deletion sweep", backups.settle);
    }
    const current = yield* now;
    if (checkedAt === undefined || current.mono - checkedAt >= CHECK_EVERY) {
      checkedAt = current.mono;
      yield* part("archive check", backups.checkArchives);
    }
  });

  const start: Shape["start"] = part("scheduling pass", tickOnce).pipe(
    Effect.andThen(housekeeping),
    Effect.andThen(Effect.sleep(TICK)),
    Loops.forever,
    Background.forkScoped,
    Effect.asVoid,
  );

  return BackupScheduler.of({ start, tickOnce });
});

export const layer = (options: Options = {}) => Layer.effect(BackupScheduler, make(options));
