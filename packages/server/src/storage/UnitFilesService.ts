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

import type { Forbidden } from "#access/AccessErrors.ts";
import { Authorizer, type ReadFailure, type RunFailure } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import type { OperationBusy } from "#ops/OperationErrors.ts";
import type { CommitFailure } from "#store/Commit.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, type StoreFailure, type NotFound } from "#store/StoreErrors.ts";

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
  type Measure,
  notRoot,
  refused,
  resolve,
  versionOf,
  type WriteBase,
} from "./files/PathAccess.ts";
import * as WorkerChanges from "./files/WorkerChanges.ts";
import {
  type FilesHelperFailed,
  type FilesExist,
  FilesNotFound,
  type FilesOverDiskLimit,
  type FilesPathRefused,
  type UploadRejected,
} from "./StorageErrors.ts";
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

export type FilesReadFailure =
  | ReadFailure<Forbidden | NotFound>
  | FilesPathRefused
  | FilesNotFound
  | NotFound
  | HostFsError
  | SymlinkRefused;

type FilesWriteFailure =
  | ReadFailure<Forbidden | NotFound>
  | RunFailure<FilesPathRefused | NotFound | OperationBusy | UploadRejected>
  | FilesPathRefused
  | FilesNotFound
  | FilesExist
  | FilesOverDiskLimit
  | FilesHelperFailed
  | NotFound
  | Conflict
  | UploadRejected
  | HostFsError
  | SymlinkRefused
  | Measure
  | StoreFailure
  | CommitFailure;

/** What a change expects at its path when it happens: these bytes, or nothing. */
export type Expect = { readonly sha256: string } | "absent";

/** One step, and the volume it must still land in when it acts. */
export type Change = { readonly volume?: Ids.VolumeId } & (
  | {
      readonly op: "write";
      readonly path: string;
      readonly expect: Expect;
      readonly bytes: number;
      readonly content: Stream.Stream<Uint8Array>;
    }
  | {
      readonly op: "rename";
      readonly path: string;
      readonly expect: { readonly sha256: string };
      readonly to: string;
    }
  | { readonly op: "delete"; readonly path: string; readonly expect: { readonly sha256: string } }
);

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

interface Shape {
  /** Lists the unit's mounted volume roots for callers with `files.read` (without requiring `settings.read`). */
  readonly listRoots: (
    principal: Principal,
    unit: Ids.UnitId,
  ) => Effect.Effect<ReadonlyArray<Root>, FilesReadFailure>;
  readonly listDir: (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
  ) => Effect.Effect<Listing, FilesReadFailure>;
  readonly readFile: (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
    maxBytes?: number,
  ) => Effect.Effect<ReadResult, FilesReadFailure>;
  /** A regular file of any size, streamed from disk: the same access `readFile` needs. */
  readonly download: (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
  ) => Effect.Effect<Download, FilesReadFailure>;
  /**
   * Replaces `path` atomically (its parent must exist). `createOnly` fails with `already_exists`;
   * `ifMatch` fails with `stale_revision` unless the file matches under the volume lock. Omitting
   * `write` overwrites unconditionally (internal callers only; the API always passes it).
   */
  readonly writeFile: (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
    content: Uint8Array,
    write?: WriteBase,
  ) => Effect.Effect<void, FilesWriteFailure>;
  /**
   * Applies `changes` in order, in one volume, under its write lock. A change fails with
   * `stale_revision` or `already_exists` unless its path holds what it expects at that moment, and
   * every permission is checked before the first change.
   */
  readonly change: (
    principal: Principal,
    unit: Ids.UnitId,
    change: Change,
  ) => Effect.Effect<void, FilesWriteFailure>;
  readonly mkdir: (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
  ) => Effect.Effect<void, FilesWriteFailure>;
  /**
   * Moves `from` to `to`; its operation fails with `already_exists` if `to` already exists. This
   * and the other worker-backed changes below answer with the operation doing them.
   */
  readonly rename: (
    principal: Principal,
    unit: Ids.UnitId,
    from: string,
    to: string,
  ) => Effect.Effect<Ids.OperationId, FilesWriteFailure>;
  readonly remove: (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
  ) => Effect.Effect<Ids.OperationId, FilesWriteFailure>;
  /**
   * Extracts a tar or zip archive into a directory, rejecting entries that escape it. Its
   * operation fails with `already_exists` if any target entry exists and `replace` is not set.
   */
  readonly extractArchive: (
    principal: Principal,
    unit: Ids.UnitId,
    archive: string,
    into: string,
    replace: boolean,
  ) => Effect.Effect<Ids.OperationId, FilesWriteFailure>;
  /**
   * Packs files and directories of one directory into an archive whose format matches its extension. Fails with
   * `already_exists` if `archive` exists and `replace` is not set.
   */
  readonly compressArchive: (
    principal: Principal,
    unit: Ids.UnitId,
    sources: ReadonlyArray<string>,
    archive: string,
    replace: boolean,
  ) => Effect.Effect<Ids.OperationId, FilesWriteFailure>;
  /**
   * Starts a resumable upload. Enforces `write` preconditions both at creation and again under the
   * volume lock at completion; omitting `write` overwrites unconditionally (internal callers only).
   */
  readonly createUpload: (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
    totalBytes: number,
    write?: WriteBase,
  ) => Effect.Effect<Uploads.Upload, FilesWriteFailure>;
  readonly appendChunk: (
    principal: Principal,
    upload: Ids.UploadId,
    offset: number,
    chunk: Uint8Array,
  ) => Effect.Effect<Uploads.Upload, FilesWriteFailure>;
  /** Checks the upload is whole, then answers with the operation landing it. */
  readonly completeUpload: (
    principal: Principal,
    upload: Ids.UploadId,
  ) => Effect.Effect<Ids.OperationId, FilesWriteFailure>;
  readonly abortUpload: (
    principal: Principal,
    upload: Ids.UploadId,
  ) => Effect.Effect<void, FilesWriteFailure>;
  readonly pruneExpiredUploads: Effect.Effect<ReadonlyArray<Ids.UploadId>, FilesWriteFailure>;
}

export class Files extends Context.Service<Files, Shape>()("alloco/storage/Files") {}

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

  const listRoots: Shape["listRoots"] = (principal, unit) =>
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

  const listDir: Shape["listDir"] = Effect.fn("Files.listDir")(function* (principal, unit, path) {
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

  const readFile: Shape["readFile"] = Effect.fn("Files.readFile")(function* (
    principal,
    unit,
    path,
    maxBytes = DEFAULT_READ_BYTES,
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

  const download: Shape["download"] = Effect.fn("Files.download")(
    function* (principal, unit, path) {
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
    },
  );

  const writeFile: Shape["writeFile"] = Effect.fn("Files.writeFile")(function* (
    principal,
    unit,
    path,
    content,
    write = { ifMatch: ANY_VERSION },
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

  const alreadyExists = (path: string) =>
    Conflict.make({ code: "already_exists", detail: `${path} already exists.` });

  const expected = (expect: Expect): WriteBase =>
    expect === "absent" ? { createOnly: true } : { ifMatch: `"${expect.sha256}"` };

  const change: Shape["change"] = Effect.fn("Files.change")(function* (principal, unit, step) {
    if (step.op === "delete") {
      yield* authorizer.read(principal, (viewer) => viewer.require("files.remove", { unit }));
    }
    const { at, to } = yield* locate(principal, unit, (place) =>
      Effect.all(
        {
          at: Effect.flatMap(place(step.path, step.op === "rename" ? "move" : "change"), notRoot),
          to: step.op === "rename" ? Effect.flatMap(place(step.to), notRoot) : Effect.succeed(null),
        },
        { concurrency: 1 },
      ),
    );
    if (to !== null && to.volume.id !== at.volume.id) {
      return yield* refused(at.path, "a rename must stay in one volume");
    }
    yield* writes.direct(
      at.volume.id,
      (locked) =>
        Effect.gen(function* () {
          yield* authorizeAt(principal, at);
          if (step.volume !== undefined && step.volume !== at.volume.id) {
            return yield* Conflict.make({
              code: "stale_revision",
              detail: `${at.path} is in another volume now. Reload and try again.`,
            });
          }
          yield* checkParent(at);
          const before = yield* host.stampAt(at.directory, at.relPath);
          yield* checkBase(locked, at, expected(step.expect));
          const after = yield* host.stampAt(at.directory, at.relPath);
          if (Option.getOrNull(before) !== Option.getOrNull(after)) {
            return yield* Conflict.make({
              code: "stale_revision",
              detail: `${at.path} changed while it was checked. Reload and try again.`,
            });
          }
          if (step.op === "write") {
            const replaced = yield* replacedOf(at);
            const staged = yield* uploads.stagedFor(at.volume.id, null);
            yield* checkRoom(
              at.volume,
              staged.bytes + step.bytes,
              replaced.bytes,
              replaced.inodes === 1 ? 0 : staged.inodes + 1,
            );
            yield* capped(
              at.volume,
              step.bytes,
              host.writeStreamToFile(at.directory, at.relPath, step.content, {
                ...ownerOf(at, FILE, replaced),
                maxBytes: step.bytes,
                createOnly: step.expect === "absent",
              }),
            ).pipe(Effect.catchTags({ FileExists: () => alreadyExists(at.path) }));
          } else if (step.op === "rename" && to !== null) {
            yield* authorizeAt(principal, to);
            yield* checkParent(to);
            yield* host
              .renameFileAt(at.directory, at.relPath, to.relPath)
              .pipe(Effect.catchTags({ FileExists: () => alreadyExists(to.path) }));
          } else {
            yield* host.removePath(at.directory, at.relPath);
          }
          yield* host.invalidateDiskUsageCache(at.directory);
        }),
      { serial: true },
    );
  });

  const mkdir: Shape["mkdir"] = Effect.fn("Files.mkdir")(function* (principal, unit, path) {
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

  return Files.of({
    listRoots,
    listDir: (principal, unit, path) => listDir(principal, unit, path).pipe(inPlace(path)),
    readFile: (principal, unit, path, maxBytes) =>
      readFile(principal, unit, path, maxBytes).pipe(inPlace(path)),
    download: (principal, unit, path) => download(principal, unit, path).pipe(inPlace(path)),
    writeFile: (principal, unit, path, content, write) =>
      writeFile(principal, unit, path, content, write).pipe(inPlace(path)),
    mkdir: (principal, unit, path) => mkdir(principal, unit, path).pipe(inPlace(path)),
    change: (principal, unit, step) => change(principal, unit, step).pipe(inPlace(step.path)),
    rename: (principal, unit, from, to) =>
      changes.rename(principal, unit, from, to).pipe(inPlace(from)),
    remove: (principal, unit, path) => changes.remove(principal, unit, path).pipe(inPlace(path)),
    extractArchive: (principal, unit, archive, into, replace) =>
      changes.extractArchive(principal, unit, archive, into, replace).pipe(inPlace(archive)),
    compressArchive: (principal, unit, sources, archive, replace) =>
      changes
        .compressArchive(principal, unit, sources, archive, replace)
        .pipe(inPlace(sources[0] ?? archive)),
    createUpload: (principal, unit, path, totalBytes, write) =>
      uploads.createUpload(principal, unit, path, totalBytes, write).pipe(inPlace(path)),
    appendChunk: uploads.appendChunk,
    completeUpload: uploads.completeUpload,
    abortUpload: uploads.abortUpload,
    pruneExpiredUploads: uploads.pruneExpiredUploads,
  });
});

/** Requires `OperationRunner` with Files' worker steps registered. */
export const layer = (options: Options) => Layer.effect(Files, make(options));
