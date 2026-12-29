/** Where a server's paths are on disk, and what must hold before Files writes there. */
import { Bytes, FileMode, Ids } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { HostFsError, type SymlinkRefused } from "@alloco/runtime/host/HostErrors.ts";
import type { PathInfo } from "@alloco/runtime/host/HostResults.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import { inReserved } from "@alloco/worker/Leftovers.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";

import { FilesNotFound, FilesOverDiskLimit, FilesPathRefused } from "../StorageErrors.ts";
import { ownershipIn } from "../VolumeOwnership.ts";
import { isNormalizedTarget } from "../VolumePaths.ts";
import { fetchVolume, type VolumeOwner, type VolumeRecord } from "../VolumeRows.ts";
import { type Usage, Volumes } from "../Volumes.ts";
import type { SerialLease } from "../VolumeWrites.ts";
import * as Managed from "./ManagedFileRules.ts";

/** The largest file read or saved whole. */
export const DEFAULT_READ_BYTES = Bytes.WHOLE_FILE_MAX;

/** Every part of an upload has this size, except the last. */
export const UPLOAD_CHUNK_BYTES = 8 * Bytes.MiB;

export const versionOf = (content: Uint8Array) => `"${Crypto.sha256Hex(content)}"`;

export const ANY_VERSION = "*";

export type WriteBase = { readonly createOnly: true } | { readonly ifMatch: string };

const NEW_FILE = FileMode.of({
  owner: { r: true, w: true },
  group: { r: true },
  other: { r: true },
});

export interface Located {
  readonly path: string;
  readonly unitId: Ids.UnitId;
  readonly volume: VolumeRecord;
  readonly owner: VolumeOwner;
  readonly directory: string;
  readonly engineVolume: string;
  /** From the volume's root, which is `""`. */
  readonly relPath: string;
  readonly readOnly: boolean;
}

/** `contents` skips the managed files in a folder, so it asks nothing of them. */
export type Use = "read" | "change" | "move" | "contents";

export const refused = (path: string, reason: string) => FilesPathRefused.make({ path, reason });

const MountRow = Schema.Struct({
  volumeId: Ids.VolumeId,
  target: Schema.String,
  readOnly: Schema.BooleanFromBit,
});

export const resolve = Effect.fn("Files.resolve")(function* (unit: Ids.UnitId, path: string) {
  if (path.includes("\0")) {
    return yield* refused(path.replaceAll("\0", "\\0"), "paths cannot contain a NUL byte");
  }
  // Half a surrogate pair is written as U+FFFD, so two such paths would be one file on disk.
  if (!path.isWellFormed()) return yield* refused(path.toWellFormed(), "not valid Unicode");
  if (!isNormalizedTarget(path)) return yield* refused(path, "not a plain absolute path");
  const sql = yield* ReadSql;
  const mounts = yield* sql`
    SELECT m.volume_id AS "volumeId", m.target, m.read_only AS "readOnly" FROM mount m
    JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
    WHERE m.unit_id = ${unit}
  `.pipe(Rows.all(MountRow));
  const mount = mounts.find(({ target }) => `${path}/`.startsWith(`${target}/`));
  if (mount === undefined) return yield* refused(path, "not inside any of the server's volumes");
  const volume = yield* fetchVolume(mount.volumeId);
  const { allocation, owner } = volume;
  const engineVolume = allocation?.preparation.engineVolume;
  if (allocation === null || engineVolume === undefined || owner === null) {
    return yield* refused(path, "the volume is not prepared yet");
  }
  const located: Located = {
    path,
    unitId: unit,
    volume,
    owner,
    directory: allocation.directory,
    engineVolume,
    relPath: path.slice(mount.target.length + 1),
    readOnly: mount.readOnly,
  };
  return located;
});

const refuseIf =
  (is: (located: Located) => boolean, reason: string) =>
  <L extends Located>(located: L) =>
    is(located) ? Effect.fail(refused(located.path, reason)) : Effect.succeed(located);

export const writable = refuseIf(
  ({ readOnly }) => readOnly,
  "the server mounts this volume read-only",
);

export const notReserved = refuseIf(
  ({ relPath }) => inReserved(relPath),
  "this name is reserved for alloco. Choose another path.",
);

export const notRoot = refuseIf(({ relPath }) => relPath === "", "the volume's own mount point");

const isHostFsError = Schema.is(HostFsError);

export const isNotAFolder = (error: unknown): boolean =>
  isHostFsError(error) && error.detail === "not a directory";

const PARENT_IS_FILE = "a parent path is a file, not a folder. Choose another path.";

/** Refuses a file where a folder must be: as `atPath` says at the path itself. */
export const fileInTheWay =
  <E2>({ directory, path, relPath }: Located, atPath: () => E2) =>
  <A, E, R>(effect: Effect.Effect<A, E | HostFsError, R>) =>
    Effect.catchIf(
      effect,
      (error): error is HostFsError => isNotAFolder(error),
      (error) =>
        Effect.fail(
          error.path === (relPath === "" ? directory : `${directory}/${relPath}`)
            ? atPath()
            : refused(path, PARENT_IS_FILE),
        ),
    );

/** Names the server's path where the host refused to follow a symlink. */
export const inPlace =
  (path: string) =>
  <A, E, R>(effect: Effect.Effect<A, E | SymlinkRefused, R>) =>
    Effect.catchTags(effect, {
      SymlinkRefused: () =>
        FilesPathRefused.make({ path, reason: "it passes through a symbolic link" }),
    });

/** Room in a volume. */
export interface Room {
  readonly bytes: number;
  readonly inodes: number;
}

const NOTHING: Room = { bytes: 0, inodes: 0 };

/** With `inodes`, the volume runs out of files before it runs out of bytes. */
export const overLimit = (usage: Usage, incomingBytes: number, inodes = 0, held = NOTHING) =>
  FilesOverDiskLimit.make({
    volumeId: usage.volumeId,
    volumeName: usage.name,
    ...(inodes > 0
      ? {
          resource: "inodes",
          used: usage.inodesUsed,
          incoming: inodes,
          held: held.inodes,
          cap: inodeCapOf(usage.capBytes),
        }
      : {
          resource: "disk",
          used: usage.bytesUsed,
          incoming: incomingBytes,
          held: held.bytes,
          cap: usage.capBytes,
        }),
    ...(usage.unmeasured !== undefined && { unmeasured: usage.unmeasured }),
  });

const PendingRow = Schema.Struct({
  unitId: Ids.UnitId,
  path: Schema.String,
  bytes: Schema.Int,
});

/** The largest unfinished upload to each path of a volume, leaving out those that cannot land. */
const pendingIn = Effect.fnUntraced(function* (volume: Ids.VolumeId, now: number) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT unit_id AS "unitId", path, total_bytes AS bytes FROM upload
    WHERE volume_id = ${volume} AND expires_at > ${now}
  `.pipe(Rows.all(PendingRow));
  const largest = new Map<string, number>();
  for (const { bytes, path, unitId } of rows) {
    const located = yield* Effect.option(resolve(unitId, path));
    if (Option.isNone(located) || located.value.readOnly) continue;
    if (located.value.volume.id !== volume) continue;
    const { relPath } = located.value;
    largest.set(relPath, Math.max(bytes, largest.get(relPath) ?? 0));
  }
  return largest;
});

interface Replaced extends Room {
  readonly existing?: PathInfo;
}

export const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const volumes = yield* Volumes;

  const ownerOf = ({ owner, volume }: Located, replaced?: Replaced) =>
    ownershipIn(volume, owner).file(NEW_FILE, replaced?.existing);

  const directoryOwnerOf = ({ owner, volume }: Located) => ownershipIn(volume, owner).directory;

  type Resolved = ReturnType<typeof resolve>;
  type At = (
    path: string,
    use?: Use,
  ) => Effect.Effect<Located, Effect.Error<Resolved | ReturnType<typeof Managed.guard>>, ReadSql>;

  /** Resolves paths `principal` may write, in one snapshot. */
  const locate = <A, E>(
    principal: Principal,
    unit: Ids.UnitId,
    select: (at: At) => Effect.Effect<A, E, ReadSql>,
  ) =>
    authorizer
      .read(principal, (viewer) =>
        Effect.andThen(
          viewer.require("files.write", { unit }),
          select((path, use = "change") =>
            resolve(unit, path).pipe(
              Effect.flatMap(writable),
              Effect.flatMap(notReserved),
              Effect.tap((located) => Managed.guard(viewer, located, use)),
            ),
          ),
        ),
      )
      .pipe(Effect.map(({ value }) => value));

  /** alloco's own writes may pass a hard quota (`CAP_SYS_RESOURCE`), so it always checks itself. */
  const checkRoom = Effect.fn("Files.checkRoom")(function* (
    volume: VolumeRecord,
    incoming: number,
    replaced: number,
    inodes = 0,
    held = NOTHING,
  ) {
    const usage = yield* volumes.measureUsage(volume.id);
    // A write that does not grow its file takes nothing from the uploads.
    const heldBytes = incoming > replaced ? held.bytes : 0;
    const isFull = usage.bytesUsed + heldBytes - replaced + incoming > volume.capBytes;
    if (usage.unmeasured !== undefined || isFull) {
      return yield* overLimit(usage, incoming, 0, held);
    }
    if (inodes > 0 && usage.inodesUsed + held.inodes + inodes > inodeCapOf(volume.capBytes)) {
      return yield* overLimit(usage, incoming, inodes, held);
    }
  });

  /** Reports a kernel quota's refusal as the volume's cap. */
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
          const isOutOfInodes =
            usage.inodesUsed >= inodeCapOf(volume.capBytes) &&
            usage.bytesUsed + incoming <= volume.capBytes;
          return overLimit(usage, incoming, isOutOfInodes ? 1 : 0);
        }),
    );

  const checkParent = Effect.fn("Files.checkParent")(function* (located: Located) {
    const { directory, path, relPath } = located;
    const parent = relPath.slice(0, Math.max(0, relPath.lastIndexOf("/")));
    const { missing } = yield* host
      .verifyNoSymlinkPath(directory, parent)
      .pipe(fileInTheWay(located, () => refused(path, PARENT_IS_FILE)));
    if (missing.length > 0) return yield* FilesNotFound.make({ path });
  });

  const replacedOf = ({ directory, relPath }: Pick<Located, "directory" | "relPath">) =>
    Effect.map(host.statPath(directory, relPath), (info): Replaced =>
      Option.isSome(info) && info.value.type === "file"
        ? { bytes: info.value.size, inodes: 1, existing: info.value }
        : { bytes: 0, inodes: 0 },
    );

  /**
   * What unfinished uploads will still add to a volume, beside a write of `bytes` to `relPath`.
   * Each counts only what it adds to the file now at its path, so one that landed counts nothing.
   */
  const heldIn = Effect.fn("Files.heldIn")(function* (
    volume: Ids.VolumeId,
    { directory, relPath }: Pick<Located, "directory" | "relPath">,
    bytes: number,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const held = { bytes: 0, inodes: 0 };
    for (const [path, total] of yield* readDb.read(pendingIn(volume, now))) {
      const there: Room =
        path === relPath
          ? { bytes, inodes: 1 }
          : yield* replacedOf({ directory, relPath: path }).pipe(
              Effect.orElseSucceed(() => NOTHING),
            );
      held.bytes += Math.max(0, total - there.bytes);
      held.inodes += 1 - there.inodes;
    }
    return held;
  });

  /** Authorizes a write again under the volume's lock, while the path still leads to `located`. */
  const authorizeAt = (principal: Principal, located: Located) => {
    const moved = refused(
      located.path,
      "the path now points somewhere else. Reload and try again.",
    );
    return authorizer.run(principal, "files.write", { unit: located.unitId }, (proof) =>
      resolve(located.unitId, located.path).pipe(
        Effect.catchTags({ FilesPathRefused: () => moved }),
        Effect.filterOrFail(
          (now) =>
            now.directory === located.directory && now.relPath === located.relPath && !now.readOnly,
          () => moved,
        ),
        Effect.as({ result: proof }),
      ),
    );
  };

  /** Refuses to write over anything but the file the caller read. */
  const checkBase = Effect.fn("Files.checkBase")(function* <S>(
    locked: SerialLease<S>,
    { directory, path, relPath, volume }: Located,
    base: WriteBase,
  ) {
    if ((yield* locked.value) !== volume.id) return yield* refused(path, "the volume changed");
    if ("createOnly" in base) {
      const found = yield* host.statPath(directory, relPath);
      if (Option.isNone(found)) return;
      return yield* Conflict.make({ code: "already_exists", detail: `${path} already exists.` });
    }
    if (base.ifMatch === ANY_VERSION) return;
    const current = yield* host
      .readFile(directory, relPath, { maxBytes: DEFAULT_READ_BYTES })
      .pipe(Effect.catchTags({ FileUnreadable: () => Effect.succeedNone }));
    if (Option.isSome(current) && versionOf(current.value.content) === base.ifMatch) return;
    return yield* Conflict.make({
      code: "stale_revision",
      detail: Option.isNone(current)
        ? `${path} was removed or can no longer be read. Reload before saving.`
        : `${path} changed since you opened it. Reload before saving.`,
    });
  });

  return {
    ownerOf,
    directoryOwnerOf,
    locate,
    authorizeAt,
    checkRoom,
    capped,
    checkParent,
    checkBase,
    replacedOf,
    heldIn,
  };
});

export type PathAccess = Effect.Success<typeof make>;
