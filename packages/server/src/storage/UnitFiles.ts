/** Reading and changing the files in a server's volumes. */
import { FileMode, Ids } from "@alloco/contract";
import type * as Lease from "@alloco/core/locks/Lease.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import type { ByteRange } from "@alloco/runtime/host/HostResults.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";

import { uploadsRootOf } from "./DiskRoom.ts";
import * as Uploads from "./files/FileUploads.ts";
import * as Managed from "./files/ManagedFileRules.ts";
import * as PathAccess from "./files/PathAccess.ts";
import { inPlace, notRoot, refused } from "./files/PathAccess.ts";
import * as WorkerChanges from "./files/WorkerChanges.ts";
import { managedIn } from "./ManagedFilePlacement.ts";
import { FilesNotFound } from "./StorageErrors.ts";
import { DEFAULT_VOLUMES_DIR } from "./VolumeRows.ts";
import { type SerialLease, VolumeWrites } from "./VolumeWrites.ts";

const LIST_LIMIT = 1000;

/** What a new folder takes on ext4. */
const DIRECTORY_BYTES = 4096;

const RootRow = Schema.Struct({
  volumeId: Ids.VolumeId,
  volumeName: Schema.String,
  target: Schema.String,
  readOnly: Schema.BooleanFromBit,
});

export interface Options {
  readonly volumesDir?: string;
  readonly workerImage: string;
  readonly uploadChunkBytes?: number | undefined;
}

const make = Effect.fn("Files.make")(function* (options: Options) {
  const { uploadChunkBytes, volumesDir = DEFAULT_VOLUMES_DIR, workerImage } = options;
  const authorizer = yield* Authorizer;
  const host = yield* Host;
  const writes = yield* VolumeWrites;
  const access = yield* PathAccess.make;
  const changes = yield* WorkerChanges.make(access, workerImage);
  const uploads = yield* Uploads.make(access, uploadsRootOf(volumesDir), uploadChunkBytes);

  const listRoots = (principal: Principal, unit: Ids.UnitId) =>
    authorizer
      .read(principal, (viewer) =>
        Effect.andThen(
          viewer.require("files.read", { unit }),
          ReadSql.use((sql) =>
            sql`
              SELECT m.volume_id AS "volumeId", v.name AS "volumeName", m.target,
                m.read_only AS "readOnly"
              FROM mount m JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
              WHERE m.unit_id = ${unit} ORDER BY m.target
            `.pipe(Rows.all(RootRow)),
          ),
        ),
      )
      .pipe(Effect.map(({ value }) => value));

  const listDir = Effect.fn("Files.listDir")(
    function* (principal: Principal, unit: Ids.UnitId, path: string) {
      const { value: seen } = yield* authorizer.read(
        principal,
        Effect.fnUntraced(function* (viewer) {
          yield* viewer.require("files.read", { unit });
          const located = yield* PathAccess.resolve(unit, path);
          const marks = new Map<string, "readable" | "hidden">();
          const folder = located.relPath === "" ? "" : `${located.relPath}/`;
          for (const managed of yield* managedIn(located.volume.id)) {
            if (!managed.relPath.startsWith(folder)) continue;
            const mayReveal = yield* Managed.mayReveal(viewer, managed);
            marks.set(managed.relPath.slice(folder.length), mayReveal ? "readable" : "hidden");
          }
          return { located, marks };
        }),
      );
      const { directory, relPath } = seen.located;
      const listed = yield* host.listDir(directory, relPath, { limit: LIST_LIMIT });
      if (listed._tag === "missing") return yield* FilesNotFound.make({ path });
      if (listed._tag === "notDirectory") return yield* refused(path, "not a directory");
      const entries = Arr.map(listed.entries, (entry) => {
        const managed = seen.marks.get(entry.name);
        if (managed === undefined) return { ...entry, managed };
        // The size would tell how long the secret is.
        return { ...entry, managed, size: managed === "hidden" ? 0 : entry.size };
      });
      return { entries, truncated: listed.truncated };
    },
    (effect, _principal, _unit, path) => inPlace(path)(effect),
  );

  const readable = Effect.fnUntraced(function* (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
  ) {
    const { value } = yield* authorizer.read(
      principal,
      Effect.fnUntraced(function* (viewer) {
        yield* viewer.require("files.read", { unit });
        const located = yield* PathAccess.resolve(unit, path).pipe(Effect.flatMap(notRoot));
        const managed = yield* managedIn(located.volume.id);
        yield* Managed.require(viewer, located, "read", managed);
        const here = managed.find(({ relPath }) => relPath === located.relPath);
        return { ...located, secret: here !== undefined && Managed.holdsSecret(here) };
      }),
    );
    return value;
  });

  const readFile = Effect.fn("Files.readFile")(
    function* (
      principal: Principal,
      unit: Ids.UnitId,
      path: string,
      maxBytes = PathAccess.DEFAULT_READ_BYTES,
    ) {
      const { directory, relPath, secret } = yield* readable(principal, unit, path);
      const read = yield* host
        .readFile(directory, relPath, { maxBytes })
        .pipe(Effect.catchTags({ FileUnreadable: ({ reason }) => refused(path, reason) }));
      if (Option.isNone(read)) return yield* FilesNotFound.make({ path });
      const { content, info } = read.value;
      const version = PathAccess.versionOf(content);
      return { content, mode: FileMode.fromStat(info.mode), version, secret };
    },
    (effect, _principal, _unit, path) => inPlace(path)(effect),
  );

  /** `content` ends early with an error if the file shrinks while it is sent. */
  const download = Effect.fn("Files.download")(
    function* (principal: Principal, unit: Ids.UnitId, path: string) {
      const { directory, relPath, secret } = yield* readable(principal, unit, path);
      const found = yield* host.statPath(directory, relPath);
      if (Option.isNone(found)) return yield* FilesNotFound.make({ path });
      if (found.value.type !== "file") return yield* refused(path, "not a regular file");
      const { size } = found.value;
      return {
        bytes: size,
        secret,
        open: host
          .openDownload(directory, relPath, size)
          .pipe(
            Effect.catchTags({ FileUnreadable: ({ reason }) => refused(path, reason) }),
            inPlace(path),
          ),
        content: (range?: ByteRange) =>
          host.streamFile(directory, relPath, { size, grown: "cut", range }),
      };
    },
    (effect, _principal, _unit, path) => inPlace(path)(effect),
  );

  const directWrite = Effect.fn("Files.directWrite")(function* <E>(
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
    write: <S extends Lease.Lifetime>(
      located: PathAccess.Located,
      locked: SerialLease<S>,
    ) => Effect.Effect<unknown, E, S>,
  ) {
    const located = yield* access.locate(principal, unit, (at) => at(path));
    yield* notRoot(located);
    yield* writes.direct(located.volume.id, (locked) =>
      Effect.andThen(access.authorizeAt(principal, located), write(located, locked)),
    );
  });

  const writeFile = Effect.fn("Files.writeFile")(
    function* (
      principal: Principal,
      unit: Ids.UnitId,
      path: string,
      content: Uint8Array,
      base: PathAccess.WriteBase = { ifMatch: PathAccess.ANY_VERSION },
    ) {
      yield* directWrite(principal, unit, path, (located, locked) =>
        Effect.gen(function* () {
          const { directory, relPath, volume } = located;
          yield* access.checkParent(located);
          yield* access.checkBase(locked, located, base);
          const replaced = yield* access.replacedOf(located);
          const held = yield* access.heldIn(volume.id, located, content.length);
          const { bytes, inodes } = replaced;
          yield* access.checkRoom(volume, content.length, bytes, 1 - inodes, held);
          const write = "createOnly" in base ? host.createFileAt : host.writeFileAt;
          const owner = access.ownerOf(located, replaced);
          yield* access
            .capped(volume, content.length, write(directory, relPath, content, owner))
            .pipe(
              Effect.catchTags({
                FileExists: () =>
                  Conflict.make({ code: "already_exists", detail: `${path} already exists.` }),
              }),
            );
          yield* host.invalidateDiskUsageCache(directory);
        }),
      );
    },
    (effect, _principal, _unit, path) => inPlace(path)(effect),
  );

  const mkdir = Effect.fn("Files.mkdir")(
    function* (principal: Principal, unit: Ids.UnitId, path: string) {
      yield* directWrite(principal, unit, path, (located) =>
        Effect.gen(function* () {
          const { directory, relPath, volume } = located;
          const { missing } = yield* host.verifyNoSymlinkPath(directory, relPath).pipe(
            PathAccess.fileInTheWay(located, () =>
              Conflict.make({
                code: "already_exists",
                detail: `${path} already exists and is not a folder.`,
              }),
            ),
          );
          if (missing.length === 0) return;
          const bytes = missing.length * DIRECTORY_BYTES;
          const held = yield* access.heldIn(volume.id, located, 0);
          yield* access.checkRoom(volume, bytes, 0, missing.length, held);
          const owner = access.directoryOwnerOf(located);
          yield* access.capped(volume, bytes, host.ensureNestedDir(directory, relPath, owner));
          yield* host.invalidateDiskUsageCache(directory);
        }),
      );
    },
    (effect, _principal, _unit, path) => inPlace(path)(effect),
  );

  return { listRoots, listDir, readFile, download, writeFile, mkdir, ...changes, ...uploads };
});

/** Needs an `OperationRunner` that has Files' steps. */
export class UnitFiles extends Context.Service<UnitFiles>()("alloco/storage/UnitFiles", { make }) {}

export const layer = (options: Options) => Layer.effect(UnitFiles, UnitFiles.make(options));
