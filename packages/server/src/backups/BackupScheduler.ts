import { Backups as Wire, Catalog, Ids } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Order from "effect/Order";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import * as HealthVolumes from "#storage/HealthVolumes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as BackupHealth from "./BackupHealth.ts";
import { Backups } from "./Backups.ts";
import { COPIES_AT_ONCE } from "./BackupSteps.ts";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const INTERVALS: Readonly<Record<(typeof Wire.SCHEDULING_TIERS)[number], number>> = {
  hourly: HOUR,
  daily: DAY,
  weekly: 7 * DAY,
  monthly: 30 * DAY,
};

const TICK = Duration.minutes(1);
const PASS_TIMEOUT = Duration.minutes(5);
/** An unreachable destination must not pause the servers at each pass. */
const RETRY_AFTER = 15 * MINUTE;
const CHECK_ARCHIVES_EVERY = HOUR;
const OVERDUE_INTERVALS = 2;
/** A start that never ends keeps scheduled backups waiting this long after a boot at most. */
const STARTS_WAIT = HOUR / 2;
/** Node Health calls an older finding stale. */
const REFRESH_EVERY = 15 * MINUTE;

const Candidate = Schema.Struct({
  id: Ids.VolumeId,
  name: Schema.String,
  tiers: Schema.fromJsonString(Wire.BackupTiers),
  /** When its last scheduled backup that did not fail was taken, and the last one that is done. */
  lastAt: Schema.NullOr(Schema.Int),
  doneAt: Schema.NullOr(Schema.Int),
  failedAt: Schema.NullOr(Schema.Int),
  failedError: Schema.NullOr(Schema.String),
  /** Until `store` begins, no backup row says so. */
  underway: Schema.BooleanFromBit,
});
type Candidate = typeof Candidate.Type;

const Unprotected = Schema.Struct({ id: Ids.VolumeId });

const encodeCheck = Schema.encodeEffect(Schema.fromJsonString(Catalog.NodeHealthCheck));

const intervalOf = (tiers: Wire.BackupTiers) =>
  Math.min(
    ...Arr.map(Wire.SCHEDULING_TIERS, (tier) =>
      (tiers[tier] ?? 0) > 0 ? INTERVALS[tier] : Number.POSITIVE_INFINITY,
    ),
  );

/** Never, or a time still to come, is long ago: the clock was wrong then, and a backup is due. */
const since = (at: number | null, now: number) =>
  at === null || at > now + HOUR ? Number.POSITIVE_INFINITY : now - at;

const agoOf = (millis: number) =>
  millis < 2 * DAY
    ? `${Math.floor(millis / HOUR)} hours ago`
    : `${Math.floor(millis / DAY)} days ago`;

/** The prepared volumes that follow a policy. */
const candidates = ReadSql.use((sql) => {
  const latest = (states: string) => sql`(
    SELECT b.created_at FROM backup b
    WHERE b.volume_id = v.id AND b.kind = 'scheduled' AND b.state IN ${sql.literal(states)}
    ORDER BY b.seq DESC LIMIT 1
  )`;
  return sql`
    SELECT v.id, v.name, p.tiers_json AS tiers,
      ${latest("('running', 'done')")} AS "lastAt", ${latest("('done')")} AS "doneAt",
      coalesce(f.finished_at, f.created_at) AS "failedAt", f.error AS "failedError",
      EXISTS (
        SELECT 1 FROM operation o
        WHERE o.kind = 'volume.backup' AND o.state = 'running' AND o.finished_at IS NULL
          AND o.actor = 'system' AND o.volume_id = v.id
      ) AS underway
    FROM volume v
    JOIN project j ON j.id = v.project_id AND j.deleted_at IS NULL
    JOIN backup_policy p ON p.id = v.backup_policy_id AND p.deleted_at IS NULL
    JOIN volume_allocation a ON a.volume_id = v.id AND a.released_at IS NULL
    -- The scheduler is the only system actor that submits backups.
    LEFT JOIN operation f ON f.rowid = (
      SELECT max(o.rowid) FROM operation o
      WHERE o.kind = 'volume.backup' AND o.state = 'failed' AND o.actor = 'system'
        AND o.volume_id = v.id
    )
    WHERE v.deleted_at IS NULL AND v.interrupted_write IS NULL AND v.backup_policy_id IS NOT NULL
      AND a.preparation_json ->> '$.engineVolume' IS NOT NULL
      AND a.preparation_json ->> '$.seed' IS NOT 'started'
      AND a.preparation_json ->> '$.handOver' = 1
      AND a.preparation_json ->> '$.permissions' IS NOT NULL
    ORDER BY v.id
  `.pipe(Rows.all(Candidate));
});

/** Volumes a server mounts, which no one gave a policy or marked as not needing one. */
const unprotected = ReadSql.use((sql) =>
  sql`
    SELECT v.id FROM volume v
    JOIN project j ON j.id = v.project_id AND j.deleted_at IS NULL
    JOIN volume_allocation a ON a.volume_id = v.id AND a.released_at IS NULL
    JOIN mount m ON m.volume_id = v.id
    JOIN unit u ON u.id = m.unit_id AND u.deleted_at IS NULL
    WHERE v.deleted_at IS NULL AND v.backup_policy_id IS NULL AND v.backups_not_needed = 0
      AND a.preparation_json ->> '$.engineVolume' IS NOT NULL
    GROUP BY v.id ORDER BY v.name, v.id
  `.pipe(Rows.all(Unprotected)),
);

/** Backups that hold their servers' locks: once its volume is copied, a backup lets go of them. */
const copying = ReadSql.use((sql) =>
  sql`
    SELECT count(DISTINCT o.id) AS count FROM operation_lock l
    CROSS JOIN operation o ON o.id = l.operation_id
    WHERE o.kind = 'volume.backup' AND o.state = 'running'
  `.pipe(Rows.count),
);

export interface Options {
  /** An update still in its health window: its rollback would bring back backups pruned since. */
  readonly held?: Effect.Effect<boolean> | undefined;
  /** Whether servers this boot starts still wait: a backup would hold them up. */
  readonly starting?: Effect.Effect<boolean> | undefined;
  /** Before alloco has recorded its volumes again, a backup could find one missing. */
  readonly engineReady?: Effect.Effect<boolean> | undefined;
}

const make = Effect.fn("BackupScheduler.make")(function* ({
  held = Effect.succeed(false),
  starting = Effect.succeed(false),
  engineReady = Effect.succeed(true),
}: Options) {
  const readDb = yield* ReadDb;
  const { commit } = yield* CommitCoordinator;
  const backups = yield* Backups;
  const bootedAt = yield* Clock.currentTimeMillis;
  let archivesCheckedAt = Number.NEGATIVE_INFINITY;
  const firstSeen = new Map<Ids.VolumeId, number>();
  const reported = new Map<
    string,
    { readonly said: Omit<Catalog.NodeHealthCheck, "ranAt">; readonly at: number }
  >();

  const waitReason = Effect.fnUntraced(function* (now: number) {
    if (yield* held) return "an update is not settled yet";
    if (!(yield* engineReady)) return "the engine is not ready";
    if (now - bootedAt < STARTS_WAIT && (yield* starting)) return "servers are still starting";
    return null;
  });
  /** What the last pass waited for: a pass a minute would otherwise repeat it for hours. */
  let waitedFor: string | null = null;

  const report = Effect.fn("BackupScheduler.report")(function* (
    finding: Catalog.NodeHealthCheck,
    now: number,
  ) {
    const said = Struct.omit(finding, ["ranAt"]);
    const before = reported.get(finding.id);
    const changed = !Equal.equals(said, before?.said);
    if (!changed && since(before?.at ?? null, now) < REFRESH_EVERY) return;
    const json = yield* Effect.orDie(encodeCheck(finding));
    yield* commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        yield* sql`
          INSERT INTO health_finding (id, check_json) VALUES (${finding.id}, ${json})
          ON CONFLICT (id) DO UPDATE SET check_json = excluded.check_json
        `;
        const event = resourceChanged({
          scope: "node",
          resourceId: null,
          revision: null,
          kind: "node_health",
          now,
        });
        return { result: undefined, events: changed ? [event] : [] };
      }),
    );
    reported.set(finding.id, { said, at: now });
  });

  const reportHealth = Effect.fnUntraced(function* (rows: ReadonlyArray<Candidate>, now: number) {
    const describe = (volumes: Parameters<typeof HealthVolumes.describe>[0]) =>
      readDb.read(HealthVolumes.describe(volumes));
    const late = Arr.filter(rows, ({ id, tiers, doneAt }) => {
      // One without a backup is late counting from when a pass could first have taken it.
      const first = firstSeen.get(id) ?? now;
      firstSeen.set(id, first);
      return since(doneAt ?? first, now) >= OVERDUE_INTERVALS * intervalOf(tiers);
    });
    const lateVolumes = yield* describe(
      Arr.map(late, ({ id, doneAt, failedAt, failedError }) => {
        const last =
          doneAt === null
            ? "No scheduled backup has succeeded yet"
            : `Last scheduled backup ${agoOf(now - doneAt)}`;
        const failed = failedError !== null && (failedAt ?? 0) > (doneAt ?? 0);
        const note = failed ? `${last}. The latest one failed: ${failedError}` : last;
        return { id, note, action: "check_backups" };
      }),
    );
    const undecided = yield* readDb.read(unprotected);
    const open = yield* describe(
      Arr.map(undecided, ({ id }) => ({ id, action: "choose_backup_policy" })),
    );
    const waiting = Arr.map(
      Arr.filter(rows, ({ doneAt }) => doneAt === null),
      ({ name }) => name,
    );
    const scheduled = { count: rows.length, waiting, late: lateVolumes };
    yield* report(BackupHealth.scheduledBackups(scheduled, now), now);
    yield* report(BackupHealth.unprotectedVolumes(open, now), now);
  });

  const submit = (volume: Ids.VolumeId) =>
    backups.scheduled(volume).pipe(
      Effect.as(true),
      Effect.catchTags({
        OperationBusy: ({ locks }) =>
          Effect.as(
            Effect.logInfo("scheduled backup skipped: the volume is busy").pipe(
              Effect.annotateLogs({ volume, locks: Arr.join(locks, ", ") }),
            ),
            false,
          ),
        // It changed since it was read: the next pass looks again.
        NotFound: () => Effect.succeed(false),
        Conflict: () => Effect.succeed(false),
      }),
    );

  /**
   * One pass: submits a backup of each volume that is due, longest due first, and returns those. It
   * submits only as many as can copy now, for one that waits would keep its servers locked.
   */
  const tickOnce = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* readDb.read(candidates);
    yield* reportHealth(rows, now);
    const reason = yield* waitReason(now);
    if (reason !== null && reason !== waitedFor) {
      yield* Effect.logInfo(`scheduled backups wait: ${reason}`);
    }
    waitedFor = reason;
    if (reason !== null) return [];
    const due = Arr.filterMap(rows, ({ id, tiers, lastAt, failedAt, underway }) => {
      const every = intervalOf(tiers);
      const by = Math.min(
        since(lastAt, now) - every,
        since(failedAt, now) - Math.min(every, RETRY_AFTER),
      );
      return !underway && every !== Number.POSITIVE_INFINITY && by >= 0
        ? Result.succeed({ id, by })
        : Result.failVoid;
    });
    if (due.length === 0) return [];
    const oldestFirst = Arr.sort(
      due,
      Order.mapInput(Order.flip(Order.Number), ({ by }: { readonly by: number }) => by),
    );
    let places = COPIES_AT_ONCE - (yield* readDb.read(copying));
    const submitted: Array<Ids.VolumeId> = [];
    for (const { id } of oldestFirst) {
      if (places <= 0) break;
      if (!(yield* submit(id))) continue;
      places -= 1;
      submitted.push(id);
    }
    return submitted;
  }).pipe(Effect.withSpan("BackupScheduler.tickOnce"));

  /** One that hangs, on a dead disk for example, does not stop the others. */
  const part = <A, E>(name: string, effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.timeout(PASS_TIMEOUT),
      Effect.catchCause((cause) => Effect.logWarning(`backup ${name} failed`, cause)),
      Effect.asVoid,
    );

  const pass = Effect.gen(function* () {
    yield* part("scheduling pass", tickOnce);
    if (!(yield* held)) yield* part("deletion sweep", backups.settle);
    const now = yield* Clock.currentTimeMillis;
    if (now - archivesCheckedAt < CHECK_ARCHIVES_EVERY) return;
    archivesCheckedAt = now;
    yield* part("archive check", backups.checkArchives);
    yield* part("upload sweep", backups.sweepUploads);
  });

  const start = pass.pipe(
    Effect.andThen(Effect.sleep(TICK)),
    Loops.forever,
    Background.forkScoped,
    Effect.asVoid,
  );

  return { start, tickOnce };
});

export class BackupScheduler extends Context.Service<BackupScheduler>()(
  "alloco/backups/BackupScheduler",
  { make },
) {}

export const layer = (options: Options = {}) => Layer.effect(BackupScheduler, make(options));
