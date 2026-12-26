/**
 * Defines node retention policies and runs the periodic cleanup pass (at boot and hourly).
 * Deletes expired rows in bounded batches so the single SQLite writer stays responsive, then
 * reclaims freed pages incrementally. Never deletes active, locked, or newest-per-scope records.
 */
import { Ids, Retention as Kept } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { isTemporary } from "@alloco/worker/Leftovers.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { type SqlError, type Statement } from "effect/sql";

import { Backups } from "#backups/BackupService.ts";
import { Files } from "#storage/UnitFilesService.ts";
import { DEFAULT_VOLUMES_DIR } from "#storage/VolumeRows.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { ImageCollector } from "#units/ImageCollector.ts";

const EVERY = Duration.hours(1);

/** Maximum rows deleted per commit so the single SQLite writer stays responsive. */
const BATCH = 250;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Pages reclaimed per incremental vacuum commit (512 KiB at SQLite's default 4 KiB page size). */
const VACUUM_PAGES = 128;

export interface Rule {
  readonly what: string;
  readonly keep: string;
  readonly why: string;
  readonly by: string;
}

const OPERATIONS_DAYS = 30;
const RUNS_DAYS = 90;
const HISTORY_DAYS = 365;
const LAPSED_DAYS = 30;
const ALERTS_DAYS = 90;
/** Resolved alerts kept however recent: a condition flapping all season cannot outgrow the node. */
export const ALERTS_KEPT = 10_000;

export const RULES: ReadonlyArray<Rule> = [
  {
    what: "Operations and their steps",
    keep: `${OPERATIONS_DAYS} days after they finish; never one unfinished, holding a lock, or the newest filed where it is`,
    why: "Long enough to read what happened and retry from it; each place keeps its last.",
    by: "retention",
  },
  {
    what: "Activity entries",
    keep: `${HISTORY_DAYS} days`,
    why: "The audit trail: a year of who did what, past the operations it names.",
    by: "retention",
  },
  {
    what: "Runs of a unit",
    keep: `${RUNS_DAYS} days after they exit; never an open run, the one a unit shows, or a unit's newest`,
    why: "A season of crash and restart history; their console lines go after 7 days anyway.",
    by: "retention",
  },
  {
    what: "Alerts",
    keep: `${ALERTS_DAYS} days after they are resolved, and only the newest ${ALERTS_KEPT.toLocaleString("en")} resolved ones; never an open one`,
    why: "A season of what went wrong and when it ended; an open alert is still somebody's to read, and there is at most one per condition on something that still exists.",
    by: "retention",
  },
  {
    what: "Stop intents",
    keep: `${LAPSED_DAYS} days after they end`,
    why: "Only an open one or a recent one explains how a run ended.",
    by: "retention",
  },
  {
    what: "Sessions",
    keep: `${LAPSED_DAYS} days after they expire`,
    why: "An expired session signs nobody in.",
    by: "retention",
  },
  {
    what: "Invites",
    keep: `${LAPSED_DAYS} days after they expire`,
    why: "An expired invite admits nobody; Activity keeps who used one.",
    by: "retention",
  },
  {
    what: "Failed backups",
    keep: `${Kept.FAILED_BACKUP_DAYS} days after they fail, partial archive and record`,
    why: "A failed backup restores nothing; the failure stays readable for a month.",
    by: "retention",
  },
  {
    what: "Secret versions",
    keep: "while a variable, integration, live spec or unfinished operation names one, and a day after it is sealed",
    why: "A sealed value nothing can read again is only a liability.",
    by: "retention",
  },
  {
    what: "Upload staging",
    keep: "until an upload sits idle past its expiry (24 hours)",
    why: "A client resumes within a day or not at all.",
    by: "retention",
  },
  {
    what: "Backup and restore scratch",
    keep: "while an unfinished operation names it",
    why: "Only a retry reads it; a crash between copy and cleanup must not leave it forever.",
    by: "retention",
  },
  {
    what: "Temporary files in volumes",
    keep: "until the write finishes or is no longer active",
    why: "Removes files left by interrupted saves and uploads so they no longer count against the volume cap.",
    by: "retention",
  },
  {
    what: "Console and run output",
    keep: "7 days or 100 MiB per unit, idle units included; a deleted unit's whole ring goes",
    why: "What the Console page and run logs promise, and nothing for a unit that is gone.",
    by: "retention",
  },
  {
    what: "Pulled images",
    keep: "while a unit (stopped ones included), recipe revision in use or unfinished operation names one, then 24 hours",
    why: "A stopped server must still start offline, and a rollback within a day avoids re-pulling.",
    by: "retention",
  },
  {
    what: "Database pages",
    keep: "only pages holding rows",
    why: "Freed pages go back to the file system a little at a time, without a full VACUUM.",
    by: "retention",
  },
  {
    what: "Scheduled backups",
    keep: "the backup policy's GFS tiers",
    why: "The policy is the operator's choice.",
    by: "the backup scheduler, after each scheduled backup",
  },
  {
    what: "Manual backups",
    keep: `until a person deletes them, or their volume with them; at most ${Kept.MANUAL_BACKUPS_MAX} per volume`,
    why: "Someone asked for each; past the cap a new one is refused, never an old one dropped.",
    by: "a person",
  },
  {
    what: "Safety backups",
    keep: `the newest ${Kept.SAFETY_BACKUPS_KEPT} per volume, plus the backup before a partially failed restore until a restore succeeds or that backup is deleted`,
    why: "Preserves a recovery copy when a restore fails, even after later retries.",
    by: "the backup scheduler's settle pass, every minute",
  },
  {
    what: "Volume exports",
    keep: `${Kept.EXPORT_KEPT_HOURS} hours after they finish; a volume keeps only its latest`,
    why: "An export is a copy to download, not a backup to restore from.",
    by: "the backup scheduler's settle pass, every minute",
  },
  {
    what: "Uploaded archives",
    keep: `${Kept.UPLOAD_KEPT_HOURS} hours after they arrive, or until restored; a volume keeps only its latest, and one that never finished arriving goes at boot`,
    why: "An upload is what someone sent to restore, not a backup alloco took.",
    by: "the backup scheduler's settle pass, every minute",
  },
  {
    what: "Backup staging",
    keep: "local temporary files and S3 multipart uploads while this process writes them; this node's other S3 multipart uploads for 2 days",
    why: "Removes abandoned uploads to reclaim disk space and avoid S3 storage charges. Uploads from other nodes or prefixes are unchanged.",
    by: "the backup scheduler's archive check, hourly and at boot",
  },
  {
    what: "Metrics rollups",
    keep: "7 days of 1-minute buckets",
    why: "The metrics page reads a week.",
    by: "the metrics loop, on each flush",
  },
  {
    what: "Build images",
    keep: "the newest few per project, and every image a live unit runs",
    why: "Rolling back to a recent build avoids rebuilding.",
    by: "builds, after each build",
  },
  {
    what: "Build scratch and build caches",
    keep: "a build's scratch until it ends; a project's build cache until the project is deleted, trimmed to a quarter of the build disk after each build",
    why: "A warm cache makes the next build fast; nothing else reads either.",
    by: "builds, after each build and on every engine pass",
  },
  {
    what: "alloco.db backups",
    keep: "the newest scheduled ones up to the node's count; manual ones until removed",
    why: "Recovery needs a recent copy, not every copy.",
    by: "system backups, after each scheduled one",
  },
  {
    what: "Container logs",
    keep: "10 MiB × 3 files per unit, worker and gateway container",
    why: "The engine's json-file driver rotates them; the console ring is what is read.",
    by: "the engine, as alloco creates each container",
  },
  {
    what: "Seccomp probe containers",
    keep: "only while a probe runs",
    why: "Each probe removes its own, and sweeps any a crash or lost answer left.",
    by: "the node probe",
  },
];

interface PassReport {
  readonly removed: Readonly<Record<string, number>>;
  readonly vacuumedPages: number;
}

interface Shape {
  /** Runs every retention rule once; logs individual rule failures without aborting the remaining rules. */
  readonly pass: Effect.Effect<PassReport>;
  /** Forks the retention loop at boot and every `EVERY` until the scope closes. */
  readonly start: Effect.Effect<void, never, Scope.Scope>;
}

export class Retention extends Context.Service<Retention, Shape>()("alloco/system/Retention") {}

export interface Options {
  readonly volumesDir?: string | undefined;
}

const IdRow = Schema.Struct({ id: Schema.String });
const UnitRow = Schema.Struct({ id: Ids.UnitId });
const CountRow = Schema.Struct({ count: Schema.Int });
const TextRow = Schema.Struct({ text: Schema.String });
const AllocationRow = Schema.Struct({ volume_id: Ids.VolumeId, directory: Schema.String });

/** Maximum root entries read per volume; alloco temporaries sort first under the `.alloco-` prefix. */
const ROOT_ENTRIES = 1000;

interface RowRule {
  readonly name: string;
  readonly days: number;
  readonly due: (sql: Query, cutoff: number, limit: number) => Statement.Statement<unknown>;
  readonly remove: (
    sql: WriteSql["Service"],
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<unknown, SqlError.SqlError>;
}

const deleteFrom = (table: string) => (sql: WriteSql["Service"], ids: ReadonlyArray<string>) =>
  sql`DELETE FROM ${sql.literal(table)} WHERE ${sql.in("id", ids)}`;

/** Ordered with child tables before referenced parent tables. */
const ROW_RULES: ReadonlyArray<RowRule> = [
  {
    name: "operation",
    days: OPERATIONS_DAYS,
    due: (sql, cutoff, limit) => sql`
      SELECT o.id FROM operation o
      WHERE o.finished_at < ${cutoff}
        AND NOT EXISTS (SELECT 1 FROM operation_lock l WHERE l.operation_id = o.id)
        AND o.id IS NOT (
          SELECT n.id FROM operation n WHERE n.scope = o.scope
          ORDER BY n.created_at DESC, n.id DESC LIMIT 1
        )
      ORDER BY o.finished_at LIMIT ${limit}
    `,
    remove: (sql, ids) =>
      Effect.andThen(
        sql`DELETE FROM operation_step WHERE ${sql.in("operation_id", ids)}`,
        sql`DELETE FROM operation WHERE ${sql.in("id", ids)}`,
      ),
  },
  {
    name: "history_entry",
    days: HISTORY_DAYS,
    due: (sql, cutoff, limit) => sql`
      SELECT id FROM history_entry WHERE at < ${cutoff} ORDER BY at LIMIT ${limit}
    `,
    remove: deleteFrom("history_entry"),
  },
  {
    name: "run",
    days: RUNS_DAYS,
    due: (sql, cutoff, limit) => sql`
      SELECT r.id FROM run r
      WHERE r.exited_at < ${cutoff}
        AND NOT EXISTS (SELECT 1 FROM unit u WHERE u.observed_run_id = r.id)
        AND r.id IS NOT (
          SELECT n.id FROM run n WHERE n.unit_id = r.unit_id
          ORDER BY n.started_at DESC, n.id DESC LIMIT 1
        )
      ORDER BY r.exited_at LIMIT ${limit}
    `,
    remove: deleteFrom("run"),
  },
  {
    name: "alert",
    days: ALERTS_DAYS,
    due: (sql, cutoff, limit) => sql`
      SELECT id FROM alert
      WHERE resolved_at < ${cutoff} OR resolved_at < (
        SELECT resolved_at FROM alert WHERE resolved_at IS NOT NULL
        ORDER BY resolved_at DESC LIMIT 1 OFFSET ${ALERTS_KEPT - 1}
      )
      ORDER BY resolved_at LIMIT ${limit}
    `,
    remove: deleteFrom("alert"),
  },
  {
    name: "stop_intent",
    days: LAPSED_DAYS,
    due: (sql, cutoff, limit) => sql`
      SELECT CAST(id AS TEXT) AS id FROM stop_intent
      WHERE ended_at < ${cutoff} ORDER BY ended_at LIMIT ${limit}
    `,
    remove: (sql, ids) => sql`DELETE FROM stop_intent WHERE ${sql.in("id", Arr.map(ids, Number))}`,
  },
  {
    name: "session",
    days: LAPSED_DAYS,
    due: (sql, cutoff, limit) => sql`
      SELECT id FROM session WHERE expires_at < ${cutoff} ORDER BY expires_at LIMIT ${limit}
    `,
    remove: deleteFrom("session"),
  },
  {
    name: "invite",
    days: LAPSED_DAYS,
    due: (sql, cutoff, limit) => sql`
      SELECT id FROM invite WHERE expires_at < ${cutoff} ORDER BY expires_at LIMIT ${limit}
    `,
    remove: deleteFrom("invite"),
  },
];

export const PRUNED_TABLES: ReadonlyArray<string> = [
  ...Arr.map(ROW_RULES, (rule) => rule.name),
  "operation_step",
];

const make = Effect.fn("Retention.make")(function* (options: Options) {
  const commits = yield* CommitCoordinator;
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;
  const files = yield* Files;
  const consoles = yield* ConsoleBroker;
  const images = yield* ImageCollector;
  const backups = yield* Backups;
  const host = yield* Host;
  const writes = yield* VolumeWrites;
  const scratchRoot = `${options.volumesDir ?? DEFAULT_VOLUMES_DIR}/.scratch`;

  const pruneRows = Effect.fn("Retention.pruneRows")(function* (rule: RowRule, now: number) {
    const cutoff = now - rule.days * DAY_MS;
    let total = 0;
    // oxlint-disable-next-line alloco/no-span-around-loop -- ends once a batch comes back short: one or two in a daily pass, and a backlog is cut by the trace budget.
    for (;;) {
      const removed = yield* commits.commit(
        WriteSql.use((sql) =>
          Effect.gen(function* () {
            const due = yield* rule.due(sql, cutoff, BATCH).pipe(Rows.all(IdRow));
            const ids = Arr.map(due, (row) => row.id);
            if (ids.length > 0) yield* rule.remove(sql, ids);
            return { result: ids.length };
          }),
        ),
      );
      total += removed;
      if (removed < BATCH) return total;
    }
  });

  const sweepScratch = Effect.gen(function* () {
    const listing = yield* host.listDir(scratchRoot, "", { limit: 10_000 });
    if (listing._tag !== "listed") return 0;
    const texts = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`
          SELECT input_json AS text FROM operation WHERE finished_at IS NULL
          UNION ALL SELECT s.checkpoint_json FROM operation_step s
            JOIN operation o ON o.id = s.operation_id WHERE o.finished_at IS NULL
          UNION ALL SELECT id FROM operation WHERE finished_at IS NULL
        `.pipe(Rows.all(TextRow)),
      ),
    );
    let removed = 0;
    for (const entry of listing.entries) {
      if (Arr.some(texts, (row) => row.text.includes(entry.name))) continue;
      const removal = yield* host
        .removeTreeAt(scratchRoot, entry.name)
        .pipe(
          Effect.catch((error) =>
            Effect.as(
              Effect.logWarning("removing a scratch folder failed", error).pipe(
                Effect.annotateLogs({ folder: entry.name }),
              ),
              "failed" as const,
            ),
          ),
        );
      if (removal === "removed") removed += 1;
    }
    return removed;
  });

  /**
   * Removes orphaned temporary files from each volume root under a serial write lock.
   * Skips volumes currently locked by an active operation until the next pass.
   */
  const sweepTemporaries = Effect.gen(function* () {
    const allocations = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`
          SELECT a.volume_id, a.directory FROM volume_allocation a
          JOIN volume v ON v.id = a.volume_id AND v.deleted_at IS NULL
          WHERE a.released_at IS NULL AND json_extract(a.preparation_json, '$.directory') = 1
        `.pipe(Rows.all(AllocationRow)),
      ),
    );
    let removed = 0;
    for (const { volume_id, directory } of allocations) {
      const swept = yield* writes
        .direct(
          volume_id,
          Effect.gen(function* () {
            const listing = yield* host.listDir(directory, "", { limit: ROOT_ENTRIES });
            if (listing._tag !== "listed") return 0;
            let count = 0;
            for (const entry of listing.entries) {
              if (entry.type !== "file" || !isTemporary(entry.name)) continue;
              if ((yield* host.removePath(directory, entry.name)) === "removed") count += 1;
            }
            if (count > 0) yield* host.invalidateDiskUsageCache(directory);
            return count;
          }),
          { serial: true },
        )
        .pipe(
          Effect.catchTags({ OperationBusy: () => Effect.succeed(0) }),
          Effect.catch((error) =>
            Effect.as(
              Effect.logWarning("sweeping a volume's temporary files failed", error).pipe(
                Effect.annotateLogs({ volume: volume_id }),
              ),
              0,
            ),
          ),
        );
      removed += swept;
    }
    return removed;
  });

  const sweepRings = Effect.gen(function* () {
    const live = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`SELECT id FROM unit WHERE deleted_at IS NULL`.pipe(Rows.all(UnitRow)),
      ),
    );
    const keep = new Set<string>(Arr.map(live, (row) => row.id));
    const swept = yield* consoles.sweepRings((unitId) => keep.has(unitId));
    return swept.removed;
  });

  const freePages = readDb.read(
    ReadSql.use((sql) =>
      sql`SELECT freelist_count AS count FROM pragma_freelist_count()`.pipe(Rows.one(CountRow)),
    ),
  );
  const vacuum = Effect.gen(function* () {
    let pages = 0;
    let free = (yield* freePages).count;
    while (free > 0) {
      yield* commits.commit(
        WriteSql.use((sql) =>
          Effect.as(sql.unsafe(`PRAGMA incremental_vacuum(${VACUUM_PAGES})`), {
            result: undefined,
          }),
        ),
      );
      const left = (yield* freePages).count;
      // Stop if the database is not in incremental auto-vacuum mode so this loop cannot spin.
      if (left >= free) return pages;
      pages += free - left;
      free = left;
    }
    return pages;
  });

  const rule = <E>(name: string, effect: Effect.Effect<number, E>) =>
    effect.pipe(
      Effect.map((count) => [name, count] as const),
      Effect.catchCause((cause) =>
        Effect.as(
          Effect.logWarning("a retention rule failed; the next pass tries again", cause).pipe(
            Effect.annotateLogs({ rule: name }),
          ),
          [name, 0] as const,
        ),
      ),
    );

  const pass: Shape["pass"] = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const results = yield* Effect.all(
      [
        ...Arr.map(ROW_RULES, (row) => rule(row.name, pruneRows(row, now))),
        rule("failed_backups", backups.expireFailed(now - Kept.FAILED_BACKUP_DAYS * DAY_MS)),
        rule(
          "secret_version",
          Effect.map(secrets.purgeUnreferenced, (ids) => ids.length),
        ),
        rule(
          "upload",
          Effect.map(files.pruneExpiredUploads, (ids) => ids.length),
        ),
        rule("scratch", sweepScratch),
        rule("volume_temporaries", sweepTemporaries),
        rule("console_rings", sweepRings),
        rule(
          "images",
          Effect.map(images.collect, (collected) => collected.removed.length),
        ),
      ],
      { concurrency: 1 },
    );
    const vacuumedPages = yield* vacuum.pipe(
      Effect.catchCause((cause) =>
        Effect.as(Effect.logWarning("handing database pages back failed", cause), 0),
      ),
    );
    return { removed: Object.fromEntries(results), vacuumedPages };
  }).pipe(Effect.withSpan("Retention.pass"));

  const start: Shape["start"] = pass.pipe(
    Effect.andThen(Effect.sleep(EVERY)),
    Loops.forever,
    Background.forkScoped,
    Effect.asVoid,
  );

  return Retention.of({ pass, start });
});

export const layer = (options: Options = {}) => Layer.effect(Retention, make(options));
