/**
 * Managed files: files whose entire content alloco owns for a unit.
 * - Inside a volume the unit mounts: written into the volume before every start, as the volume's
 *   owner, using the same descriptor-anchored host calls and room checks as Files saves. They are
 *   excluded from the volume's backups unless the volume opts in (`archiveOf`).
 * - Outside every volume: rendered under `managedDir` and bind-mounted read-only. `alloco install`
 *   uses the host's /run. A file containing a secret requires tmpfs or ramfs.
 */
import { Access, FileMode, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import {
  Authorizer,
  type Need,
  type ReadFailure,
  type RunFailure,
  type Seen,
} from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import type { Viewer } from "#access/Policy.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Builtins from "#catalog/Builtins.ts";
import * as Environment from "#catalog/Environment.ts";
import { desiredRecipe, optionalVariables, unsealedSecret } from "#catalog/RecipeRevisions.ts";
import * as UnitConfig from "#catalog/UnitConfig.ts";
import type { Mount } from "#engine/Objects.ts";
import type { HostFsError, SymlinkRefused } from "#host/Errors.ts";
import { Host } from "#host/Host.ts";
import {
  type ContainerGid,
  type ContainerUid,
  HOST_ROOT_GID,
  HOST_ROOT_UID,
  remapGid,
  remapUid,
} from "#host/Ownership.ts";
import { type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import {
  type SecretDecryptError,
  type SecretNotFound,
  type StoreFailure,
  NotFound,
  Conflict,
  Invalid,
} from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import { inReserved } from "#worker/contained/Leftovers.ts";

import { type FilesOverDiskLimit, FilesPathRefused, type TemplateError } from "./Errors.ts";
import * as PathAccess from "./files/PathAccess.ts";
import { type Measure, notReserved, notRoot, refused, writable } from "./files/PathAccess.ts";
import { isBelow, isNormalizedTarget, longestPrefix, relativeTo } from "./Paths.ts";
import * as Templates from "./Templates.ts";
import { MAX_MANAGED_FILE_BYTES, utf8Length } from "./Templates.ts";
import * as TemplateSources from "./TemplateSources.ts";
import type { TemplateInputs } from "./TemplateSources.ts";
import { projectNeeds, readUnitConfig, unitChanged, unitOfScope } from "./UnitConfigAccess.ts";
import { VolumeWrites } from "./VolumeWrites.ts";

/** Files above this size are badged as large in the panel. */
const LARGE_BYTES = 1024 * 1024;

const ROOT_ONLY_DIR = FileMode.of({ owner: { r: true, w: true, x: true } });
/** A plain rendering: owned by root, readable by anyone in the container. */
const PLAIN = FileMode.of({ owner: { r: true, w: true }, group: { r: true }, other: { r: true } });
const PLAIN_EXECUTABLE = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});
/** A rendering that contains a secret: readable only by the unit's user, and read-only. */
const SECRET = FileMode.of({ owner: { r: true } });
const SECRET_EXECUTABLE = FileMode.of({ owner: { r: true, x: true } });
/**
 * In a shared volume, the share group can also read a secret, since its servers run in that group.
 */
const SHARED_SECRET = FileMode.of({ owner: { r: true }, group: { r: true } });
const SHARED_SECRET_EXECUTABLE = FileMode.of({
  owner: { r: true, x: true },
  group: { r: true, x: true },
});

const modeOf = (executable: boolean, containsSecret: boolean): FileMode.FileMode => {
  if (containsSecret) return executable ? SECRET_EXECUTABLE : SECRET;
  return executable ? PLAIN_EXECUTABLE : PLAIN;
};

const volumeModeOf = (executable: boolean, containsSecret: boolean, shared: boolean) => {
  if (!shared) return modeOf(executable, containsSecret);
  if (containsSecret) return executable ? SHARED_SECRET_EXECUTABLE : SHARED_SECRET;
  return FileMode.withGroupWrite(modeOf(executable, false));
};
/** Where `alloco install` keeps managed files outside volumes: in memory, under the host's `/run`. */
export const DEFAULT_MANAGED_DIR = "/run/alloco-managed";

interface ManagedFile {
  readonly id: Ids.ManagedFileId;
  readonly unitId: Ids.UnitId;
  readonly target: string;
  readonly executable: boolean;
  /** The template, never the rendering, so it never contains secret values. */
  readonly content: string;
  readonly bytes: number;
  readonly large: boolean;
  readonly revision: number;
  readonly createdAt: DateTime.Utc;
}

interface ManagedFileCreate {
  readonly target: string;
  readonly content: string;
  readonly executable?: boolean | undefined;
}

interface ManagedFileUpdate {
  readonly content?: string | undefined;
  readonly executable?: boolean | undefined;
  readonly revision?: number | undefined;
}

interface ManagedFilePreview {
  readonly content: string;
  readonly containsSecret: boolean;
}

/**
 * The user the unit's container runs as, and the `userns-remap` offset if the engine remaps ids.
 */
interface UnitUser {
  readonly uid: ContainerUid;
  readonly gid: ContainerGid;
  readonly usernsRemapOffset?: number | undefined;
}

interface Materialized {
  readonly fileId: Ids.ManagedFileId;
  readonly mount: Extract<Mount, { readonly type: "file" }>;
  readonly containsSecret: boolean;
}

/**
 * Where one of a unit's managed files lands in a volume: under the deepest writable mount that
 * contains its target. Identified by volume and relative path, so it stays valid if mounts change.
 */
export interface Place {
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

type WriteFailure = Conflict | Invalid | NotFound | TemplateError;

type RenderFailure = TemplateError | Invalid | SecretNotFound | SecretDecryptError | StoreFailure;

type LandFailure =
  | RenderFailure
  | CommitFailure
  | FilesPathRefused
  | FilesOverDiskLimit
  | HostFsError
  | SymlinkRefused
  | Measure;

interface Shape {
  readonly list: (
    principal: Principal,
    unit: Ids.UnitId,
  ) => Effect.Effect<Seen<ReadonlyArray<ManagedFile>>, ReadFailure<Forbidden | NotFound>>;
  /**
   * Renders the draft `content` as the unit's next start would, writing nothing. Secrets are never
   * decrypted: each shows as `Templates.SECRET_MASK`. A project's variable is as unknown as a typo
   * to a caller without `settings.read` on the project.
   */
  readonly preview: (
    principal: Principal,
    unit: Ids.UnitId,
    content: string,
  ) => Effect.Effect<
    ManagedFilePreview,
    ReadFailure<Forbidden | NotFound | Conflict | Invalid | TemplateError>
  >;
  readonly create: (
    principal: Principal,
    unit: Ids.UnitId,
    input: ManagedFileCreate,
  ) => Effect.Effect<ManagedFile, RunFailure<WriteFailure>>;
  readonly update: (
    principal: Principal,
    unit: Ids.UnitId,
    file: Ids.ManagedFileId,
    input: ManagedFileUpdate,
  ) => Effect.Effect<ManagedFile, RunFailure<WriteFailure>>;
  /**
   * Deletes the managed file's row. If its rendering in a volume contained a secret, the file is
   * then redacted in place (`redactDropped`). If the host refuses the overwrite, the redaction
   * stays recorded (and the path stays out of backups) for the next pass. A plain or
   * never-rendered file is left in its volume unchanged.
   */
  readonly delete: (
    principal: Principal,
    unit: Ids.UnitId,
    file: Ids.ManagedFileId,
    /** The revision the caller read; the delete is refused if the file has changed since. */
    revision?: number,
  ) => Effect.Effect<
    void,
    RunFailure<NotFound | Conflict> | SymlinkRefused | HostFsError | StoreFailure | CommitFailure
  >;
  /**
   * Before a start, for files outside every mounted volume: renders and atomically writes each
   * source file (`0400`, or `0500` if executable, owned by the unit's uid when it contains a
   * secret) and returns the read-only bind mounts for the container. Refuses
   * (`unit_not_startable`) to write a rendered secret unless `managedDir` is in memory.
   */
  readonly materialize: (
    unit: Ids.UnitId,
    inputs: TemplateInputs,
    user: UnitUser,
  ) => Effect.Effect<
    ReadonlyArray<Materialized>,
    RenderFailure | Conflict | HostFsError | SymlinkRefused
  >;
  /**
   * Before a start, under the volumes' start locks: renders every file inside a mounted volume and
   * writes it there as the volume's owner. The start fails before anything runs if a target is a
   * symlink, passes through one, is a directory, is the mount point itself, is on a read-only
   * mount, or does not fit in the volume.
   */
  readonly writeIntoVolumes: (
    unit: Ids.UnitId,
    inputs: TemplateInputs,
  ) => Effect.Effect<void, LandFailure>;
  /**
   * Redacts secret-holding files that saved changes to `unit` stopped managing
   * (`recordRedactions`). A regular file at the recorded volume and path is overwritten with its
   * redacted text, unless some unit manages that path again. A missing path, a symlink or a
   * directory is left alone. A file in a volume held by an operation other than the caller's
   * `operationId` is skipped until the next call. Runs whether or not the server is running.
   */
  readonly redactDropped: (
    unit: Ids.UnitId,
    operationId: Ids.OperationId | null,
  ) => Effect.Effect<void, SymlinkRefused | HostFsError | StoreFailure | CommitFailure>;
  /**
   * A container from an older installation can still bind the previous managed directory.
   */
  readonly ownsSource: (unit: Ids.UnitId, source: string) => boolean;
  /**
   * Checks that every bind source exists before a start (a missing one fails in `runc`). With
   * `mounted`, checks the sources the container was created with; otherwise checks every current
   * file, because files added since the container was created are not bound yet.
   */
  readonly verifySources: (
    unit: Ids.UnitId,
    mounted?: ReadonlyArray<string>,
  ) => Effect.Effect<void, NotFound | SymlinkRefused | HostFsError | StoreFailure>;
  /**
   * After the unit's container is replaced: removes every host source except `bound` (the
   * sources the new container binds). It does not use the unit's current files, because a file
   * deleted after the new container was built is still bound by it; that source is removed with
   * the next replacement or with the unit.
   */
  readonly pruneSources: (
    unit: Ids.UnitId,
    bound: ReadonlyArray<string>,
  ) => Effect.Effect<void, SymlinkRefused | HostFsError>;
  /** After the unit has no containers left: removes all its host sources and their directory. */
  readonly removeSources: (unit: Ids.UnitId) => Effect.Effect<void, SymlinkRefused | HostFsError>;
}

export class ManagedFiles extends Context.Service<ManagedFiles, Shape>()(
  "alloco/storage/ManagedFiles",
) {}

const FileRow = Schema.Struct({
  id: Ids.ManagedFileId,
  unit_id: Ids.UnitId,
  target: Schema.String,
  executable: Schema.Literals([0, 1]),
  content: Schema.String,
  revision: Schema.Int,
  created_at: Schema.Int,
});

const encoder = new TextEncoder();

const fileOf = (row: typeof FileRow.Type): ManagedFile => {
  const bytes = utf8Length(row.content);
  return {
    id: row.id,
    unitId: row.unit_id,
    target: row.target,
    executable: row.executable === 1,
    content: row.content,
    bytes,
    large: bytes > LARGE_BYTES,
    revision: row.revision,
    createdAt: DateTime.makeUnsafe(row.created_at),
  };
};

const selectFiles = (unit: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT id, unit_id, target, executable, content, revision, created_at
      FROM managed_file WHERE unit_id = ${unit} AND kind = 'text' ORDER BY target
    `.pipe(Rows.all(FileRow), Effect.map(Arr.map(fileOf))),
  );

const fetchFile = (unit: Ids.UnitId, file: Ids.ManagedFileId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT id, unit_id, target, executable, content, revision, created_at
      FROM managed_file WHERE id = ${file} AND unit_id = ${unit} AND kind = 'text'
    `.pipe(
      Rows.oneOr(FileRow, () => NotFound.make({ resource: file })),
      Effect.map(fileOf),
    ),
  );

const checkContent = Effect.fn("ManagedFiles.checkContent")(function* (content: string) {
  const bytes = utf8Length(content);
  if (bytes > MAX_MANAGED_FILE_BYTES) {
    return yield* Invalid.make({
      code: "managed_file_too_large",
      detail: `This managed file is ${bytes} bytes. The limit is ${MAX_MANAGED_FILE_BYTES} UTF-8 bytes.`,
    });
  }
  yield* Effect.fromResult(Templates.parse(content));
});

/** Refuses a target already used by another managed file or a key patch. */
const refuseTakenTarget = Effect.fn("ManagedFiles.refuseTakenTarget")(function* (
  unit: Ids.UnitId,
  target: string,
) {
  if (!isNormalizedTarget(target)) {
    return yield* Conflict.make({
      code: "managed_file_conflict",
      detail: `${target}: ${"Use an absolute, normalized file path."}`,
    });
  }
  const sql = yield* SqlClient.SqlClient;
  const files = yield* sql`
    SELECT count(*) AS count FROM managed_file WHERE unit_id = ${unit} AND target = ${target}
  `.pipe(Rows.count);
  if (files > 0)
    return yield* Conflict.make({
      code: "managed_file_conflict",
      detail: `${target}: ${"Another managed file has this target."}`,
    });
  const patches = yield* sql`
    SELECT count(*) AS count FROM key_patch WHERE unit_id = ${unit} AND target = ${target}
  `.pipe(Rows.count);
  if (patches > 0) {
    return yield* Conflict.make({
      code: "managed_file_conflict",
      detail: `${target}: ${"Managed keys already patch this file."}`,
    });
  }
});

const MountTargetRow = Schema.Struct({ target: Schema.String });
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
const MarkRow = Schema.Struct({ rendered_secret: Schema.Literals([0, 1]) });
const RedactionIdRow = Schema.Struct({ id: Schema.Int });

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);

/**
 * Whether the template `content` references one of `secrets`. Unparseable templates count as yes.
 */
const fillsSecret = (content: string, secrets: ReadonlySet<string>) =>
  Result.match(Templates.namesOf(content), {
    onFailure: () => true,
    onSuccess: (names) => Arr.some(names, (name) => secrets.has(name)),
  });

const mountTargetsOf = (unit: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT m.target FROM mount m JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
      WHERE m.unit_id = ${unit}
    `.pipe(Rows.all(MountTargetRow)),
  );

/** Where each of `unit`'s managed files currently lands in a volume, in the caller's snapshot. */
export const placesOf = Effect.fn("ManagedFiles.placesOf")(function* (unit: Ids.UnitId) {
  const sql = yield* SqlClient.SqlClient;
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
const placesIn = Effect.fn("ManagedFiles.placesIn")(function* (volume: Ids.VolumeId) {
  const sql = yield* SqlClient.SqlClient;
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
  SqlClient.SqlClient.use((sql) =>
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

/** `managedPlacesIn`'s paths. */
export const managedPathsIn = (volume: Ids.VolumeId) =>
  Effect.map(
    managedPlacesIn(volume),
    Arr.map((place) => place.path),
  );

/** How an archive is used: a backup (per the volume's setting) or a restore into the volume. */
export type ArchiveUse =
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
  const sql = yield* SqlClient.SqlClient;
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

/** Units (including deleted ones) with pending redactions for `redactDropped`. */
export const unitsWithDueRedactions = SqlClient.SqlClient.use((sql) =>
  sql`SELECT DISTINCT unit_id FROM file_redaction ORDER BY unit_id`.pipe(
    Rows.all(Schema.Struct({ unit_id: Ids.UnitId })),
    Effect.map(Arr.map((row) => row.unit_id)),
  ),
);

/**
 * Call in the caller's transaction after a change to `unit` has written. For each place in
 * `before` (read earlier in the same transaction) that held a rendered secret and is no longer
 * managed by the unit, records a `file_redactions` row with the redacted text for `redactDropped`
 * to write. Plain and never-rendered files are left as they are. Callers only record redactions
 * in the commit that saves the change, so each redaction is due as soon as it exists.
 * `redactDropped` skips a place that another unit now manages.
 */
export const recordRedactions = Effect.fn("ManagedFiles.recordRedactions")(function* (
  unit: Ids.UnitId,
  before: ReadonlyArray<Place>,
) {
  const sql = yield* SqlClient.SqlClient;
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
    // If the file still exists on the unit (moved to another volume or off a mount), clear its
    // rendered_secret flag so it is not treated as already rendered at the new location.
    yield* sql`UPDATE managed_file SET rendered_secret = 0 WHERE id = ${place.fileId}`;
  }
});

/**
 * In the caller's transaction: refuses if a managed file of `unit` lands at the same place as
 * another live unit's in a shared volume (each start would overwrite the other's), or on a name
 * alloco reserves at a volume's root for its own files.
 */
export const refuseSharedPlaces = Effect.fn("ManagedFiles.refuseSharedPlaces")(function* (
  unit: Ids.UnitId,
) {
  const sql = yield* SqlClient.SqlClient;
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

const ProjectRow = Schema.Struct({ project_id: Ids.ProjectId });

/** Hide inherited names as well as their values from server-only readers. */
const previewEnvironment = Effect.fn("ManagedFiles.previewEnvironment")(function* (
  viewer: Viewer,
  unit: Ids.UnitId,
) {
  const environment = yield* Environment.read(unit);
  if (environment.project.length === 0) return { environment, hidden: undefined };
  const sql = yield* SqlClient.SqlClient;
  const { project_id: project } = yield* sql`
    SELECT project_id FROM unit WHERE id = ${unit}
  `.pipe(Rows.one(ProjectRow));
  const decision = yield* viewer.decide({
    action: "config.read",
    targets: { scope: Access.projectScope(project) },
  });
  if (decision.status === "allow") return { environment, hidden: undefined };
  return {
    environment: { own: environment.own, project: [] },
    hidden: new Set(Arr.map(environment.project, ({ key }) => key)),
  };
});

/**
 * What saving `content` on `unit` takes: the right to read its secrets too where it names one, or
 * the file would hand it over. The project's counts under a plain value of the server's own, which
 * the same right to its settings could remove later. Someone who may not read the settings is not
 * told which names are secret. A name the project holds takes the project's rights as well.
 */
const needsOf = Effect.fn("ManagedFiles.needsOf")(function* (
  viewer: Viewer,
  unit: Ids.UnitId,
  content: string | undefined,
) {
  type Action = "config.write" | "config.read" | "secret.reveal";
  const targets = { scope: Access.unitScope(unit) };
  const edits: Need<Action> = { action: "config.write", targets };
  const reveals: Need<Action> = { action: "secret.reveal", targets };
  // A template that does not parse is refused as one, once the call is allowed.
  const names =
    content === undefined
      ? []
      : Result.getOrElse(Templates.namesOf(content), (): ReadonlyArray<string> => []);
  if (names.length === 0) return Arr.of(edits);
  const { own, project } = yield* Environment.read(unit);
  const projects: ReadonlyArray<Need<Action>> = yield* projectNeeds(unit, project, names);
  const reads = yield* viewer.decide({ action: "config.read", targets });
  if (reads.status === "deny") return Arr.make(edits, ...projects);
  const secrets = Environment.secretsOf([...own, ...project]);
  return Arr.some(secrets, ({ key }) => names.includes(key))
    ? Arr.make(edits, reveals, ...projects)
    : Arr.make(edits, ...projects);
});

export interface Options {
  readonly managedDir?: string;
  /** The engine's `userns-remap` offset, applied to owner ids of files written into volumes. */
  readonly usernsRemapOffset?: number;
}

const make = Effect.fn("ManagedFiles.make")(function* (options: Options = {}) {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const host = yield* Host;
  const writes = yield* VolumeWrites;
  const commits = yield* CommitCoordinator;
  const access = yield* PathAccess.make(options.usernsRemapOffset);
  const sources = yield* TemplateSources.make;
  const managedDir = options.managedDir ?? DEFAULT_MANAGED_DIR;
  const unitDir = (unit: Ids.UnitId) => `${managedDir}/${unit}`;
  const sourceOf = (file: ManagedFile) => `${unitDir(file.unitId)}/${file.id}`;

  const list: Shape["list"] = (principal, unit) =>
    readUnitConfig(authorizer, principal, unit, selectFiles(unit));

  const preview: Shape["preview"] = Effect.fn("ManagedFiles.preview")(
    function* (principal, unit, content) {
      const seen = yield* authorizer.read(
        principal,
        Effect.fnUntraced(function* (viewer) {
          yield* viewer.require("config.read", { scope: Access.unitScope(unit) });
          yield* checkContent(content);
          const parsed = yield* Effect.fromResult(Templates.namesOf(content));
          const names = new Set(parsed);
          const { environment, hidden } = yield* previewEnvironment(viewer, unit);
          const builtins = yield* Builtins.read(unit, "all");
          if (Option.isNone(builtins)) return yield* NotFound.make({ resource: unit });
          const recipe = yield* desiredRecipe(unit);
          const used = Arr.filter(Environment.effective(environment), ({ key }) => names.has(key));
          const unsealed = Option.flatMap(recipe, (found) => unsealedSecret(found, used));
          if (Option.isSome(unsealed)) {
            return yield* Conflict.make({
              code: "unit_not_startable",
              detail: `Set ${unsealed.value.key} as a secret before using it in a file.`,
            });
          }
          return {
            hidden,
            builtins: builtins.value,
            environment,
            optional: Option.getOrUndefined(Option.map(recipe, optionalVariables)),
          };
        }),
      );
      const templates = yield* sources.load(unit, seen.value, false).pipe(
        // Nothing is decrypted without `reveal`.
        Effect.catchTags({ SecretNotFound: Effect.die, SecretDecryptError: Effect.die }),
      );
      return yield* Effect.fromResult(
        Templates.preview(content, { ...templates, hidden: seen.value.hidden }),
      );
    },
  );

  const create: Shape["create"] = (principal, unit, input) =>
    authorizer.runNeeding(
      principal,
      (viewer) => needsOf(viewer, unit, input.content),
      Effect.fn("ManagedFiles.create")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const unit = yield* unitOfScope(proof.targets.scope);
        const executable = input.executable === true;
        yield* checkContent(input.content);
        yield* refuseTakenTarget(unit, input.target);
        const id = yield* Ids.make("mfl");
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          INSERT INTO managed_file
            (id, unit_id, target, kind, executable, content, created_at, updated_at)
          VALUES (${id}, ${unit}, ${input.target}, 'text', ${executable ? 1 : 0},
            ${input.content}, ${now}, ${now})
        `;
        yield* refuseSharedPlaces(unit);
        const created = yield* fetchFile(unit, id);
        return {
          result: created,
          events: [unitChanged(unit, now)],
        };
      }),
    );

  const update: Shape["update"] = (principal, unit, file, input) =>
    authorizer.runNeeding(
      principal,
      (viewer) => needsOf(viewer, unit, input.content),
      Effect.fn("ManagedFiles.update")(function* (proof) {
        const sql = yield* SqlClient.SqlClient;
        const unit = yield* unitOfScope(proof.targets.scope);
        const current = yield* fetchFile(unit, file);
        if (input.revision !== undefined && input.revision !== current.revision) {
          return yield* Conflict.make({
            code: "stale_revision",
            detail: `${current.target}: The file changed (revision ${current.revision}, requested ${input.revision}). Reload and retry.`,
          });
        }
        const content = input.content ?? current.content;
        const executable = input.executable ?? current.executable;
        // Text saved before may break today's rules: it stays editable around.
        if (input.content !== undefined) yield* checkContent(content);
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          UPDATE managed_file SET content = ${content}, executable = ${executable ? 1 : 0},
            revision = revision + 1, updated_at = ${now}
          WHERE id = ${current.id}
        `;
        return {
          result: yield* fetchFile(unit, file),
          events: [unitChanged(unit, now)],
        };
      }),
    );

  const pruneSources: Shape["pruneSources"] = Effect.fn("ManagedFiles.pruneSources")(
    function* (unit, bound) {
      const own = `${unitDir(unit)}/`;
      const kept = new Set<string>(
        Arr.filterMap(bound, (source) =>
          Str.startsWith(own)(source) ? Result.succeed(source.slice(own.length)) : Result.failVoid,
        ),
      );
      // The directory holds at most one source per file any container of the unit has bound.
      const listed = yield* host.listDir(managedDir, unit, { limit: Number.MAX_SAFE_INTEGER });
      if (listed._tag !== "listed") return;
      for (const entry of listed.entries) {
        if (!kept.has(entry.name)) yield* host.removePath(managedDir, `${unit}/${entry.name}`);
      }
    },
  );

  const removeSources: Shape["removeSources"] = (unit) =>
    Effect.asVoid(host.removeTreeAt(managedDir, unit));

  const hasContainer = (unit: Ids.UnitId) =>
    readDb
      .read(
        SqlClient.SqlClient.use((sql) =>
          sql`
            SELECT count(*) AS count FROM unit
            WHERE id = ${unit} AND deleted_at IS NULL AND applied_container_id IS NOT NULL
          `.pipe(Rows.count),
        ),
      )
      .pipe(Effect.map((count) => count > 0));

  const RedactionRow = Schema.Struct({
    id: Schema.Int,
    volume_id: Ids.VolumeId,
    rel_path: Schema.String,
    redacted_content: Schema.String,
    directory: Schema.NullOr(Schema.String),
    held_by: Schema.NullOr(Ids.OperationId),
  });

  const dueRedactions = (unit: Ids.UnitId) =>
    SqlClient.SqlClient.use((sql) =>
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
        const sql = yield* SqlClient.SqlClient;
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

  const remove: Shape["delete"] = Effect.fn("ManagedFiles.delete")(
    function* (principal, unit, file, revision) {
      const ran = yield* authorizer.run(
        principal,
        "config.write",
        { scope: Access.unitScope(unit) },
        Effect.fn("ManagedFiles.deleteBody")(function* (proof) {
          const sql = yield* SqlClient.SqlClient;
          const unit = yield* unitOfScope(proof.targets.scope);
          const current = yield* fetchFile(unit, file);
          if (revision !== undefined && revision !== current.revision) {
            return yield* Conflict.make({
              code: "stale_revision",
              detail: `${current.target}: The file changed (revision ${current.revision}, requested ${revision}). Reload and retry.`,
            });
          }
          const before = yield* placesOf(unit);
          yield* sql`DELETE FROM managed_file WHERE id = ${current.id}`;
          yield* recordRedactions(unit, before);
          const now = yield* Clock.currentTimeMillis;
          return { result: current, events: [unitChanged(unit, now)] };
        }),
      );
      // The row is deleted as requested; if redaction fails, the secret on disk waits for the next
      // pass.
      yield* redactDropped(ran.unitId, null).pipe(
        Effect.catchTags({
          HostFsError: (error) =>
            Effect.logWarning("a dropped secret file stayed in its volume", error),
        }),
      );
    },
  );

  const filesOf = Effect.fn("ManagedFiles.filesOf")(function* (
    unit: Ids.UnitId,
    inVolume: boolean,
  ) {
    const [files, mounts] = yield* readDb.read(
      Effect.all([selectFiles(unit), mountTargetsOf(unit)], { concurrency: 1 }),
    );
    return Arr.filter(
      files,
      (file) =>
        Arr.some(mounts, ({ target }) => file.target === target || isBelow(file.target, target)) ===
        inVolume,
    );
  });

  const renderAll = Effect.fn("ManagedFiles.renderAll")(function* (
    unit: Ids.UnitId,
    files: ReadonlyArray<ManagedFile>,
    inputs: TemplateInputs,
  ) {
    if (files.length === 0) return [];
    // Secrets are decrypted only for a unit whose files fill something in.
    const reveal = Arr.some(files, (file) => Templates.fillsValues(file.content));
    const templates = yield* sources.load(unit, inputs, reveal);
    return yield* Effect.forEach(
      files,
      Effect.fnUntraced(function* (file) {
        const rendered = yield* Effect.fromResult(Templates.renderForHost(file.content, templates));
        const content = encoder.encode(Redacted.value(rendered.content));
        return { file, content, containsSecret: rendered.containsSecret };
      }),
      { concurrency: 1 },
    );
  });

  const materialize: Shape["materialize"] = Effect.fn("ManagedFiles.materialize")(
    function* (unit, inputs, user) {
      const files = yield* filesOf(unit, false);
      if (files.length === 0) return [];
      const rendered = yield* renderAll(unit, files, inputs);
      const rootOnly = { uid: HOST_ROOT_UID, gid: HOST_ROOT_GID, mode: ROOT_ONLY_DIR };
      yield* host.ensureVolumeDir(managedDir, rootOnly);
      const secret = Arr.findFirst(rendered, (each) => each.containsSecret);
      if (Option.isSome(secret) && !(yield* host.inMemory(managedDir))) {
        return yield* Conflict.make({
          code: "unit_not_startable",
          detail: `${secret.value.file.target} holds a secret, and this node keeps managed files on a disk at ${managedDir}. Mount the managed directory on tmpfs.`,
        });
      }
      yield* host.ensureVolumeDir(unitDir(unit), rootOnly);
      const userOffset = user.usernsRemapOffset ?? 0;
      return yield* Effect.forEach(
        rendered,
        Effect.fnUntraced(function* ({ file, content, containsSecret }) {
          const mode = modeOf(file.executable, containsSecret);
          const write = containsSecret
            ? { mode, uid: remapUid(user.uid, userOffset), gid: remapGid(user.gid, userOffset) }
            : { mode, uid: HOST_ROOT_UID, gid: HOST_ROOT_GID };
          yield* host.writeFileAt(managedDir, `${unit}/${file.id}`, content, write);
          const source = sourceOf(file);
          const materialized: Materialized = {
            fileId: file.id,
            mount: { type: "file", source, target: file.target },
            containsSecret,
          };
          return materialized;
        }),
        { concurrency: 1 },
      );
    },
  );

  /**
   * The only way a managed file is written into its volume, the same way Files saves a file:
   * creates missing parent folders owned by the volume's owner, and checks the volume's free room
   * under its serial write gate.
   *
   * What must hold wherever the node stops and whatever else runs meanwhile:
   * 1. A rendered secret on disk has a file row placed there with `rendered_secret = 1`, or a
   *    pending redaction at its path.
   * 2. alloco overwrites only what a render of its own replaced: a person's file that no render
   *    landed over is never redacted. Two exceptions: a node stopped between the mark and the end
   *    of the write keeps the mark, since nothing on disk says whether the write landed, so a
   *    file dropped before its next start is redacted whatever lies there. So does a failed write
   *    whose path cannot be read back, or whose mark the store refuses to lower.
   * 3. A start goes ahead only once each file that still exists and still lands at a writable
   *    place holds its render there. A file deleted, or moved off that place, is skipped: the
   *    move already asks for a restart.
   *
   * The whole landing (mark, write, finish) runs under the volume's serial gate, which every
   * redaction takes as well, so no redaction runs inside it. Once marked it runs to its end: a
   * person pressing Stop meanwhile waits for this one file. Commits that drop, edit or move files
   * and mounts do not take the gate; each step re-reads what they may have changed meanwhile.
   */
  const landInVolume = Effect.fn("ManagedFiles.landInVolume")(function* (
    unit: Ids.UnitId,
    file: ManagedFile,
    content: Uint8Array,
    containsSecret: boolean,
  ) {
    const located = yield* PathAccess.resolve(unit, file.target).pipe(
      Effect.flatMap(writable),
      Effect.flatMap(notRoot),
      Effect.flatMap(notReserved),
      readDb.read,
    );
    const { directory, relPath, volume } = located;
    const shared = volume.shareGroupGid !== null;
    const ids = access.hostOwnerOf(located);
    const parent = Arr.join(Arr.dropRight(Str.split(relPath, "/"), 1), "/");
    /** In the caller's transaction: the file's mark while it still lands here, writable; else null. */
    const markHere = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [row] = yield* sql`
        SELECT rendered_secret FROM managed_file WHERE id = ${file.id}
      `.pipe(Rows.all(MarkRow));
      if (row === undefined) return null;
      const now = yield* PathAccess.resolve(unit, file.target).pipe(
        Effect.catchTags({ FilesPathRefused: () => Effect.succeed(null) }),
      );
      const here =
        now !== null && !now.readOnly && now.volume.id === volume.id && now.relPath === relPath;
      return here ? row.rendered_secret === 1 : null;
    });
    /**
     * Right before the write: whether the file still lands here, whatever its revision. A secret
     * render is marked, so a node stopped mid-write still redacts the file once it is dropped.
     * Notes the redactions already pending at the path, for `unmark`.
     */
    const mark = commits.commit(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const marked = yield* markHere;
        if (marked === null) return { result: null };
        const pending = yield* sql`
          SELECT id FROM file_redaction WHERE volume_id = ${volume.id} AND rel_path = ${relPath}
        `.pipe(Rows.all(RedactionIdRow));
        const raised = containsSecret && !marked;
        if (raised) yield* sql`UPDATE managed_file SET rendered_secret = 1 WHERE id = ${file.id}`;
        return { result: { raised, pending: Arr.map(pending, (row) => row.id) } };
      }),
    );
    /**
     * After the write: this render lies there now, so the mark says whether it holds a secret, and
     * older redactions at the path are done. Only while the file still lands here: a drop or move
     * meanwhile recorded a redaction for this very render.
     */
    const finish = commits.commit(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        if ((yield* markHere) === null) return { result: undefined };
        yield* sql`
          UPDATE managed_file SET rendered_secret = ${containsSecret ? 1 : 0} WHERE id = ${file.id}
        `;
        yield* sql`
          DELETE FROM file_redaction WHERE volume_id = ${volume.id} AND rel_path = ${relPath}
        `;
        return { result: undefined };
      }),
    );
    /**
     * A write that failed after `mark` raised it: reads the path back. Holding this render, it
     * landed after all. Holding anything else (no file, another size, a folder or a link), the mark
     * is lowered again, and so are redactions recorded meanwhile because of it, so dropping the
     * file leaves that content alone. When the host cannot tell, the mark stays.
     */
    const unmark = Effect.fn("ManagedFiles.unmark")(
      function* (pending: ReadonlyArray<number>) {
        const there = yield* host.readFile(directory, relPath, { maxBytes: content.length }).pipe(
          Effect.map(Option.map((read) => read.content)),
          Effect.catchTags({
            FileUnreadable: () => Effect.succeedNone,
            SymlinkRefused: () => Effect.succeedNone,
          }),
        );
        if (Option.isSome(there) && sameBytes(there.value, content)) return;
        yield* commits.commit(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE managed_file SET rendered_secret = 0 WHERE id = ${file.id}`;
            yield* sql`
              DELETE FROM file_redaction WHERE volume_id = ${volume.id} AND rel_path = ${relPath}
                AND id NOT IN ${sql.in(pending)}
            `;
            return { result: undefined };
          }),
        );
      },
      (effect) => Effect.ignore(effect),
    );
    if (parent !== "") {
      yield* host.ensureNestedDir(directory, parent, access.directoryOwnerOf(located)).pipe(
        Effect.catchIf(
          (error) => error._tag === "HostFsError" && error.detail === "not a directory",
          () => refused(file.target, "a parent path is a file, not a folder. Choose another path."),
        ),
      );
    }
    yield* writes.serialize(
      volume.id,
      Effect.gen(function* () {
        const replaced = yield* host.statPath(directory, relPath);
        if (Option.isSome(replaced) && replaced.value.type !== "file") {
          return yield* refused(file.target, `a ${replaced.value.type} is in the way`);
        }
        const bytes = Option.match(replaced, { onNone: () => 0, onSome: (info) => info.size });
        yield* access.checkRoom(volume, content.length, bytes, Option.isSome(replaced) ? 0 : 1);
        yield* access.capped(
          volume,
          content.length,
          Effect.gen(function* () {
            const claim = yield* mark;
            if (claim === null) return;
            yield* host
              .writeFileAt(directory, relPath, content, {
                ...ids,
                mode: volumeModeOf(file.executable, containsSecret, shared),
              })
              .pipe(Effect.tapError(() => (claim.raised ? unmark(claim.pending) : Effect.void)));
            yield* host.invalidateDiskUsageCache(directory);
            yield* finish;
          }).pipe(Effect.uninterruptible),
        );
      }),
    );
  });

  const writeIntoVolumes: Shape["writeIntoVolumes"] = Effect.fn("ManagedFiles.writeIntoVolumes")(
    function* (unit, inputs) {
      const files = yield* filesOf(unit, true);
      if (files.length === 0) return;
      const rendered = yield* renderAll(unit, files, inputs);
      for (const { file, content, containsSecret } of rendered) {
        yield* landInVolume(unit, file, content, containsSecret).pipe(
          Effect.catchTags({
            SymlinkRefused: () => refused(file.target, "it passes through a symbolic link"),
          }),
        );
      }
    },
  );

  const ownsSource = (unit: Ids.UnitId, source: string) =>
    Str.startsWith(`${unitDir(unit)}/`)(source);
  const verifySources: Shape["verifySources"] = Effect.fn("ManagedFiles.verifySources")(
    function* (unit, mounted) {
      const own = `${unitDir(unit)}/`;
      for (const source of mounted ?? []) {
        if (!ownsSource(unit, source)) return yield* NotFound.make({ resource: source });
      }
      const names =
        mounted === undefined
          ? yield* readDb.read(
              Effect.map(
                selectFiles(unit),
                Arr.map((file): string => file.id),
              ),
            )
          : Arr.map(mounted, (source) => source.slice(own.length));
      for (const name of names) {
        const found = yield* host.statPath(managedDir, `${unit}/${name}`);
        if (Option.isNone(found) || found.value.type !== "file") {
          return yield* NotFound.make({ resource: `${own}${name}` });
        }
      }
    },
  );

  return ManagedFiles.of({
    list,
    preview,
    create,
    update,
    delete: remove,
    materialize,
    writeIntoVolumes,
    redactDropped,
    ownsSource,
    verifySources,
    pruneSources,
    removeSources,
  });
});

export const layer = (options?: Options) => Layer.effect(ManagedFiles, make(options));
