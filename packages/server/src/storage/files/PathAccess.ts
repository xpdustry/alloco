/**
 * Container-path resolution and write guards for Files.
 *
 * Resolves container paths to the deepest mounted volume above them, rejects `..` and symlinks,
 * and reports refusals using container paths rather than host paths.
 */
import { FileMode, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import { SqlClient, type SqlError } from "effect/sql";
import * as Str from "effect/String";

import { Authorizer, type RunOptions, type Viewer } from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Crypto from "#crypto/Crypto.ts";
import { HostFsError, type SymlinkRefused } from "#host/Errors.ts";
import { Host } from "#host/Host.ts";
import { inodeCapOf } from "#host/ProjectQuota.ts";
import type { PathInfo } from "#host/Results.ts";
import { Conflict } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";
import { inReserved } from "#worker/contained/Leftovers.ts";

import { FilesNotFound, FilesOverDiskLimit, FilesPathRefused } from "../Errors.ts";
import { isBelow, isNormalizedTarget, relativeTo } from "../Paths.ts";
import { ownershipIn } from "../VolumeOwnership.ts";
import { fetchVolume, remapOffsetOf, type VolumeOwner, type VolumeRecord } from "../VolumeRows.ts";
import { Volumes } from "../Volumes.ts";

const isHostFsError = Schema.is(HostFsError);

/** Maximum payload size for direct reads and writes. */
export const DEFAULT_READ_BYTES = 8 * 1024 * 1024;

/** Strong HTTP ETag (quoted SHA-256 hex) used for optimistic concurrency on saves. */
export const versionOf = (content: Uint8Array) => `"${Crypto.sha256Hex(content)}"`;

export const ANY_VERSION = "*";

export type WriteBase = { readonly createOnly: true } | { readonly ifMatch: string };

export const FILE = FileMode.of({
  owner: { r: true, w: true },
  group: { r: true },
  other: { r: true },
});

export interface CommittedResult<C> {
  readonly result: C;
}

export interface Located {
  readonly path: string;
  readonly unitId: Ids.UnitId;
  readonly volume: VolumeRecord;
  readonly owner: VolumeOwner;
  readonly directory: string;
  readonly engineVolume: string;
  /** Relative to the volume root; `""` for the mount point itself. */
  readonly relPath: string;
  readonly readOnly: boolean;
}

export type Measure = Effect.Error<ReturnType<Volumes["Service"]["measureUsage"]>>;

const MountRow = Schema.Struct({
  volume_id: Ids.VolumeId,
  target: Schema.String,
  read_only: Schema.Literals([0, 1]),
});

export const refused = (path: string, reason: string) => FilesPathRefused.make({ path, reason });

/** Resolves `path` to the deepest volume mounted at or above it. */
export const resolve = Effect.fn("Files.resolve")(function* (unit: Ids.UnitId, path: string) {
  if (Str.includes("\0")(path)) {
    return yield* refused(path.replaceAll("\0", "\\0"), "paths cannot contain a NUL byte");
  }
  if (!isNormalizedTarget(path)) return yield* refused(path, "not a plain absolute path");
  const sql = yield* SqlClient.SqlClient;
  const mounts = yield* sql`
    SELECT m.volume_id, m.target, m.read_only FROM mount m
    JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
    WHERE m.unit_id = ${unit}
  `.pipe(Rows.all(MountRow));
  const covering = Arr.filter(mounts, (row) => row.target === path || isBelow(path, row.target));
  const mount = Arr.last(Arr.sortWith(covering, (row) => row.target.length, Order.Number));
  if (Option.isNone(mount)) {
    return yield* refused(path, "not inside any of the server's volumes");
  }
  const { volume_id: volumeId, target, read_only: readOnly } = mount.value;
  const volume = yield* fetchVolume(volumeId);
  const engineVolume = volume.allocation?.preparation.engineVolume;
  if (volume.allocation === null || engineVolume === undefined || volume.owner === null) {
    return yield* refused(path, "the volume is not prepared yet");
  }
  const located: Located = {
    path,
    unitId: unit,
    volume,
    owner: volume.owner,
    directory: volume.allocation.directory,
    engineVolume,
    relPath: target === path ? "" : relativeTo(path, target),
    readOnly: readOnly === 1,
  };
  return located;
});

export const writable = (located: Located) =>
  located.readOnly
    ? Effect.fail(refused(located.path, "the server mounts this volume read-only"))
    : Effect.succeed(located);

/** Rejects paths at or below reserved volume-root names (staging, journals, temps) that jobs sweep. */
export const notReserved = (located: Located) =>
  inReserved(located.relPath)
    ? Effect.fail(refused(located.path, "this name is reserved for alloco. Choose another path."))
    : Effect.succeed(located);

const isNotAFolder = (error: unknown): error is HostFsError =>
  isHostFsError(error) && error.detail === "not a directory";

const isAt = (located: Located, error: HostFsError) =>
  error.path ===
  (located.relPath === "" ? located.directory : `${located.directory}/${located.relPath}`);

/** Maps `ENOTDIR` on `located` to `atPath` (at the target) or a container-path refusal (above it). */
export const fileInTheWay =
  <E2>(located: Located, atPath: () => E2) =>
  <A, E, R>(effect: Effect.Effect<A, E | HostFsError, R>) =>
    Effect.catchIf(effect, isNotAFolder, (error) =>
      Effect.fail(
        isAt(located, error)
          ? atPath()
          : refused(located.path, "a parent path is a file, not a folder. Choose another path."),
      ),
    );

export const notRoot = (located: Located) =>
  located.relPath === ""
    ? Effect.fail(refused(located.path, "the volume's own mount point"))
    : Effect.succeed(located);

const parentOf = (relPath: string) => Arr.join(Arr.dropRight(Str.split(relPath, "/"), 1), "/");

/** Maps symlink traversal errors to a refusal naming the container path without leaking host paths. */
export const inPlace =
  (path: string) =>
  <A, E, R>(effect: Effect.Effect<A, E | SymlinkRefused, R>) =>
    Effect.catchTags(effect, {
      SymlinkRefused: () =>
        FilesPathRefused.make({ path, reason: "it passes through a symbolic link" }),
    });

/** Pins body size and SHA-256 digest so an authorization approval covers only these exact bytes. */
export const bytesOf = (content: Uint8Array) => ({
  bytes: content.length,
  sha256: Crypto.sha256Hex(content),
});

/** Refuses a caller who could not write `unit` even with an approval: strangers learn nothing. */
export const mayWrite = (viewer: Viewer, unit: Ids.UnitId) =>
  Effect.flatMap(viewer.decide({ action: "files.write", targets: { unit } }), (decision) =>
    decision.status === "deny" ? viewer.require("files.write", { unit }) : Effect.void,
  );

/** Pins target paths or upload ID into authorizer constraints so temporary grants cover only them. */
export const pinned = (
  runOptions: RunOptions | undefined,
  writes: Readonly<Record<string, string>>,
): RunOptions => ({ ...runOptions, constraints: { ...runOptions?.constraints, ...writes } });

interface ReplacedFile {
  readonly bytes: number;
  readonly inodes: number;
  readonly existing?: PathInfo;
}

export const replacedFileAt = (host: Host["Service"], directory: string, relPath: string | null) =>
  relPath === null
    ? Effect.succeed<ReplacedFile>({ bytes: 0, inodes: 0 })
    : Effect.map(host.statPath(directory, relPath), (info): ReplacedFile =>
        Option.match(info, {
          onNone: () => ({ bytes: 0, inodes: 0 }),
          onSome: (found) =>
            found.type === "file"
              ? { bytes: found.size, inodes: 1, existing: found }
              : { bytes: 0, inodes: 0 },
        }),
      );

export type Use = "read" | "change" | "move" | "contents";

export type Guard = (
  viewer: Viewer,
  located: Located,
  use: Use,
) => Effect.Effect<void, Forbidden | SqlError.SqlError, SqlClient.SqlClient>;

/** Builds shared path, quota, and authorization checks for Files; `guard` enforces managed-path policy. */
export const make = Effect.fn("Files.makePathAccess")(function* (
  usernsRemapOffset: number | undefined,
  guard: Guard = () => Effect.void,
) {
  const authorizer = yield* Authorizer;
  const host = yield* Host;
  const volumes = yield* Volumes;
  const offset = yield* remapOffsetOf(usernsRemapOffset);

  const hostOwnerOf = ({ volume, owner }: Located) => ownershipIn(volume, owner, offset).host;

  const ownerOf = ({ volume, owner }: Located, mode: FileMode.FileMode, replaced?: ReplacedFile) =>
    ownershipIn(volume, owner, offset).file(mode, replaced?.existing);

  const directoryOwnerOf = ({ volume, owner }: Located) =>
    ownershipIn(volume, owner, offset).directory;

  const locate = (
    principal: Principal,
    unit: Ids.UnitId,
    paths: ReadonlyArray<string>,
    uses: ReadonlyArray<Use> = [],
  ) =>
    Effect.map(
      authorizer.read(principal, (viewer) =>
        Effect.andThen(
          mayWrite(viewer, unit),
          Effect.forEach(
            paths,
            Effect.fnUntraced(function* (path, index) {
              const located = yield* resolve(unit, path).pipe(
                Effect.flatMap(writable),
                Effect.flatMap(notReserved),
              );
              yield* guard(viewer, located, uses[index] ?? "change");
              return located;
            }),
            { concurrency: 1 },
          ),
        ),
      ),
      (seen) => seen.value,
    );

  /**
   * Checks volume byte and inode room, including bytes and entries reserved by other pending
   * uploads staged outside the volume.
   */
  const checkRoom = Effect.fn("Files.checkRoom")(function* (
    volume: VolumeRecord,
    incoming: number,
    replaced: number,
    incomingInodes = 0,
  ) {
    const usage = yield* volumes.measureUsage(volume.id);
    if (usage.unmeasured !== undefined) {
      return yield* FilesOverDiskLimit.make({
        volumeId: volume.id,
        bytesUsed: usage.bytesUsed,
        incomingBytes: incoming,
        capBytes: volume.capBytes,
        unmeasured: usage.unmeasured,
      });
    }
    if (usage.bytesUsed - replaced + incoming > volume.capBytes) {
      return yield* FilesOverDiskLimit.make({
        volumeId: volume.id,
        bytesUsed: usage.bytesUsed,
        incomingBytes: incoming,
        capBytes: volume.capBytes,
      });
    }
    const inodesCap = inodeCapOf(volume.capBytes);
    if (incomingInodes > 0 && usage.inodesUsed + incomingInodes > inodesCap) {
      return yield* FilesOverDiskLimit.make({
        volumeId: volume.id,
        resource: "inodes",
        bytesUsed: usage.bytesUsed,
        incomingBytes: incoming,
        capBytes: volume.capBytes,
        inodesUsed: usage.inodesUsed,
        incomingInodes,
        inodesCap,
      });
    }
  });

  /**
   * Maps kernel project-quota `EDQUOT`/`ENOSPC` refusals (from concurrent writes or directory
   * blocks slipping past `checkRoom`) to volume-cap errors rather than host faults.
   */
  const capped = <A, E, R>(
    volume: VolumeRecord,
    incoming: number,
    write: Effect.Effect<A, E | HostFsError, R>,
  ) =>
    Effect.catchIf(
      write,
      (error) => isHostFsError(error) && error.detail === "EDQUOT",
      () =>
        Effect.flatMap(volumes.measureUsage(volume.id), (usage) => {
          const inodesCap = inodeCapOf(volume.capBytes);
          return usage.inodesUsed >= inodesCap && usage.bytesUsed + incoming <= volume.capBytes
            ? FilesOverDiskLimit.make({
                volumeId: volume.id,
                resource: "inodes",
                bytesUsed: usage.bytesUsed,
                incomingBytes: incoming,
                capBytes: volume.capBytes,
                inodesUsed: usage.inodesUsed,
                incomingInodes: 1,
                inodesCap,
              })
            : FilesOverDiskLimit.make({
                volumeId: volume.id,
                bytesUsed: usage.bytesUsed,
                incomingBytes: incoming,
                capBytes: volume.capBytes,
              });
        }),
    );

  const checkParent = Effect.fn("Files.checkParent")(function* (located: Located) {
    const check = yield* host
      .verifyNoSymlinkPath(located.directory, parentOf(located.relPath))
      .pipe(
        fileInTheWay(located, () =>
          refused(located.path, "a parent path is a file, not a folder. Choose another path."),
        ),
      );
    if (check.missing.length > 0) return yield* FilesNotFound.make({ path: located.path });
  });

  const replacedOf = (located: Located) => replacedFileAt(host, located.directory, located.relPath);

  /**
   * Authorizes a `files.write` inside the same transaction that verifies the path still resolves
   * to `located` writable, preventing an approval from landing on a remounted target.
   */
  const authorizeAt = (
    principal: Principal,
    located: Located,
    request: unknown,
    runOptions: RunOptions,
  ) =>
    authorizer.run(
      principal,
      "files.write",
      { unit: located.unitId },
      request,
      (proof) =>
        resolve(located.unitId, located.path).pipe(
          Effect.flatMap((now) =>
            now.volume.id === located.volume.id &&
            now.directory === located.directory &&
            now.relPath === located.relPath &&
            !now.readOnly
              ? Effect.succeed({ result: proof })
              : Effect.fail(
                  refused(
                    located.path,
                    "the path now points somewhere else. Reload and try again.",
                  ),
                ),
          ),
          Effect.catchTags({
            FilesPathRefused: () =>
              Effect.fail(
                refused(located.path, "the path now points somewhere else. Reload and try again."),
              ),
          }),
        ),
      runOptions,
    );

  const guarded = (principal: Principal, located: Located, use: Use) =>
    Effect.asVoid(authorizer.read(principal, (viewer) => guard(viewer, located, use)));

  /**
   * Verifies `located` matches `base` (`createOnly` or `ifMatch` ETag). Callers must hold the
   * volume's serial lock right before writing.
   */
  const checkBase = Effect.fn("Files.checkBase")(function* (located: Located, base: WriteBase) {
    if ("createOnly" in base) {
      const found =
        located.relPath === ""
          ? Option.some(null)
          : yield* host.statPath(located.directory, located.relPath);
      if (Option.isNone(found)) return;
      return yield* Conflict.make({
        code: "already_exists",
        detail: `${located.path} already exists.`,
      });
    }
    if (base.ifMatch === ANY_VERSION) return;
    const current = yield* host
      .readFile(located.directory, located.relPath, { maxBytes: DEFAULT_READ_BYTES })
      .pipe(Effect.catchTags({ FileUnreadable: () => Effect.succeedNone }));
    if (Option.isSome(current) && versionOf(current.value.content) === base.ifMatch) return;
    return yield* Conflict.make({
      code: "stale_revision",
      detail: Option.isNone(current)
        ? `${located.path} was removed or can no longer be read. Reload before saving.`
        : `${located.path} changed since you opened it. Reload before saving.`,
    });
  });

  return {
    /** The user-namespace remap offset owners are mapped through. */
    offset,
    hostOwnerOf,
    ownerOf,
    directoryOwnerOf,
    locate,
    authorizeAt,
    guarded,
    checkRoom,
    capped,
    checkParent,
    checkBase,
    replacedOf,
  };
});

export type PathAccess = Effect.Success<ReturnType<typeof make>>;
