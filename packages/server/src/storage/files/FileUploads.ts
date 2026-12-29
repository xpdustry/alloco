/**
 * Uploads sent in parts, so a lost connection resumes. The parts wait in a directory of their own,
 * and an operation writes them into the volume as one file: a large one outlasts a request.
 */
import { Access, FileMode, Ids, OperationSteps } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { HOST_ROOT_GID, HOST_ROOT_UID } from "@alloco/runtime/host/Ownership.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Journal from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationBusy } from "#ops/OperationErrors.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { DiskRoom, refusedFor } from "../DiskRoom.ts";
import { VolumeWrites } from "../VolumeWrites.ts";
import { refuseStep } from "./FileProblems.ts";
import * as PathAccess from "./PathAccess.ts";

/** An upload that receives nothing for this long is deleted. */
const IDLE_MS = 24 * 60 * 60 * 1000;

const ROOT = { uid: HOST_ROOT_UID, gid: HOST_ROOT_GID };
const PARTS_DIRECTORY = {
  ...ROOT,
  mode: FileMode.of({ owner: { r: true, w: true, x: true } }),
};
const PART = { ...ROOT, mode: FileMode.of({ owner: { r: true, w: true } }) };

const UploadRow = Schema.Struct({
  id: Ids.UploadId,
  volumeId: Ids.VolumeId,
  unitId: Ids.UnitId,
  path: Schema.String,
  offset: Schema.Int,
  totalBytes: Schema.Int,
  ifMatch: Schema.NullOr(Schema.String),
  expiresAt: Schema.Int,
});
type UploadRow = typeof UploadRow.Type;

const findUpload = (id: Ids.UploadId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, volume_id AS "volumeId", unit_id AS "unitId", path, offset_bytes AS "offset",
        total_bytes AS "totalBytes", if_match AS "ifMatch", expires_at AS "expiresAt"
      FROM upload WHERE id = ${id}
    `.pipe(Rows.oneOr(UploadRow, () => NotFound.make({ resource: id }))),
  );

const forget = (id: Ids.UploadId) =>
  WriteSql.use((sql) => Effect.as(sql`DELETE FROM upload WHERE id = ${id}`, { result: undefined }));

const partName = (offset: number, chunkBytes: number) => `part-${Math.floor(offset / chunkBytes)}`;

const reject = (detail: string) => Conflict.make({ code: "upload_rejected", detail });

const checkWhole = ({ offset, totalBytes }: UploadRow) =>
  offset === totalBytes
    ? Effect.void
    : Effect.fail(reject(`${totalBytes - offset} bytes are still missing`));

const digestOf = <E>(content: Stream.Stream<Uint8Array, E>) =>
  Effect.suspend(() => {
    const hash = Crypto.sha256Stream();
    return content.pipe(
      Bounded.each((chunk) => Effect.sync(() => hash.update(chunk))),
      Effect.map(() => hash.digestHex()),
    );
  });

const LANDED_ELSEWHERE = "the path now lands in another volume";

const LandInput = Schema.Struct({
  uploadId: Ids.UploadId,
  uploadsRoot: Schema.String,
  chunkBytes: Schema.Int,
});

export const spec = StepDefinitions.spec(
  OperationSteps.FILES.upload,
  LandInput,
  Schema.Literal("landed"),
);

/** Writes a whole upload into its volume. A refused one waits for another try until it expires. */
export const steps = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const host = yield* Host;
  const commits = yield* CommitCoordinator;
  const writes = yield* VolumeWrites;
  const access = yield* PathAccess.make;

  const land = Effect.fn("Files.landUpload")(function* ({
    chunkBytes,
    uploadId,
    uploadsRoot,
  }: typeof LandInput.Type) {
    const upload = yield* readDb.read(findUpload(uploadId)).pipe(
      Effect.catchTags({
        NotFound: () => reject("the upload is gone: it expired or was aborted"),
      }),
    );
    const { ifMatch, path, totalBytes, unitId } = upload;
    yield* checkWhole(upload);
    const located = yield* readDb.read(PathAccess.resolve(unitId, path));
    const { directory, relPath, volume } = located;
    if (volume.id !== upload.volumeId) return yield* PathAccess.refused(path, LANDED_ELSEWHERE);
    const parts = Stream.fromIterable(
      Arr.makeBy(Math.ceil(totalBytes / chunkBytes), (index) => index * chunkBytes),
    ).pipe(
      Stream.take(totalBytes === 0 ? 0 : Infinity),
      Stream.mapEffect(
        Effect.fnUntraced(function* (offset) {
          const name = partName(offset, chunkBytes);
          const part = yield* host
            .readFile(`${uploadsRoot}/${uploadId}`, name, { maxBytes: chunkBytes })
            .pipe(Effect.catchTags({ FileUnreadable: () => Effect.succeedNone }));
          const bytes = Option.isSome(part) ? part.value.content.length : 0;
          if (Option.isNone(part) || bytes !== Math.min(chunkBytes, totalBytes - offset)) {
            return yield* reject(`${name} is missing or incomplete`);
          }
          return part.value.content;
        }),
      ),
    );
    const write = Effect.gen(function* () {
      const replaced = yield* access.replacedOf(located);
      yield* access.checkRoom(volume, totalBytes, replaced.bytes, 1 - replaced.inodes);
      yield* access.capped(
        volume,
        totalBytes,
        host.writeStreamToFile(directory, relPath, parts, {
          ...access.ownerOf(located, replaced),
          maxBytes: totalBytes,
        }),
      );
      yield* host.invalidateDiskUsageCache(directory);
    });
    /** As after a node stopped between writing the file and recording it. */
    const isLanded = Effect.gen(function* () {
      const there = yield* digestOf(host.streamFile(directory, relPath, { size: totalBytes })).pipe(
        Effect.option,
      );
      return Option.isSome(there) && there.value === (yield* digestOf(parts));
    });
    yield* writes.direct(volume.id, (locked) =>
      Effect.gen(function* () {
        yield* access.checkParent(located);
        const base = ifMatch === null ? ({ createOnly: true } as const) : { ifMatch };
        const conflict = yield* access
          .checkBase(locked, located, base)
          .pipe(
            Effect.as(undefined),
            Effect.catchTags({ Conflict: (error) => Effect.succeed(error) }),
          );
        if (conflict === undefined) yield* write;
        else if (!(yield* isLanded)) return yield* conflict;
      }).pipe(PathAccess.inPlace(path)),
    );
  });

  return {
    [spec.tag]: StepDefinitions.define(spec, {
      run: Effect.fn("Files.landUploadStep")(function* (_context, input, checkpoint) {
        const landed = yield* checkpoint.read;
        if (Option.isNone(landed)) {
          yield* land(input).pipe(
            Effect.catchTags({
              Conflict: refuseStep,
              FilesNotFound: refuseStep,
              FilesOverDiskLimit: refuseStep,
              FilesPathRefused: refuseStep,
            }),
          );
          yield* checkpoint.write("landed");
        }
        yield* host.removeTree(`${input.uploadsRoot}/${input.uploadId}`);
        yield* commits.commit(forget(input.uploadId));
      }),
    }),
  };
});

/** One operation at a time lands an upload; asking again answers with it. */
const landingKey = (id: Ids.UploadId) =>
  Crypto.sha256Hex(canonicalJson([spec.tag, id, { op: "completeUpload", upload: id }]));

export const make = Effect.fn("Files.makeUploads")(function* (
  access: PathAccess.PathAccess,
  uploadsRoot: string,
  chunkBytes = PathAccess.UPLOAD_CHUNK_BYTES,
) {
  const authorizer = yield* Authorizer;
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const writes = yield* VolumeWrites;
  const room = yield* DiskRoom;
  const operationRunner = yield* OperationRunner;
  const locks = Lease.keyed(LockOrder.Locks.upload);

  const directoryOf = (id: Ids.UploadId) => `${uploadsRoot}/${id}`;

  const uploadOf = ({ expiresAt, id, offset, path, totalBytes }: UploadRow) => ({
    id,
    path,
    offset,
    totalBytes,
    chunkBytes,
    expiresAt,
  });

  /** The upload, if `principal` may still write where it lands. */
  const open = Effect.fn("Files.openUpload")(function* (principal: Principal, id: Ids.UploadId) {
    const now = yield* Clock.currentTimeMillis;
    const upload = yield* readDb.read(findUpload(id));
    yield* authorizer.authorize(principal, "files.write", { unit: upload.unitId });
    if (upload.expiresAt <= now) return yield* NotFound.make({ resource: id });
    const located = yield* access.locate(principal, upload.unitId, (at) => at(upload.path));
    if (located.volume.id !== upload.volumeId) {
      return yield* PathAccess.refused(upload.path, LANDED_ELSEWHERE);
    }
    return upload;
  });

  const createUpload = Effect.fn("Files.createUpload")(
    function* (
      principal: Principal,
      unit: Ids.UnitId,
      path: string,
      totalBytes: number,
      base: PathAccess.WriteBase = { ifMatch: PathAccess.ANY_VERSION },
    ) {
      if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
        return yield* PathAccess.refused(path, "an upload declares its whole size in bytes");
      }
      const located = yield* access.locate(principal, unit, (at) => at(path));
      const { volume } = located;
      yield* PathAccess.notRoot(located);
      const stage = Effect.gen(function* () {
        // The parts are outside the volume, so they take the node's own room.
        yield* room
          .admit("this upload", [{ path: uploadsRoot, bytes: totalBytes }])
          .pipe(Effect.catchTags({ NoDiskRoom: refusedFor(authorizer, principal) }));
        const now = yield* Clock.currentTimeMillis;
        const upload: UploadRow = {
          id: yield* Ids.make("upl"),
          volumeId: volume.id,
          unitId: unit,
          path,
          offset: 0,
          totalBytes,
          ifMatch: "ifMatch" in base ? base.ifMatch : null,
          expiresAt: now + IDLE_MS,
        };
        yield* commits.commit(
          WriteSql.use((sql) =>
            Effect.as(
              sql`
                INSERT INTO upload (id, volume_id, unit_id, path, offset_bytes, total_bytes,
                  if_match, created_at, updated_at, expires_at)
                VALUES (${upload.id}, ${volume.id}, ${unit}, ${path}, 0, ${totalBytes},
                  ${upload.ifMatch}, ${now}, ${now}, ${upload.expiresAt})
              `,
              { result: undefined },
            ),
          ),
        );
        return uploadOf(upload);
      }).pipe(Effect.scoped);
      return yield* writes.serialize(volume.id, (locked) =>
        Effect.gen(function* () {
          yield* access.authorizeAt(principal, located);
          yield* access.checkParent(located);
          yield* access.checkBase(locked, located, base);
          const replaced = yield* access.replacedOf(located);
          const held = yield* access.heldIn(volume.id, located, totalBytes);
          const { bytes, inodes } = replaced;
          yield* access.checkRoom(volume, totalBytes, bytes, 1 - inodes, held);
          return yield* stage;
        }),
      );
    },
    (effect, _principal, _unit, path) => PathAccess.inPlace(path)(effect),
  );

  const appendChunk = Effect.fn("Files.appendChunk")(function* (
    principal: Principal,
    id: Ids.UploadId,
    offset: number,
    chunk: Uint8Array,
  ) {
    return yield* locks.withKey(
      id,
      Effect.gen(function* () {
        const upload = yield* open(principal, id);
        const { totalBytes } = upload;
        const end = offset + chunk.length;
        if (offset !== upload.offset) {
          return yield* reject(`Resume the upload at byte ${upload.offset}`);
        }
        if (end > totalBytes) {
          return yield* reject(`Chunk exceeds the declared upload size of ${totalBytes} bytes`);
        }
        if (chunk.length === 0 || (chunk.length !== chunkBytes && end !== totalBytes)) {
          return yield* reject(
            `Send ${chunkBytes} bytes per chunk, or the remaining bytes for the final chunk`,
          );
        }
        if (offset === 0) {
          yield* host.ensureVolumeDir(uploadsRoot, PARTS_DIRECTORY);
          yield* host.ensureVolumeDir(directoryOf(id), PARTS_DIRECTORY);
        }
        yield* host.writeFileAt(directoryOf(id), partName(offset, chunkBytes), chunk, PART);
        const now = yield* Clock.currentTimeMillis;
        const next = { ...upload, offset: end, expiresAt: now + IDLE_MS };
        yield* authorizer.run(principal, "files.write", { unit: upload.unitId }, () =>
          WriteSql.use((sql) =>
            Effect.as(
              sql`
                UPDATE upload SET offset_bytes = ${end}, updated_at = ${now},
                  expires_at = ${next.expiresAt}
                WHERE id = ${id}
              `,
              { result: undefined },
            ),
          ),
        );
        return uploadOf(next);
      }),
    );
  });

  const completeUpload = Effect.fn("Files.completeUpload")(function* (
    principal: Principal,
    id: Ids.UploadId,
  ) {
    return yield* locks.withKey(
      id,
      Effect.gen(function* () {
        const upload = yield* open(principal, id);
        yield* checkWhole(upload);
        // Answers a volume that another operation holds at once, as a save does.
        yield* readDb.read(Locks.assertUnlocked([Locks.volumeLock(upload.volumeId)]));
        const { unitId } = upload;
        return yield* operationRunner.submit(
          principal,
          "files.write",
          { unit: unitId },
          {
            kind: "files.upload",
            scope: Access.unitScope(unitId),
            steps: [{ tag: spec.tag, input: { uploadId: id, uploadsRoot, chunkBytes } }],
            refs: { requestKey: landingKey(id) },
          },
        );
      }),
    );
  });

  /** Deletes the parts before the row, so that an attempt that fails is made again. */
  const discard = Effect.fn("Files.discardUpload")(function* (id: Ids.UploadId) {
    const landing = yield* readDb.read(Journal.runningOf(landingKey(id)));
    if (Option.isSome(landing)) {
      return yield* OperationBusy.make({ locks: [`upload:${id}`], operations: [landing.value] });
    }
    yield* host.removeTree(directoryOf(id));
    yield* commits.commit(forget(id));
  });

  const abortUpload = Effect.fn("Files.abortUpload")(function* (
    principal: Principal,
    id: Ids.UploadId,
  ) {
    yield* locks.withKey(
      id,
      Effect.gen(function* () {
        const { unitId } = yield* readDb.read(findUpload(id));
        yield* authorizer.authorize(principal, "files.write", { unit: unitId });
        yield* discard(id);
      }),
    );
  });

  const isExpired = Effect.fn("Files.isUploadExpired")(
    function* (id: Ids.UploadId) {
      const now = yield* Clock.currentTimeMillis;
      const { expiresAt } = yield* readDb.read(findUpload(id));
      return expiresAt <= now;
    },
    Effect.catchTags({ NotFound: () => Effect.succeed(true) }),
  );

  /** Deletes expired uploads, and parts whose upload is gone. */
  const pruneExpiredUploads = Effect.gen(function* () {
    const listed = yield* host
      .listDir(uploadsRoot, "", { limit: Number.MAX_SAFE_INTEGER })
      .pipe(Effect.option);
    const directories =
      Option.isSome(listed) && listed.value._tag === "listed" ? listed.value.entries : [];
    const rows = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`SELECT id FROM upload`.pipe(Rows.all(Schema.Struct({ id: Ids.UploadId }))),
      ),
    );
    const names = [...rows.map(({ id }) => id), ...directories.map(({ name }) => name)];
    const pruned: Array<Ids.UploadId> = [];
    for (const id of new Set(names.filter(Schema.is(Ids.UploadId)))) {
      yield* locks.withKey(
        id,
        Effect.gen(function* () {
          if (!(yield* isExpired(id))) return;
          yield* discard(id);
          pruned.push(id);
        }).pipe(
          Effect.catchTags({
            OperationBusy: () => Effect.void,
            HostFsError: (error) => Effect.logWarning("an expired upload's parts stay", error),
            SymlinkRefused: (error) => Effect.logWarning("an expired upload's parts stay", error),
          }),
        ),
      );
    }
    return pruned;
  });

  return { createUpload, appendChunk, completeUpload, abortUpload, pruneExpiredUploads };
});
