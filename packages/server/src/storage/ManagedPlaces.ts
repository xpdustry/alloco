import { Ids } from "@alloco/contract";
import { inReserved } from "@alloco/worker/Leftovers.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Environment from "#catalog/Environment.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";
import { type Tx, WriteSql } from "#store/WriteSql.ts";

import * as Templates from "./Templates.ts";
import { longestPrefix, relativeTo } from "./VolumePaths.ts";

/**
 * Where one of a unit's managed files lands in a volume: under the deepest writable mount that
 * contains its target. Identified by volume and relative path, so it stays valid if mounts change.
 */
interface Place {
  readonly fileId: Ids.ManagedFileId;
  readonly unitId: Ids.UnitId;
  readonly volumeId: Ids.VolumeId;
  readonly relPath: string;
  /**
   * True if the file on disk contains a rendered secret (`rendered_secret = 1`) or its current
   * template references a secret variable. Such files are hidden from Files reads and default
   * backups.
   */
  readonly secret: boolean;
  /**
   * If a secret rendering was written to disk (`rendered_secret = 1`), lazily computes the
   * redacted replacement (`Templates.redact`) to write if the file is later dropped; else `null`.
   */
  readonly redacted: (() => string) | null;
}

const MountPlaceRow = Schema.Struct({
  volume_id: Ids.VolumeId,
  target: Schema.String,
  read_only: Schema.Literals([0, 1]),
});

const PlacedFileRow = Schema.Struct({
  id: Ids.ManagedFileId,
  target: Schema.String,
  rendered_secret: Schema.Literals([0, 1]),
  content: Schema.String,
});

const UnitRow = Schema.Struct({ unit_id: Ids.UnitId, name: Schema.String });

const PendingRow = Schema.Struct({ rel_path: Schema.String });

/**
 * Whether the template `content` references one of `secrets`. Unparseable templates count as yes.
 */
const fillsSecret = (content: string, secrets: ReadonlySet<string>) =>
  Result.match(Templates.namesOf(content), {
    onFailure: () => true,
    onSuccess: (names) => Arr.some(names, (name) => secrets.has(name)),
  });

/** Where each of `unit`'s managed files currently lands in a volume, in the caller's snapshot. */
export const placesOf = Effect.fn("ManagedFiles.placesOf")(function* (unit: Ids.UnitId) {
  const sql = yield* ReadSql;
  const mounts = yield* sql`
    SELECT m.volume_id, m.target, m.read_only FROM mount m
    JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
    JOIN unit u ON u.id = m.unit_id AND u.deleted_at IS NULL
    WHERE m.unit_id = ${unit}
  `.pipe(Rows.all(MountPlaceRow));
  if (mounts.length === 0) return [];
  const files = yield* sql`
    SELECT id, target, rendered_secret, content
    FROM managed_file WHERE unit_id = ${unit} AND kind = 'text'
  `.pipe(Rows.all(PlacedFileRow));
  const environment = yield* Environment.read(unit);
  const variables = Environment.effective(environment);
  const secrets = new Set(Arr.map(Environment.secretsOf(variables), ({ key }) => key));
  let plain: Map<string, string> | undefined;
  const plainOf = () => {
    if (plain !== undefined) return plain;
    plain = new Map(
      Arr.flatMap(variables, ({ key, value }) =>
        value.kind === "value" ? [[key, value.value] as const] : [],
      ),
    );
    return plain;
  };
  return Arr.filterMap(files, (file) => {
    const mount = longestPrefix(mounts, file.target, (row) => row.target);
    if (mount === undefined || mount.read_only === 1) return Result.failVoid;
    const renderedSecret = file.rendered_secret === 1;
    const secret = renderedSecret || fillsSecret(file.content, secrets);
    return Result.succeed<Place>({
      fileId: file.id,
      unitId: unit,
      volumeId: mount.volume_id,
      relPath: relativeTo(file.target, mount.target),
      secret,
      redacted: renderedSecret ? () => Templates.redact(file.content, plainOf(), secrets) : null,
    });
  });
});

/** Where every live unit's managed files currently land in `volume`. */
export const placesIn = Effect.fn("ManagedFiles.placesIn")(function* (volume: Ids.VolumeId) {
  const sql = yield* ReadSql;
  const units = yield* sql`
    SELECT DISTINCT m.unit_id, u.name FROM mount m
    JOIN unit u ON u.id = m.unit_id AND u.deleted_at IS NULL
    WHERE m.volume_id = ${volume} AND m.read_only = 0 ORDER BY u.name
  `.pipe(Rows.all(UnitRow));
  const places = yield* Effect.forEach(units, (unit) => placesOf(unit.unit_id), {
    concurrency: 1,
  });
  return Arr.filter(Arr.flatten(places), (place) => place.volumeId === volume);
});

const samePlace = (a: Place, b: Place) => a.volumeId === b.volumeId && a.relPath === b.relPath;

/** Pending redactions in `volume`: secret-holding paths that nothing manages anymore. */
const pendingIn = (volume: Ids.VolumeId) =>
  ReadSql.use((sql) =>
    sql`SELECT rel_path FROM file_redaction WHERE volume_id = ${volume}`.pipe(Rows.all(PendingRow)),
  );

const sortedPaths = (paths: ReadonlyArray<string>) => Arr.dedupe(paths).toSorted();

/**
 * Paths under `volume`'s root that hold (or may hold) a managed file, in the caller's snapshot:
 * every live unit's, plus secret-holding paths a change stopped managing (server deleted, mount
 * removed or moved, file dropped) until they are redacted. Each entry says whether its rendering
 * contains a secret. Files hides these paths from callers who cannot read the server's
 * configuration, and its archives exclude them.
 */
export const managedPlacesIn = Effect.fn("ManagedFiles.managedPlacesIn")(function* (
  volume: Ids.VolumeId,
) {
  const live = yield* placesIn(volume);
  const pending = yield* pendingIn(volume);
  const all = [
    ...Arr.map(live, (place) => ({ path: place.relPath, secret: place.secret })),
    ...Arr.map(pending, (row) => ({ path: row.rel_path, secret: true })),
  ];
  return Arr.map(sortedPaths(Arr.map(all, (place) => place.path)), (path) => ({
    path,
    secret: Arr.some(all, (place) => place.path === path && place.secret),
  }));
});

export const managedPathsIn = (volume: Ids.VolumeId) =>
  Effect.map(
    managedPlacesIn(volume),
    Arr.map((place) => place.path),
  );

/** How an archive is used: a backup (per the volume's setting) or a restore into the volume. */
type ArchiveUse =
  | { readonly kind: "backup"; readonly includeManagedFiles: boolean }
  | { readonly kind: "restore" };

/**
 * Paths an archive of a volume excludes, given currently managed paths (`live`) and pending
 * redactions (`pending`). Pending paths hold secrets and are never backed up. Live paths are
 * backed up as-is only if the volume includes managed files. A restore leaves all of them
 * untouched, whatever the archive contains, since the next fresh start rewrites them.
 */
const leftOutOf = (
  places: { readonly live: ReadonlyArray<string>; readonly pending: ReadonlyArray<string> },
  use: ArchiveUse,
): ReadonlyArray<string> =>
  sortedPaths(
    use.kind === "backup" && use.includeManagedFiles
      ? places.pending
      : [...places.live, ...places.pending],
  );

const SettingRow = Schema.Struct({ backup_managed_files: Schema.Literals([0, 1]) });

/**
 * In the caller's snapshot, the managed-file rules for archiving `volume`: for a backup, the
 * excluded paths and whether managed files are included; for a restore, the paths to leave alone.
 */
export const archiveOf = Effect.fn("ManagedFiles.archiveOf")(function* (
  volume: Ids.VolumeId,
  kind: ArchiveUse["kind"],
) {
  const sql = yield* ReadSql;
  const [setting] = yield* sql`
    SELECT backup_managed_files FROM volume WHERE id = ${volume}
  `.pipe(Rows.all(SettingRow));
  const includeManagedFiles = kind === "backup" && setting?.backup_managed_files === 1;
  const live = yield* placesIn(volume);
  const pending = yield* pendingIn(volume);
  const exclude = leftOutOf(
    {
      live: Arr.map(live, (place) => place.relPath),
      pending: Arr.map(pending, (row) => row.rel_path),
    },
    kind === "backup" ? { kind, includeManagedFiles } : { kind },
  );
  return { exclude, managedFiles: includeManagedFiles };
});

const recordRedactions = Effect.fn("ManagedFiles.recordRedactions")(function* (
  unit: Ids.UnitId,
  before: ReadonlyArray<Place>,
) {
  const sql = yield* WriteSql;
  const after = yield* placesOf(unit);
  const dropped = Arr.filter(
    before,
    (place) => !Arr.some(after, (kept) => place.fileId === kept.fileId && samePlace(place, kept)),
  );
  const now = yield* Clock.currentTimeMillis;
  for (const place of dropped) {
    if (place.redacted === null) continue;
    yield* sql`
      INSERT INTO file_redaction (unit_id, volume_id, rel_path, redacted_content, created_at)
      VALUES (${unit}, ${place.volumeId}, ${place.relPath}, ${place.redacted()}, ${now})
      ON CONFLICT (unit_id, volume_id, rel_path)
        DO UPDATE SET redacted_content = excluded.redacted_content
    `;
    yield* sql`UPDATE managed_file SET rendered_secret = 0 WHERE id = ${place.fileId}`;
  }
});

interface Shape {
  readonly unitId: Ids.UnitId;
}

class EditingFiles extends Context.Service<EditingFiles, Shape>()("alloco/storage/EditingFiles") {}

export const editingUnit = Effect.map(EditingFiles, (edit) => edit.unitId);

export const mutateInTx = Effect.fn("ManagedFiles.mutateInTx")(function* <A, E>(
  unitId: Ids.UnitId,
  body: Effect.Effect<A, E, Tx | EditingFiles>,
) {
  const before = yield* placesOf(unitId);
  const result = yield* Effect.provideService(body, EditingFiles, { unitId });
  yield* recordRedactions(unitId, before);
  return result;
});

export const refuseSharedPlaces = Effect.fn("ManagedFiles.refuseSharedPlaces")(function* (
  unit: Ids.UnitId,
) {
  const sql = yield* ReadSql;
  const own = yield* placesOf(unit);
  const reserved = Arr.findFirst(own, (place) => inReserved(place.relPath));
  if (Option.isSome(reserved)) {
    return yield* Conflict.make({
      code: "managed_file_conflict",
      detail: `${reserved.value.relPath}: This name is reserved for alloco. Choose another path.`,
    });
  }
  for (const volume of Arr.dedupe(Arr.map(own, (place) => place.volumeId))) {
    const there = yield* placesIn(volume);
    const others = Arr.filter(there, (place) => place.unitId !== unit);
    const clash = Arr.findFirst(others, (other) =>
      Arr.some(own, (place) => samePlace(place, other)),
    );
    if (Option.isNone(clash)) continue;
    const names = yield* sql`
      SELECT u.name AS unit_name, v.name AS volume_name FROM unit u, volume v
      WHERE u.id = ${clash.value.unitId} AND v.id = ${volume}
    `.pipe(Rows.one(Schema.Struct({ unit_name: Schema.String, volume_name: Schema.String })));
    return yield* Conflict.make({
      code: "managed_file_conflict",
      detail: `${names.unit_name} already manages ${clash.value.relPath} in ${names.volume_name}. Use another path.`,
    });
  }
});
