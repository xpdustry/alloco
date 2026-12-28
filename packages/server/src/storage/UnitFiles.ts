/**
 * Files service for reading and editing unit volumes.
 *
 * Direct reads, listings, saves, and mkdirs use descriptor-anchored host calls; renames, removals,
 * and archives run in contained workers (`files/WorkerChanges.ts`); chunked uploads stage under
 * `files/FileUploads.ts`. Every direct save and upload checks the volume cap serially before writing
 * because alloco runs with `CAP_SYS_RESOURCE`, which bypasses ext4 hard project quotas.
 */
import { FileMode, Ids } from "@alloco/contract";
import type * as Lease from "@alloco/core/locks/Lease.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import type {
  FileUnreadable,
  HostFsError,
  SymlinkRefused,
} from "@alloco/runtime/host/HostErrors.ts";
import type { ByteRange, DirEntry } from "@alloco/runtime/host/HostResults.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";

import { uploadsRootOf } from "./DiskRoom.ts";
import * as Uploads from "./files/FileUploads.ts";
import * as Managed from "./files/ManagedFileRules.ts";
import * as PathAccess from "./files/PathAccess.ts";
import {
  ANY_VERSION,
  DEFAULT_READ_BYTES,
  FILE,
  fileInTheWay,
  inPlace,
  type Located,
  notRoot,
  refused,
  resolve,
  versionOf,
  type WriteBase,
} from "./files/PathAccess.ts";
import * as WorkerChanges from "./files/WorkerChanges.ts";
import { FilesNotFound, type FilesPathRefused } from "./StorageErrors.ts";
import { DEFAULT_VOLUMES_DIR } from "./VolumeRows.ts";
import { type SerialLease, VolumeWrites } from "./VolumeWrites.ts";

const LIST_LIMIT = 1000;

/** One ext4 4 KiB block charged for a newly created directory. */
const DIRECTORY_BLOCK = 4096;

/**
 * Directory entry with managed-file visibility. When `hidden` is true, `size` is zeroed so secret
 * length is not leaked.
 */
interface ListedEntry extends DirEntry {
  readonly managed?: "readable" | "hidden";
}

interface Listing {
  readonly entries: ReadonlyArray<ListedEntry>;
  readonly truncated: boolean;
}

interface ReadResult {
  readonly content: Uint8Array;
  readonly mode: FileMode.FileMode;
  readonly version: string;
  /** A managed file whose rendering holds a secret, which only a caller who may reveal it reads. */
  readonly secret: boolean;
}

interface Download {
  readonly open: Effect.Effect<number | Uint8Array, FilesPathRefused | HostFsError, Scope.Scope>;
  readonly bytes: number;
  /** As {@link ReadResult}'s. */
  readonly secret: boolean;
  /**
   * Exactly `bytes`, or the `range` of them asked for; fails mid-way if the file shrinks or goes
   * while it is sent.
   */
  readonly content: (
    range?: ByteRange,
  ) => Stream.Stream<Uint8Array, HostFsError | SymlinkRefused | FileUnreadable>;
}

interface Root {
  readonly volumeId: Ids.VolumeId;
  readonly volumeName: string;
  readonly target: string;
  readonly readOnly: boolean;
}

const RootRow = Schema.Struct({
  volume_id: Ids.VolumeId,
  name: Schema.String,
  target: Schema.String,
  read_only: Schema.Literals([0, 1]),
});

export interface Options {
  readonly volumesDir?: string;
  /** Pinned worker image used for renames, removals, and archives. */
  readonly workerImage: string;
  /** Non-final resumable upload chunk size (defaults to `UPLOAD_CHUNK_BYTES`, 8 MiB). */
  readonly uploadChunkBytes?: number | undefined;
}

const make = Effect.fn("Files.make")(function* (options: Options) {
  const authorizer = yield* Authorizer;
  const host = yield* Host;
  const writes = yield* VolumeWrites;
  const access = yield* PathAccess.make(Managed.guard);
  const {
    ownerOf,
    directoryOwnerOf,
    locate,
    authorizeAt,
    checkRoom,
    capped,
    checkParent,
    checkBase,
    replacedOf,
  } = access;
  const changes = yield* WorkerChanges.make(access, options);
  const uploads = yield* Uploads.make(
    access,
    uploadsRootOf(options.volumesDir ?? DEFAULT_VOLUMES_DIR),
    options.uploadChunkBytes,
  );

  const readable = (principal: Principal, unit: Ids.UnitId, path: string) =>
    Effect.map(
      authorizer.read(principal, (viewer) =>
        Effect.gen(function* () {
          yield* viewer.require("files.read", { unit });
          const located = yield* resolve(unit, path);
          const managed = yield* Managed.managedIn(located.volume.id);
          yield* Managed.require(viewer, located, "read", managed);
          return { ...located, secret: Managed.holdsSecret(managed, located) };
        }),
      ),
      (seen) => seen.value,
    );

  const listable = (principal: Principal, unit: Ids.UnitId, path: string) =>
    Effect.map(
      authorizer.read(principal, (viewer) =>
        Effect.gen(function* () {
          yield* viewer.require("files.read", { unit });
          const located = yield* resolve(unit, path);
          const managed = yield* Managed.managedIn(located.volume.id);
          const marks = new Map<string, "readable" | "hidden">();
          for (const entry of managed) {
            const at = located.relPath === "" ? "" : `${located.relPath}/`;
            if (!entry.relPath.startsWith(at)) continue;
            const name = entry.relPath.slice(at.length);
            if (name.includes("/")) continue;
            marks.set(name, (yield* Managed.mayReveal(viewer, entry)) ? "readable" : "hidden");
          }
          return { located, marks };
        }),
      ),
      (seen) => seen.value,
    );

  const directWrite = Effect.fn("Files.directWrite")(function* <E>(
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
    write: <S extends Lease.Lifetime>(
      located: Located,
      locked: SerialLease<S>,
    ) => Effect.Effect<unknown, E, S>,
  ) {
    const located = yield* locate(principal, unit, (at) => at(path));
    yield* notRoot(located);
    yield* writes.direct(
      located.volume.id,
      (locked) => Effect.andThen(authorizeAt(principal, located), write(located, locked)),
      { serial: true },
    );
  });

  const listRoots = (principal: Principal, unit: Ids.UnitId) =>
    Effect.map(
      authorizer.read(principal, (viewer) =>
        Effect.andThen(
          viewer.require("files.read", { unit }),
          Effect.flatMap(ReadSql, (sql) =>
            sql`
              SELECT m.volume_id, v.name, m.target, m.read_only FROM mount m
              JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
              WHERE m.unit_id = ${unit} ORDER BY m.target
            `.pipe(Rows.all(RootRow)),
          ),
        ),
      ),
      (seen) =>
        seen.value.map((row): Root => ({
          volumeId: row.volume_id,
          volumeName: row.name,
          target: row.target,
          readOnly: row.read_only === 1,
        })),
    );

  const listDir = Effect.fn("Files.listDir")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
  ) {
    const { located, marks } = yield* listable(principal, unit, path);
    const listed = yield* host.listDir(located.directory, located.relPath, { limit: LIST_LIMIT });
    if (listed._tag === "missing") return yield* FilesNotFound.make({ path });
    if (listed._tag === "notDirectory") return yield* refused(path, "not a directory");
    const entries = Arr.map(listed.entries, (entry): ListedEntry => {
      const managed = marks.get(entry.name);
      if (managed === undefined) return entry;
      return { ...entry, managed, ...(managed === "hidden" ? { size: 0 } : {}) };
    });
    const listing: Listing = { entries, truncated: listed.truncated };
    return listing;
  });

  const readFile = Effect.fn("Files.readFile")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
    maxBytes: number = DEFAULT_READ_BYTES,
  ) {
    const located = yield* readable(principal, unit, path).pipe(Effect.flatMap(notRoot));
    const read = yield* host
      .readFile(located.directory, located.relPath, { maxBytes })
      .pipe(Effect.catchTags({ FileUnreadable: (unread) => refused(path, unread.reason) }));
    if (Option.isNone(read)) return yield* FilesNotFound.make({ path });
    const result: ReadResult = {
      content: read.value.content,
      mode: FileMode.fromStat(read.value.info.mode),
      version: versionOf(read.value.content),
      secret: located.secret,
    };
    return result;
  });

  const download = Effect.fn("Files.download")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
  ) {
    const located = yield* readable(principal, unit, path).pipe(Effect.flatMap(notRoot));
    const found = yield* host.statPath(located.directory, located.relPath);
    if (Option.isNone(found)) return yield* FilesNotFound.make({ path });
    if (found.value.type !== "file") return yield* refused(path, "not a regular file");
    const result: Download = {
      bytes: found.value.size,
      secret: located.secret,
      open: host
        .openDownload(located.directory, located.relPath, found.value.size)
        .pipe(
          Effect.catchTags({ FileUnreadable: (error) => refused(path, error.reason) }),
          inPlace(path),
        ),
      content: (range) =>
        host.streamFile(located.directory, located.relPath, {
          size: found.value.size,
          grown: "cut",
          range,
        }),
    };
    return result;
  });

  const writeFile = Effect.fn("Files.writeFile")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
    content: Uint8Array,
    write: WriteBase = { ifMatch: ANY_VERSION },
  ) {
    const createOnly = "createOnly" in write;
    yield* directWrite(principal, unit, path, (located, locked) =>
      Effect.gen(function* () {
        yield* checkParent(located);
        yield* checkBase(locked, located, write);
        const replaced = yield* replacedOf(located);
        const staged = yield* uploads.stagedFor(located.volume.id, null);
        yield* checkRoom(
          located.volume,
          staged.bytes + content.length,
          replaced.bytes,
          replaced.inodes === 1 ? 0 : staged.inodes + 1,
        );
        yield* capped(
          located.volume,
          content.length,
          (createOnly ? host.createFileAt : host.writeFileAt)(
            located.directory,
            located.relPath,
            content,
            ownerOf(located, FILE, replaced),
          ),
        ).pipe(
          Effect.catchTags({
            FileExists: () =>
              Conflict.make({ code: "already_exists", detail: `${path} already exists.` }),
          }),
        );
        yield* host.invalidateDiskUsageCache(located.directory);
      }),
    );
  });

  const mkdir = Effect.fn("Files.mkdir")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
  ) {
    yield* directWrite(principal, unit, path, (located) =>
      Effect.gen(function* () {
        const check = yield* host.verifyNoSymlinkPath(located.directory, located.relPath).pipe(
          fileInTheWay(located, () =>
            Conflict.make({
              code: "already_exists",
              detail: `${path} already exists and is not a folder.`,
            }),
          ),
        );
        const missing = check.missing.length;
        if (missing > 0) {
          const staged = yield* uploads.stagedFor(located.volume.id, null);
          yield* checkRoom(
            located.volume,
            staged.bytes + missing * DIRECTORY_BLOCK,
            0,
            staged.inodes + missing,
          );
        }
        yield* capped(
          located.volume,
          Math.max(1, missing) * DIRECTORY_BLOCK,
          host.ensureNestedDir(located.directory, located.relPath, directoryOwnerOf(located)),
        );
        if (missing > 0) yield* host.invalidateDiskUsageCache(located.directory);
      }),
    );
  });

  return {
    listRoots,
    listDir: (principal: Principal, unit: Ids.UnitId, path: string) =>
      listDir(principal, unit, path).pipe(inPlace(path)),
    readFile: (principal: Principal, unit: Ids.UnitId, path: string, maxBytes?: number) =>
      readFile(principal, unit, path, maxBytes).pipe(inPlace(path)),
    download: (principal: Principal, unit: Ids.UnitId, path: string) =>
      download(principal, unit, path).pipe(inPlace(path)),
    writeFile: (
      principal: Principal,
      unit: Ids.UnitId,
      path: string,
      content: Uint8Array,
      write?: WriteBase,
    ) => writeFile(principal, unit, path, content, write).pipe(inPlace(path)),
    mkdir: (principal: Principal, unit: Ids.UnitId, path: string) =>
      mkdir(principal, unit, path).pipe(inPlace(path)),
    rename: (principal: Principal, unit: Ids.UnitId, from: string, to: string) =>
      changes.rename(principal, unit, from, to).pipe(inPlace(from)),
    remove: (principal: Principal, unit: Ids.UnitId, path: string) =>
      changes.remove(principal, unit, path).pipe(inPlace(path)),
    extractArchive: (
      principal: Principal,
      unit: Ids.UnitId,
      archive: string,
      into: string,
      replace: boolean,
    ) => changes.extractArchive(principal, unit, archive, into, replace).pipe(inPlace(archive)),
    compressArchive: (
      principal: Principal,
      unit: Ids.UnitId,
      sources: ReadonlyArray<string>,
      archive: string,
      replace: boolean,
    ) =>
      changes
        .compressArchive(principal, unit, sources, archive, replace)
        .pipe(inPlace(sources[0] ?? archive)),
    createUpload: (
      principal: Principal,
      unit: Ids.UnitId,
      path: string,
      totalBytes: number,
      write?: WriteBase,
    ) => uploads.createUpload(principal, unit, path, totalBytes, write).pipe(inPlace(path)),
    appendChunk: uploads.appendChunk,
    completeUpload: uploads.completeUpload,
    abortUpload: uploads.abortUpload,
    pruneExpiredUploads: uploads.pruneExpiredUploads,
  };
});

export class UnitFiles extends Context.Service<
  UnitFiles,
  Effect.Success<ReturnType<typeof make>>
>()("alloco/storage/UnitFiles") {}

/** Requires `OperationRunner` with UnitFiles' worker steps registered. */
export const layer = (options: Options) => Layer.effect(UnitFiles, make(options));
