import { Ids } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import type { HostFsError } from "@alloco/runtime/host/HostErrors.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as UnitConfig from "#catalog/UnitConfig.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { encoder } from "./ManagedFileRenders.ts";
import { selectFiles } from "./ManagedFileRows.ts";
import type { ManagedFiles } from "./ManagedFiles.ts";
import type { ManagedFileSources } from "./ManagedFileSources.ts";
import { placesIn } from "./ManagedPlaces.ts";
import { VolumeWrites } from "./VolumeWrites.ts";

/** Units (including deleted ones) with pending redactions for `redactDropped`. */
export const unitsWithDueRedactions = ReadSql.use((sql) =>
  sql`SELECT DISTINCT unit_id FROM file_redaction ORDER BY unit_id`.pipe(
    Rows.all(Schema.Struct({ unit_id: Ids.UnitId })),
    Effect.map(Arr.map((row) => row.unit_id)),
  ),
);

type Shape = ManagedFiles["Service"];

interface ManagedFileRedactionsDependencies {
  readonly hasContainer: ManagedFileSources["hasContainer"];
  readonly pruneSources: ManagedFileSources["pruneSources"];
  readonly sourceOf: ManagedFileSources["sourceOf"];
}

export const makeManagedFileRedactions = Effect.fnUntraced(function* ({
  hasContainer,
  pruneSources,
  sourceOf,
}: ManagedFileRedactionsDependencies) {
  const host = yield* Host;
  const commits = yield* CommitCoordinator;
  const readDb = yield* ReadDb;
  const writes = yield* VolumeWrites;

  const RedactionRow = Schema.Struct({
    id: Schema.Int,
    volume_id: Ids.VolumeId,
    rel_path: Schema.String,
    redacted_content: Schema.String,
    directory: Schema.NullOr(Schema.String),
    held_by: Schema.NullOr(Ids.OperationId),
  });

  const dueRedactions = (unit: Ids.UnitId) =>
    ReadSql.use((sql) =>
      sql`
        SELECT r.id, r.volume_id, r.rel_path, r.redacted_content, a.directory,
          l.operation_id AS held_by
        FROM file_redaction r
        LEFT JOIN volume v ON v.id = r.volume_id AND v.deleted_at IS NULL
        LEFT JOIN volume_allocation a ON a.volume_id = v.id AND a.released_at IS NULL
        LEFT JOIN operation_lock l ON l.resource_key = 'vol:' || r.volume_id
        WHERE r.unit_id = ${unit}
        ORDER BY r.id
      `.pipe(Rows.all(RedactionRow)),
    );

  /**
   * The only way alloco touches a file it stopped managing: overwrites a regular file at `relPath`
   * with `redacted`, keeping its owner and mode, whatever it currently contains. A missing path, a
   * directory, or a symlink on the path belongs to the server and is left alone. Returns whether
   * the file was redacted.
   */
  const redact = Effect.fn("ManagedFiles.redact")(function* (
    directory: string,
    relPath: string,
    redacted: string,
  ) {
    const untouched = () => Effect.succeed(false);
    const found = yield* host.statPath(directory, relPath).pipe(
      Effect.catchTags({ SymlinkRefused: () => Effect.succeedNone }),
      Effect.catchIf(
        (error) => error._tag === "HostFsError" && error.detail === "not a directory",
        () => Effect.succeedNone,
      ),
    );
    if (Option.isNone(found) || found.value.type !== "file") return false;
    const { uid, gid, mode } = found.value;
    // `writeFileAt` renames over the name, so a symlink swapped in meanwhile is replaced, not
    // followed.
    const written = yield* host
      .writeFileAt(directory, relPath, encoder.encode(redacted), { uid, gid, mode })
      .pipe(
        Effect.as(true),
        Effect.catchTags({ SymlinkRefused: untouched }),
        Effect.catchIf(
          (error) => error._tag === "HostFsError" && error.detail === "not a directory",
          untouched,
        ),
      );
    if (written) yield* host.invalidateDiskUsageCache(directory);
    return written;
  });

  /**
   * Deletes a handled redaction row. If the file was redacted, also updates the applied
   * fingerprint (`recordRedacted`), so managing the same file again shows a pending restart.
   */
  const forget = (unit: Ids.UnitId, row: typeof RedactionRow.Type, redacted: boolean) =>
    commits.commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        // By its place, not its ID: SQLite hands the ID of a deleted row to a later one.
        yield* sql`
          DELETE FROM file_redaction
          WHERE unit_id = ${unit} AND volume_id = ${row.volume_id} AND rel_path = ${row.rel_path}
        `;
        if (redacted) yield* UnitConfig.recordRedacted(unit, row.volume_id, row.rel_path);
        return { result: undefined };
      }),
    );

  const redactDropped: Shape["redactDropped"] = Effect.fn("ManagedFiles.redactDropped")(
    function* (unit, operationId) {
      const due = yield* readDb.read(dueRedactions(unit));
      // One file that cannot be written keeps its own redaction waiting, not those after it.
      let failed: HostFsError | undefined;
      for (const row of due) {
        const { directory } = row;
        // The volume is gone, so there is nothing to redact.
        if (directory === null) {
          yield* forget(unit, row, false);
          continue;
        }
        // Decided under the gate, not before waiting for it: a landing or another pass may have
        // ended this redaction since. A path managed again waits for a render to land there (which
        // ends it) or for the path to be dropped again; the old bytes are there until then.
        const task = Effect.gen(function* () {
          const [waiting, managed] = yield* readDb.read(
            Effect.all([dueRedactions(unit), placesIn(row.volume_id)], { concurrency: 1 }),
          );
          const now = Arr.findFirst(
            waiting,
            (each) => each.volume_id === row.volume_id && each.rel_path === row.rel_path,
          );
          if (Option.isNone(now)) return;
          if (Arr.some(managed, (place) => place.relPath === row.rel_path)) return;
          const { value: due } = now;
          const redacted = yield* redact(directory, due.rel_path, due.redacted_content);
          yield* forget(unit, due, redacted);
        }).pipe(Effect.uninterruptible);
        const pass =
          row.held_by !== null && row.held_by === operationId
            ? writes.exclusive(row.volume_id, writes.serialize(row.volume_id, task))
            : writes
                .direct(row.volume_id, task, { serial: true })
                // Another operation holds the volume; the next call redacts it.
                .pipe(Effect.catchTags({ OperationBusy: () => Effect.void }));
        yield* pass.pipe(
          Effect.catchTags({
            HostFsError: (error) =>
              Effect.sync(() => {
                failed ??= error;
              }),
          }),
        );
      }
      // No container binds any source now, so remove the sources of deleted files immediately.
      if (!(yield* hasContainer(unit))) {
        const kept = yield* readDb.read(selectFiles(unit));
        yield* pruneSources(
          unit,
          Arr.map(kept, (file) => sourceOf(file)),
        );
      }
      if (failed !== undefined) return yield* failed;
    },
  );

  return { redactDropped };
});
