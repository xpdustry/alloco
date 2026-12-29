/** Where managed files are in volumes, and which paths still need a dropped secret removed. */
import { Ids } from "@alloco/contract";
import { inReserved } from "@alloco/worker/Leftovers.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Statement } from "effect/sql";

import * as Environment from "#catalog/Environment.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";
import { type Tx, WriteSql } from "#store/WriteSql.ts";

import * as Templates from "./Templates.ts";

/** A file that lands in a volume the unit can write to. */
const Place = Schema.Struct({
  fileId: Ids.ManagedFileId,
  unitId: Ids.UnitId,
  unitName: Schema.String,
  volumeId: Ids.VolumeId,
  volumeName: Schema.String,
  relPath: Schema.String,
  content: Schema.String,
  /** Whether a secret render was, or was about to be, written there. */
  renderedSecret: Schema.BooleanFromBit,
});
export type Place = typeof Place.Type;

const select = (where: Statement.Fragment) =>
  ReadSql.use((sql) =>
    // One unit's mounts never nest, so at most one of them contains a target.
    sql`
      SELECT f.id AS "fileId", f.unit_id AS "unitId", u.name AS "unitName", v.id AS "volumeId",
        v.name AS "volumeName", substr(f.target, length(m.target) + 2) AS "relPath", f.content,
        f.rendered_secret AS "renderedSecret"
      FROM managed_file f
      JOIN unit u ON u.id = f.unit_id AND u.deleted_at IS NULL
      JOIN mount m ON m.unit_id = u.id AND m.read_only = 0
        AND substr(f.target, 1, length(m.target) + 1) = m.target || '/'
      JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
      WHERE f.kind = 'text' AND ${where}
      ORDER BY "relPath"
    `.pipe(Rows.all(Place)),
  );

export const placesOf = (unit: Ids.UnitId) =>
  ReadSql.use((sql) => select(sql`f.unit_id = ${unit}`));

export const placesIn = (volume: Ids.VolumeId) =>
  ReadSql.use((sql) => select(sql`v.id = ${volume}`));

export interface ManagedPath {
  readonly relPath: string;
  readonly owners: ReadonlyArray<Place>;
  /** A dropped secret is still in the file, until it is redacted or a new render replaces it. */
  readonly pending: boolean;
}

export const managedIn = Effect.fn("ManagedFiles.managedIn")(function* (volume: Ids.VolumeId) {
  const sql = yield* ReadSql;
  const places = yield* placesIn(volume);
  const rows = yield* sql`
    SELECT DISTINCT rel_path AS "relPath" FROM file_redaction WHERE volume_id = ${volume}
  `.pipe(Rows.all(Schema.Struct({ relPath: Schema.String })));
  const pending = Arr.map(rows, ({ relPath }) => relPath);
  const paths = Arr.dedupe([...Arr.map(places, ({ relPath }) => relPath), ...pending]);
  return Arr.map(paths.toSorted(), (relPath): ManagedPath => ({
    relPath,
    owners: Arr.filter(places, (place) => place.relPath === relPath),
    pending: pending.includes(relPath),
  }));
});

export const managedPathsIn = (volume: Ids.VolumeId) =>
  Effect.map(
    managedIn(volume),
    Arr.map(({ relPath }) => relPath),
  );

/**
 * The paths a backup leaves out, or a restore leaves as they are. A restore never writes a managed
 * path, as the next start renders it again.
 */
export const archiveOf = Effect.fn("ManagedFiles.archiveOf")(function* (
  volume: Ids.VolumeId,
  kind: "backup" | "restore",
) {
  const sql = yield* ReadSql;
  const including = yield* sql`
    SELECT count(*) AS count FROM volume WHERE id = ${volume} AND backup_managed_files = 1
  `.pipe(Rows.count);
  const managedFiles = kind === "backup" && including > 0;
  const paths = yield* managedIn(volume);
  const left = Arr.filter(paths, ({ pending }) => pending || !managedFiles);
  return { exclude: Arr.map(left, ({ relPath }) => relPath), managedFiles };
});

const isSamePlace = (a: Place, b: Place) => a.volumeId === b.volumeId && a.relPath === b.relPath;

class EditingFiles extends Context.Service<EditingFiles, { readonly unitId: Ids.UnitId }>()(
  "alloco/storage/EditingFiles",
) {}

export const editingUnit = Effect.map(EditingFiles, (edit) => edit.unitId);

/** Runs a change that may move or drop `unitId`'s files, and records the secrets it leaves behind. */
export const mutateInTx = Effect.fn("ManagedFiles.mutateInTx")(function* <A, E>(
  unitId: Ids.UnitId,
  body: Effect.Effect<A, E, Tx | EditingFiles>,
) {
  const sql = yield* WriteSql;
  const environment = yield* Environment.read(unitId);
  const before = yield* placesOf(unitId);
  const result = yield* Effect.provideService(body, EditingFiles, { unitId });
  const after = yield* placesOf(unitId);
  const now = yield* Clock.currentTimeMillis;
  for (const place of before) {
    const kept = after.some((each) => each.fileId === place.fileId && isSamePlace(each, place));
    if (kept || !place.renderedSecret) continue;
    yield* sql`
      INSERT INTO file_redaction (unit_id, volume_id, rel_path, redacted_content, created_at)
      VALUES (${unitId}, ${place.volumeId}, ${place.relPath},
        ${Templates.redact(place.content, Environment.effective(environment))}, ${now})
      ON CONFLICT (unit_id, volume_id, rel_path)
        DO UPDATE SET redacted_content = excluded.redacted_content
    `;
    yield* sql`UPDATE managed_file SET rendered_secret = 0 WHERE id = ${place.fileId}`;
  }
  return result;
});

export const refuseSharedPlaces = Effect.fn("ManagedFiles.refuseSharedPlaces")(function* (
  unit: Ids.UnitId,
) {
  for (const place of yield* placesOf(unit)) {
    if (inReserved(place.relPath)) {
      return yield* Conflict.make({
        code: "managed_file_conflict",
        detail: `${place.relPath}: This name is reserved for alloco. Choose another path.`,
      });
    }
    const there = yield* placesIn(place.volumeId);
    const other = there.find((each) => each.unitId !== unit && isSamePlace(each, place));
    if (other !== undefined) {
      return yield* Conflict.make({
        code: "managed_file_conflict",
        detail: `${other.unitName} already manages ${other.relPath} in ${other.volumeName}. Use another path.`,
      });
    }
  }
});
