/**
 * What alloco forgets, at boot and every hour. Backups, metrics, builds and container logs are
 * bounded where they are written.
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

import { Backups } from "#backups/Backups.ts";
import { UnitFiles } from "#storage/UnitFiles.ts";
import { DEFAULT_VOLUMES_DIR } from "#storage/VolumeRows.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { ImageCollector } from "#units/ImageCollector.ts";

const EVERY = Duration.hours(1);
const DAY_MS = 24 * 60 * 60 * 1000;

/** Resolved alerts kept however recent: a condition flapping all season cannot outgrow the node. */
export const ALERTS_KEPT = 10_000;

/** Pages handed back to the file system in a pass: 40 MiB, so the writer is never held for long. */
const VACUUM_PAGES = 10_000;

/** Maximum root entries read per volume; alloco temporaries sort first under the `.alloco-` prefix. */
const ROOT_ENTRIES = 1000;

export interface Options {
  readonly volumesDir?: string | undefined;
}

const TextRow = Schema.Struct({ text: Schema.String });
const UnitRow = Schema.Struct({ id: Ids.UnitId });
const AllocationRow = Schema.Struct({ volumeId: Ids.VolumeId, directory: Schema.String });

/** Deletes rows past their days, but never one that is unfinished, in use, or its owner's newest. */
const deleteOldRows = Effect.fn("Retention.deleteOldRows")(function* (now: number) {
  const sql = yield* WriteSql;
  const daysAgo = (days: number) => now - days * DAY_MS;
  const oldOperations = sql`
    SELECT o.id FROM operation o
    WHERE o.finished_at < ${daysAgo(30)}
      AND o.id NOT IN (SELECT operation_id FROM operation_lock)
      AND o.id IS NOT (
        SELECT n.id FROM operation n WHERE n.scope = o.scope
        ORDER BY n.created_at DESC, n.id DESC LIMIT 1
      )
  `;
  yield* sql`DELETE FROM operation_step WHERE operation_id IN (${oldOperations})`;
  yield* sql`DELETE FROM operation WHERE id IN (${oldOperations})`;
  yield* sql`DELETE FROM history_entry WHERE at < ${daysAgo(365)}`;
  yield* sql`
    DELETE FROM run WHERE exited_at < ${daysAgo(90)}
      AND NOT EXISTS (SELECT 1 FROM unit u WHERE u.observed_run_id = run.id)
      AND id IS NOT (
        SELECT n.id FROM run n WHERE n.unit_id = run.unit_id
        ORDER BY n.started_at DESC, n.id DESC LIMIT 1
      )
  `;
  yield* sql`
    DELETE FROM alert WHERE resolved_at < ${daysAgo(90)} OR resolved_at < (
      SELECT resolved_at FROM alert WHERE resolved_at IS NOT NULL
      ORDER BY resolved_at DESC LIMIT 1 OFFSET ${ALERTS_KEPT - 1}
    )
  `;
  yield* sql`DELETE FROM stop_intent WHERE ended_at < ${daysAgo(30)}`;
  yield* sql`DELETE FROM session WHERE expires_at < ${daysAgo(30)}`;
  yield* sql`DELETE FROM invite WHERE expires_at < ${daysAgo(30)}`;
  return { result: undefined };
});

const attempt = <A, E, R>(what: string, sweep: Effect.Effect<A, E, R>) =>
  sweep.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("a retention sweep failed; the next pass tries again", cause),
    ),
    Effect.annotateLogs({ sweep: what }),
    Effect.asVoid,
  );

const make = Effect.fn("Retention.make")(function* (options: Options) {
  const commits = yield* CommitCoordinator;
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;
  const files = yield* UnitFiles;
  const consoles = yield* ConsoleBroker;
  const images = yield* ImageCollector;
  const backups = yield* Backups;
  const host = yield* Host;
  const writes = yield* VolumeWrites;
  const scratchRoot = `${options.volumesDir ?? DEFAULT_VOLUMES_DIR}/.scratch`;

  /** Backup and restore scratch that no unfinished operation names. */
  const sweepScratch = Effect.gen(function* () {
    const listing = yield* host.listDir(scratchRoot, "", { limit: 10_000 });
    if (listing._tag !== "listed") return;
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
    for (const { name } of listing.entries) {
      if (Arr.some(texts, ({ text }) => text.includes(name))) continue;
      yield* attempt("scratch", host.removePath(scratchRoot, name));
    }
  });

  /** What an interrupted save left in a volume, once no write can still be filling it. */
  const sweepTemporaries = Effect.gen(function* () {
    const allocations = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`
          SELECT a.volume_id AS volumeId, a.directory FROM volume_allocation a
          JOIN volume v ON v.id = a.volume_id AND v.deleted_at IS NULL
          WHERE a.released_at IS NULL AND json_extract(a.preparation_json, '$.directory') = 1
        `.pipe(Rows.all(AllocationRow)),
      ),
    );
    for (const { volumeId, directory } of allocations) {
      const sweep = Effect.gen(function* () {
        const listing = yield* host.listDir(directory, "", { limit: ROOT_ENTRIES });
        if (listing._tag !== "listed") return;
        const cutOff = Arr.filter(
          listing.entries,
          ({ name, type }) => type === "file" && isTemporary(name),
        );
        for (const { name } of cutOff) yield* host.removePath(directory, name);
        if (cutOff.length > 0) yield* host.invalidateDiskUsageCache(directory);
      });
      yield* attempt(
        "volume temporaries",
        writes.direct(volumeId, sweep).pipe(Effect.catchTags({ OperationBusy: () => Effect.void })),
      );
    }
  });

  const liveUnits = readDb.read(
    ReadSql.use((sql) =>
      sql`SELECT id FROM unit WHERE deleted_at IS NULL`.pipe(
        Rows.all(UnitRow),
        Effect.map((rows) => new Set<string>(Arr.map(rows, (row) => row.id))),
      ),
    ),
  );

  const pass = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* attempt("rows", commits.commit(deleteOldRows(now)));
    yield* attempt("failed backups", backups.expireFailed(now - Kept.FAILED_BACKUP_DAYS * DAY_MS));
    yield* attempt("secrets", secrets.purgeUnreferenced);
    yield* attempt("uploads", files.pruneExpiredUploads);
    yield* attempt("scratch", sweepScratch);
    yield* attempt("volume temporaries", sweepTemporaries);
    yield* attempt("console output", consoles.sweepRings(liveUnits));
    yield* attempt("images", images.collect);
    yield* attempt(
      "database pages",
      commits.commit(
        WriteSql.use((sql) =>
          Effect.as(sql.unsafe(`PRAGMA incremental_vacuum(${VACUUM_PAGES})`), {
            result: undefined,
          }),
        ),
      ),
    );
  }).pipe(Effect.withSpan("Retention.pass"));

  const start = pass.pipe(
    Effect.andThen(Effect.sleep(EVERY)),
    Loops.forever,
    Background.forkScoped,
    Effect.asVoid,
  );

  return { pass, start };
});

export class NodeRetention extends Context.Service<NodeRetention>()("alloco/system/NodeRetention", {
  make,
}) {}

export const layer = (options: Options = {}) => Layer.effect(NodeRetention, make(options));
