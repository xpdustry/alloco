import { Ids, Retention } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { WriteSql } from "#store/WriteSql.ts";

import {
  pinnedBeforeRestore,
  restoringFrom,
  isRestoreSource,
  backupChanged,
} from "./BackupRecords.ts";
import { type SweptRow, sweptRows } from "./BackupRows.ts";
import type { resolver } from "./BackupTargets.ts";
import type { Destination } from "./store/BackupDestination.ts";
import { BackupStore } from "./store/BackupStore.ts";
import type { deleter } from "./StoredBackups.ts";

const beyond = (rows: ReadonlyArray<SweptRow>, kept: number) => {
  const seen = new Map<Ids.VolumeId, number>();
  return Arr.filter(rows, (row) => {
    const count = (seen.get(row.volume_id) ?? 0) + 1;
    seen.set(row.volume_id, count);
    return count > kept;
  });
};

const destinationKey = (row: SweptRow) => {
  const stored = row.destination_json;
  return stored.kind === "local"
    ? "local"
    : Arr.join(
        [
          row.organisation_id,
          stored.integrationId,
          stored.bucket,
          stored.region,
          stored.prefix,
          stored.addressing,
        ],
        " ",
      );
};

interface BackupSweepsDependencies {
  readonly deletion: Effect.Success<typeof deleter>;
  readonly backupsDir: string;
  readonly resolve: Effect.Success<typeof resolver>;
}

export const makeBackupSweeps = Effect.fnUntraced(function* ({
  deletion,
  backupsDir,
  resolve,
}: BackupSweepsDependencies) {
  const commits = yield* CommitCoordinator;
  const readDb = yield* ReadDb;
  const store = yield* BackupStore;

  const deleteSwept = (row: SweptRow) =>
    row.state === "deleting"
      ? Effect.as(deletion.finish(commits.commit, row, row.organisation_id, backupsDir), true)
      : deletion.remove(commits.commit, row, row.organisation_id, backupsDir);

  const sweepOne = (row: SweptRow) =>
    deleteSwept(row).pipe(
      Effect.map((deleted) => (deleted ? Option.some(row.id) : Option.none<Ids.BackupId>())),
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning("a backup deletion failed; the next sweep retries it", error).pipe(
            Effect.annotateLogs({ backup: row.id }),
          ),
          Option.none<Ids.BackupId>(),
        ),
      ),
    );

  const settle = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const [claimed, safety, expired] = yield* readDb.read(
      Effect.all(
        [
          sweptRows((sql) => sql`b.state = 'deleting'`),
          sweptRows(
            (sql) =>
              sql`b.kind = 'safety' AND b.state IN ('done', 'missing')
                AND NOT ${pinnedBeforeRestore(sql, sql`b.id`)}`,
          ),
          sweptRows(
            (sql) =>
              sql`b.expires_at <= ${now} AND b.state IN ('done', 'missing', 'failed')
                AND NOT ${restoringFrom(sql, sql`b.id`)}`,
          ),
        ],
        { concurrency: 1 },
      ),
    );
    const doomed = [...claimed, ...beyond(safety, Retention.SAFETY_BACKUPS_KEPT), ...expired];
    const deleted = yield* Effect.forEach(doomed, sweepOne, { concurrency: 1 });
    return Arr.getSomes(deleted);
  }).pipe(Effect.withSpan("Backups.settle"));

  /** Drop partial archives before forgetting failed backups. Retry failed removals next pass. */
  const expireFailed = (before: number) =>
    readDb
      .read(
        sweptRows(
          (sql) => sql`b.state = 'failed' AND coalesce(b.finished_at, b.created_at) < ${before}`,
        ),
      )
      .pipe(
        Effect.flatMap((rows) => Effect.forEach(rows, sweepOne, { concurrency: 1 })),
        Effect.map((deleted) => Arr.getSomes(deleted).length),
        Effect.withSpan("Backups.expireFailed"),
      );

  /** Finish deletions claimed by a volume deletion, returning the ids removed. */
  const finishDeletions = (ids: ReadonlyArray<Ids.BackupId>) =>
    ids.length === 0
      ? Effect.succeed([])
      : Effect.gen(function* () {
          const rows = yield* readDb.read(
            sweptRows((sql) => sql`b.state = 'deleting' AND ${sql.in("b.id", ids)}`),
          );
          const deleted = yield* Effect.forEach(rows, sweepOne, { concurrency: 1 });
          return Arr.getSomes(deleted);
        }).pipe(Effect.withSpan("Backups.finishDeletions"));

  // Directory reads on a dead network mount cannot be interrupted, so allow only one in flight at a time.
  let looking = false;

  const lookInto = <A, E>(destination: Destination, look: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      if (destination.kind !== "local") return Effect.asSome(look);
      if (looking) {
        return Effect.as(
          Effect.logWarning("the backup folder has not answered yet; this archive check skips it"),
          Option.none<A>(),
        );
      }
      return Effect.acquireUseRelease(
        Effect.sync(() => {
          looking = true;
        }),
        () => look,
        () =>
          Effect.sync(() => {
            looking = false;
          }),
      ).pipe(
        Background.forkDetach({ startImmediately: true, trace: "Backups.lookInto" }),
        Effect.flatMap(Fiber.join),
        Effect.asSome,
      );
    });

  const listed = (destination: Destination, rows: ReadonlyArray<SweptRow>) =>
    store.list(destination).pipe(
      Effect.map((objects) => Option.some(new Set(Arr.map(objects, (object) => object.key)))),
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning("a backup destination could not be listed", error).pipe(
            Effect.annotateLogs({ backups: rows.length }),
          ),
          Option.none<ReadonlySet<string>>(),
        ),
      ),
    );

  /**
   * Sweeps leftovers of interrupted uploads from every destination this node's records name, and
   * from the node's own directory. Only touches keys of this node's records that are not
   * currently being written.
   */
  const sweepStaging = Effect.gen(function* () {
    const rows = yield* readDb.read(sweptRows((sql) => sql`1 = 1`));
    let local = false;
    for (const group of Object.values(Arr.groupBy(rows, destinationKey))) {
      const [first] = group;
      if (first === undefined) continue;
      local ||= first.destination_json.kind === "local";
      const destination = yield* resolve(
        first.destination_json,
        first.organisation_id,
        backupsDir,
      ).pipe(Effect.option);
      if (Option.isNone(destination)) continue;
      const owned = new Set(
        Arr.map(
          Arr.filter(group, (row) => row.state !== "running"),
          (row) => row.object_key,
        ),
      );
      yield* lookInto(
        destination.value,
        store
          .sweepStaging(destination.value, (key) => owned.has(key))
          .pipe(
            Effect.catch((error) => Effect.logWarning("sweeping backup staging failed", error)),
          ),
      );
    }
    if (!local) {
      const own: Destination = { kind: "local", root: backupsDir };
      yield* lookInto(
        own,
        store
          .sweepStaging(own, () => false)
          .pipe(
            Effect.catch((error) => Effect.logWarning("sweeping backup staging failed", error)),
          ),
      );
    }
  });

  /** Reconcile finished and missing records. Skip destinations that failed to list. */
  const checkArchives = Effect.gen(function* () {
    const rows = yield* readDb.read(sweptRows((sql) => sql`b.state IN ('done', 'missing')`));
    const groups = Arr.groupBy(rows, destinationKey);
    const missing: Array<SweptRow> = [];
    const found: Array<SweptRow> = [];
    for (const group of Object.values(groups)) {
      const [first] = group;
      if (first === undefined) continue;
      const destination = yield* resolve(
        first.destination_json,
        first.organisation_id,
        backupsDir,
      ).pipe(Effect.option);
      if (Option.isNone(destination)) continue;
      const keys = yield* Effect.map(
        lookInto(destination.value, listed(destination.value, group)),
        Option.flatten,
      );
      if (Option.isNone(keys)) continue;
      for (const row of group) {
        const present = keys.value.has(row.object_key);
        if (row.state === "done" && !present) missing.push(row);
        if (row.state === "missing" && present) found.push(row);
      }
    }
    yield* sweepStaging;
    if (missing.length === 0 && found.length === 0) return { missing: [], found: [] };
    return yield* commits.commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        // Only update rows still in the listed state: a claim or restore since the listing wins.
        const lost = yield* Effect.forEach(
          missing,
          (row) =>
            Effect.flatMap(isRestoreSource(row.id), (pinned) =>
              pinned
                ? Effect.succeed([])
                : sql`
                    UPDATE backup SET state = 'missing' WHERE id = ${row.id} AND state = 'done'
                    RETURNING id
                  `.pipe(Effect.map((changed) => (changed.length > 0 ? [row] : []))),
            ),
          { concurrency: 1 },
        );
        const back = yield* Effect.forEach(
          found,
          (row) =>
            sql`
              UPDATE backup SET state = 'done' WHERE id = ${row.id} AND state = 'missing'
              RETURNING id
            `.pipe(Effect.map((changed) => (changed.length > 0 ? [row] : []))),
          { concurrency: 1 },
        );
        const events = [
          ...(yield* Effect.forEach(
            Arr.flatten(lost),
            (row) => backupChanged(row.project_id, row.id, "missing", row.size_bytes, now),
            { concurrency: 1 },
          )),
          ...(yield* Effect.forEach(
            Arr.flatten(back),
            (row) => backupChanged(row.project_id, row.id, "done", row.size_bytes, now),
            { concurrency: 1 },
          )),
        ];
        return {
          result: {
            missing: Arr.map(Arr.flatten(lost), (row) => row.id),
            found: Arr.map(Arr.flatten(back), (row) => row.id),
          },
          events,
        };
      }),
    );
  }).pipe(Effect.withSpan("Backups.checkArchives"));

  return { expireFailed, settle, finishDeletions, checkArchives };
});
