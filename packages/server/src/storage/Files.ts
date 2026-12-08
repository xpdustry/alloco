/**
 * Files service for reading and editing unit volumes.
 *
 * Direct reads, listings, saves, and mkdirs use descriptor-anchored host calls; renames, removals,
 * and archives run in contained workers (`files/WorkerChanges.ts`); chunked uploads stage under
 * `files/Uploads.ts`. Every direct save and upload checks the volume cap serially before writing
 * because alloco runs with `CAP_SYS_RESOURCE`, which bypasses ext4 hard project quotas.
 *
 * Mutations pin paths, sizes, and SHA-256 digests into the authorizer so single-use approvals and
 * temporary grants apply only to the exact approved targets.
 */
import { FileMode, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import type * as Stream from "effect/Stream";

import {
  Authorizer,
  type ReadFailure,
  type RunFailure,
  type RunOptions,
} from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import type { FileUnreadable, HostFsError, SymlinkRefused } from "#host/Errors.ts";
import { Host } from "#host/Host.ts";
import type { DirEntry } from "#host/Results.ts";
import type { OperationBusy } from "#ops/Errors.ts";
import type { CommitFailure } from "#store/Commit.ts";
import { Conflict, type StoreFailure, type NotFound } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

import { uploadsRootOf } from "./DiskRoom.ts";
import {
  type FilesHelperFailed,
  type FilesExist,
  FilesNotFound,
  type FilesOverDiskLimit,
  type FilesPathRefused,
  type UploadRejected,
} from "./Errors.ts";
import * as Managed from "./files/Managed.ts";
import * as PathAccess from "./files/PathAccess.ts";
import {
  ANY_VERSION,
  bytesOf,
  DEFAULT_READ_BYTES,
  FILE,
  fileInTheWay,
  inPlace,
  type Located,
  type Measure,
  notRoot,
  pinned,
  refused,
  resolve,
  versionOf,
  type WriteBase,
} from "./files/PathAccess.ts";
import * as Uploads from "./files/Uploads.ts";
import * as WorkerChanges from "./files/WorkerChanges.ts";
import { DEFAULT_VOLUMES_DIR } from "./VolumeRows.ts";
import { VolumeWrites } from "./VolumeWrites.ts";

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
}

interface Download {
  readonly bytes: number;
  /** Exactly `bytes`; fails mid-way if the file shrinks or goes while it is sent. */
  readonly content: Stream.Stream<Uint8Array, HostFsError | SymlinkRefused | FileUnreadable>;
}

type FilesReadFailure =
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
  /** Lists the unit's mounted volume roots for callers with file-read access (without requiring config-read). */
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
    options?: RunOptions,
    write?: WriteBase,
  ) => Effect.Effect<void, FilesWriteFailure>;
  readonly mkdir: (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
    options?: RunOptions,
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
    options?: RunOptions,
  ) => Effect.Effect<Ids.OperationId, FilesWriteFailure>;
  readonly remove: (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
    options?: RunOptions,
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
    options?: RunOptions,
  ) => Effect.Effect<Ids.OperationId, FilesWriteFailure>;
  /**
   * Packs a file or directory into an archive whose format matches its extension. Fails with
   * `already_exists` if `archive` exists and `replace` is not set.
   */
  readonly compressArchive: (
    principal: Principal,
    unit: Ids.UnitId,
    source: string,
    archive: string,
    replace: boolean,
    options?: RunOptions,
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
    options?: RunOptions,
    write?: WriteBase,
  ) => Effect.Effect<Uploads.Upload, FilesWriteFailure>;
  readonly appendChunk: (
    principal: Principal,
    upload: Ids.UploadId,
    offset: number,
    chunk: Uint8Array,
    options?: RunOptions,
  ) => Effect.Effect<Uploads.Upload, FilesWriteFailure>;
  /** Checks the upload is whole, then answers with the operation landing it. */
  readonly completeUpload: (
    principal: Principal,
    upload: Ids.UploadId,
    options?: RunOptions,
  ) => Effect.Effect<Ids.OperationId, FilesWriteFailure>;
  readonly abortUpload: (
    principal: Principal,
    upload: Ids.UploadId,
    options?: RunOptions,
  ) => Effect.Effect<void, FilesWriteFailure>;
  readonly pruneExpiredUploads: Effect.Effect<ReadonlyArray<Ids.UploadId>, FilesWriteFailure>;
}

export class Files extends Context.Service<Files, Shape>()("alloco/storage/Files") {}

export interface Options {
  readonly volumesDir?: string;
  readonly usernsRemapOffset?: number;
  /** Pinned worker image used for renames, removals, and archives. */
  readonly workerImage: string;
  /** Non-final resumable upload chunk size (defaults to `UPLOAD_CHUNK_BYTES`, 8 MiB). */
  readonly uploadChunkBytes?: number | undefined;
}

const make = Effect.fn("Files.make")(function* (options: Options) {
  const authorizer = yield* Authorizer;
  const host = yield* Host;
  const writes = yield* VolumeWrites;
  const access = yield* PathAccess.make(options.usernsRemapOffset, Managed.guard);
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
          return located;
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

  const directWrite = Effect.fn("Files.directWrite")(function* <E, R>(
    principal: Principal,
    unit: Ids.UnitId,
    op: "write" | "mkdir",
    path: string,
    request: unknown,
    runOptions: RunOptions | undefined,
    write: (located: Located) => Effect.Effect<unknown, E, R>,
  ) {
    const [located] = yield* locate(principal, unit, [path]);
    if (located === undefined) return yield* Effect.die("one path resolves");
    yield* notRoot(located);
    yield* writes.direct(
      located.volume.id,
      Effect.andThen(
        authorizeAt(principal, located, request, pinned(runOptions, { op, path })),
        write(located),
      ),
      { serial: true },
    );
  });

  const listRoots: Shape["listRoots"] = (principal, unit) =>
    Effect.map(
      authorizer.read(principal, (viewer) =>
        Effect.andThen(
          viewer.require("files.read", { unit }),
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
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
        // A file still written to, such as a log, is sent as it was measured.
        content: host.streamFile(located.directory, located.relPath, {
          size: found.value.size,
          grown: "cut",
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
    runOptions,
    write = { ifMatch: ANY_VERSION },
  ) {
    const createOnly = "createOnly" in write;
    const ifMatch = "ifMatch" in write ? write.ifMatch : undefined;
    const request = {
      op: "write",
      path,
      ...bytesOf(content),
      ...(createOnly ? { createOnly } : { ifMatch }),
    };
    yield* directWrite(principal, unit, "write", path, request, runOptions, (located) =>
      Effect.gen(function* () {
        yield* checkParent(located);
        yield* checkBase(located, write);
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

  const mkdir: Shape["mkdir"] = Effect.fn("Files.mkdir")(
    function* (principal, unit, path, runOptions) {
      yield* directWrite(
        principal,
        unit,
        "mkdir",
        path,
        { op: "mkdir", path },
        runOptions,
        (located) =>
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
    },
  );

  return Files.of({
    listRoots,
    listDir: (principal, unit, path) => listDir(principal, unit, path).pipe(inPlace(path)),
    readFile: (principal, unit, path, maxBytes) =>
      readFile(principal, unit, path, maxBytes).pipe(inPlace(path)),
    download: (principal, unit, path) => download(principal, unit, path).pipe(inPlace(path)),
    writeFile: (principal, unit, path, content, runOptions, write) =>
      writeFile(principal, unit, path, content, runOptions, write).pipe(inPlace(path)),
    mkdir: (principal, unit, path, runOptions) =>
      mkdir(principal, unit, path, runOptions).pipe(inPlace(path)),
    rename: (principal, unit, from, to, runOptions) =>
      changes.rename(principal, unit, from, to, runOptions).pipe(inPlace(from)),
    remove: (principal, unit, path, runOptions) =>
      changes.remove(principal, unit, path, runOptions).pipe(inPlace(path)),
    extractArchive: (principal, unit, archive, into, replace, runOptions) =>
      changes
        .extractArchive(principal, unit, archive, into, replace, runOptions)
        .pipe(inPlace(archive)),
    compressArchive: (principal, unit, source, archive, replace, runOptions) =>
      changes
        .compressArchive(principal, unit, source, archive, replace, runOptions)
        .pipe(inPlace(source)),
    createUpload: (principal, unit, path, totalBytes, runOptions, write) =>
      uploads
        .createUpload(principal, unit, path, totalBytes, runOptions, write)
        .pipe(inPlace(path)),
    appendChunk: uploads.appendChunk,
    completeUpload: uploads.completeUpload,
    abortUpload: uploads.abortUpload,
    pruneExpiredUploads: uploads.pruneExpiredUploads,
  });
});

/** Requires `OperationRunner` with Files' worker steps registered. */
export const layer = (options: Options) => Layer.effect(Files, make(options));
