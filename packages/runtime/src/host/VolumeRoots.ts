/**
 * Which directory is a volume's. A path says nothing about it: when the disk mounted there is
 * missing, the mount point below it is there instead, and Alloco itself made that one.
 */
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { type HostFsError, fsError } from "./HostErrors.ts";
import * as Native from "./Native.ts";

/** What the kernel says of a directory itself. It stays the same across reboots and writes. */
export const DirectoryIdentity = Schema.Struct({
  /** Every ext4 file system has its root at 2, so this alone does not tell two disks apart. */
  inode: Schema.String,
  /** Nanoseconds. Missing where the file system does not keep it, as on ext4 with 128-byte inodes. */
  born: Schema.optionalKey(Schema.String),
  /** Linux 6.9 and later. */
  uuid: Schema.optionalKey(Schema.String),
  /** On ext4 only, which makes it from its UUID. XFS makes it from the device number. */
  fsid: Schema.optionalKey(Schema.String),
});
export type DirectoryIdentity = typeof DirectoryIdentity.Type;

const BEYOND_INODE = ["born", "uuid", "fsid"] as const;

/** Only a known difference counts: a newer kernel can tell more than the one that was asked first. */
export const isSame = (a: DirectoryIdentity, b: DirectoryIdentity) =>
  a.inode === b.inode &&
  BEYOND_INODE.every(
    (part) => a[part] === undefined || b[part] === undefined || a[part] === b[part],
  );

/** Whether another disk mounted there, or none, would be seen. */
export const isTelling = (identity: DirectoryIdentity) =>
  BEYOND_INODE.some((part) => identity[part] !== undefined);

export const tokenOf = ({ inode, born = "", uuid = "", fsid = "" }: DirectoryIdentity) =>
  [inode, born, uuid, fsid].join(".");

const identityOf = (fd: number): DirectoryIdentity => {
  const { ino, birthtimeNs } = NodeFS.fstatSync(fd, { bigint: true });
  const { uuid, fsid } = Native.fileSystemIdOf(fd);
  return {
    inode: String(ino),
    ...(birthtimeNs > 0n ? { born: String(birthtimeNs) } : {}),
    ...(uuid === undefined ? {} : { uuid }),
    ...(fsid === undefined ? {} : { fsid }),
  };
};

const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = NodeFS.constants;
const NONE = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);
const failed = (path: string) => (error: unknown) =>
  error instanceof Error && "code" in error && NONE.has(String(error.code))
    ? ("none" as const)
    : fsError("look at", path)(error);

/** Looks at the directory at `path` itself; `None` when there is none. */
export const look = (path: string): Effect.Effect<Option.Option<DirectoryIdentity>, HostFsError> =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => NodeFS.promises.open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW),
      catch: failed(path),
    }),
    ({ fd }) => Effect.try({ try: () => identityOf(fd), catch: fsError("look at", path) }),
    (handle) => Effect.promise(() => handle.close()),
  ).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error === "none",
      () => Effect.succeedNone,
    ),
  );

/**
 * The directory expected at each volume's path, `null` while nobody accepted one. One for the
 * process, as the paths are: the engine learns it from its records, and the host asks it on every
 * open. A volume's path is never used again for another.
 */
const expected = new Map<string, DirectoryIdentity | null>();

export const expect = (path: string, identity: DirectoryIdentity | null) =>
  Effect.sync(() => {
    expected.set(path, identity);
  });

export const NOT_THE_VOLUME =
  "this directory is not the volume's. The disk it is on is probably not mounted";

/** Why the directory open as `fd` must not be used as what was asked for at `path`. */
export const refusalOf = (
  path: string,
  fd: number,
  accepted = expected.get(path),
): string | undefined =>
  accepted === undefined || (accepted !== null && isSame(accepted, identityOf(fd)))
    ? undefined
    : NOT_THE_VOLUME;
