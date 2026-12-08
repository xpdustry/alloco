/**
 * Resumable uploads.
 *
 * Each chunk stages as its own part under `uploadsRoot` while reserving the upload's full declared
 * size against the target volume's cap. Completing checks the upload at once, then an operation
 * (`UPLOAD_STEP`) streams all parts into the volume atomically: a large file outlasts any HTTP
 * request. Idle uploads and orphaned staging directories expire after 24 hours.
 */
import { Access, FileMode, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient, type SqlError } from "effect/sql";
import * as Stream from "effect/Stream";

import { Authorizer, type RunOptions } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Crypto from "#crypto/Crypto.ts";
import { canonicalJson } from "#engine/CanonicalJson.ts";
import { Host } from "#host/Host.ts";
import { HOST_ROOT_GID, HOST_ROOT_UID } from "#host/Ownership.ts";
import * as KeyedLock from "#locks/KeyedLock.ts";
import * as LockOrder from "#locks/LockOrder.ts";
import { OperationBusy, StepRefused } from "#ops/Errors.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as Repeats from "#ops/Repeats.ts";
import * as Steps from "#ops/Steps.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { Conflict, NotFound } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";

import { DiskRoom } from "../DiskRoom.ts";
import { UploadRejected } from "../Errors.ts";
import { Volumes } from "../Volumes.ts";
import { VolumeWrites } from "../VolumeWrites.ts";
import * as Managed from "./Managed.ts";
import {
  ANY_VERSION,
  bytesOf,
  FILE,
  inPlace,
  type Located,
  make as makePathAccess,
  mayWrite,
  notRoot,
  type PathAccess,
  pinned,
  type CommittedResult,
  refused,
  resolve,
  writable,
  type WriteBase,
} from "./PathAccess.ts";
import { type FilesRefusal, problemOf } from "./Problems.ts";
import {
  checkChunk,
  checkPart,
  checkWhole,
  partOf,
  partPlan,
  type Progress,
  UPLOAD_CHUNK_BYTES,
} from "./UploadChunks.ts";

const UPLOAD_IDLE_MS = 24 * 60 * 60 * 1000;

const STAGING_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
const STAGING_PART = FileMode.of({ owner: { r: true, w: true } });

export interface Upload {
  readonly id: Ids.UploadId;
  readonly path: string;
  readonly offset: number;
  readonly totalBytes: number;
  readonly chunkBytes: number;
  /** Epoch ms; pruned after this unless another chunk refreshes the upload. */
  readonly expiresAt: number;
}

const UploadRow = Schema.Struct({
  id: Ids.UploadId,
  volume_id: Ids.VolumeId,
  unit_id: Ids.UnitId,
  path: Schema.String,
  offset_bytes: Schema.Int,
  total_bytes: Schema.Int,
  if_match: Schema.NullOr(Schema.String),
  expires_at: Schema.Int,
  completed_at: Schema.NullOr(Schema.Int),
});
type UploadRow = typeof UploadRow.Type;
const isUploadId = Schema.is(Ids.UploadId);
const UploadIdRow = Schema.Struct({ id: Ids.UploadId });

const uploadOf = (row: UploadRow, chunkBytes: number): Upload => ({
  id: row.id,
  path: row.path,
  offset: row.offset_bytes,
  totalBytes: row.total_bytes,
  chunkBytes,
  expiresAt: row.expires_at,
});

const baseOf = (row: UploadRow): WriteBase =>
  row.if_match === null ? { createOnly: true } : { ifMatch: row.if_match };

const progressOf = (row: UploadRow): Progress => ({
  offset: row.offset_bytes,
  totalBytes: row.total_bytes,
  completed: row.completed_at !== null,
});

/** The upload, unless it expired by `now` (`null`: however long ago it expired). */
const findUpload = (id: Ids.UploadId, now: number | null) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT id, volume_id, unit_id, path, offset_bytes, total_bytes, if_match, expires_at,
        completed_at
      FROM upload WHERE id = ${id} AND (${now} IS NULL OR expires_at > ${now})
    `.pipe(Rows.oneOr(UploadRow, () => NotFound.make({ resource: id }))),
  );

const forgetUpload = (row: UploadRow) =>
  SqlClient.SqlClient.use((sql) =>
    Effect.as(sql`DELETE FROM upload WHERE id = ${row.id}`, { result: undefined }),
  );

const stagingIn = (uploadsRoot: string, upload: Ids.UploadId) => `${uploadsRoot}/${upload}`;

/** What staged uploads hold against a volume, and landing a whole one there. */
const assembly = Effect.fn("Files.uploadAssembly")(function* (
  access: PathAccess,
  uploadsRoot: string,
  chunkBytes: number,
) {
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const writes = yield* VolumeWrites;
  const { ownerOf, checkRoom, checkParent, checkBase, replacedOf, capped } = access;
  const stagingOf = (upload: Ids.UploadId) => stagingIn(uploadsRoot, upload);

  const stagedFor = Effect.fn("Files.stagedFor")(function* (
    volume: Ids.VolumeId,
    except: Ids.UploadId | null,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* readDb.read(
      SqlClient.SqlClient.use((sql) =>
        sql`
          SELECT id, volume_id, unit_id, path, offset_bytes, total_bytes, if_match, expires_at,
            completed_at
          FROM upload
          WHERE volume_id = ${volume} AND expires_at > ${now} AND completed_at IS NULL
        `.pipe(Rows.all(UploadRow)),
      ),
    );
    const others = Arr.filter(rows, (row) => row.id !== except);
    return {
      bytes: Arr.reduce(others, 0, (sum, row) => sum + row.total_bytes),
      inodes: others.length,
    };
  });

  const partsOf = (row: UploadRow) =>
    Stream.fromIterable(partPlan(row.total_bytes, chunkBytes)).pipe(
      Stream.mapEffect((part) => {
        const reject = (reason: string) =>
          UploadRejected.make({ uploadId: row.id, offset: part.offset, reason });
        return host.readFile(stagingOf(row.id), part.name, { maxBytes: chunkBytes }).pipe(
          Effect.catchTags({
            FileUnreadable: (unread) =>
              Effect.fail(reject(`part ${part.index} is ${unread.reason}`)),
          }),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(reject(`part ${part.index} is missing`)),
              onSome: (found) => {
                const reason = checkPart(part, found.content.length);
                return reason === undefined
                  ? Effect.succeed(found.content)
                  : Effect.fail(reject(reason));
              },
            }),
          ),
        );
      }),
    );

  const whole = (row: UploadRow) => {
    const reason = checkWhole(progressOf(row));
    return reason === undefined
      ? Effect.void
      : Effect.fail(UploadRejected.make({ uploadId: row.id, offset: row.offset_bytes, reason }));
  };

  const assemble = Effect.fn("Files.assemble")(function* (row: UploadRow, located: Located) {
    yield* whole(row);
    yield* writes.direct(
      located.volume.id,
      Effect.gen(function* () {
        yield* checkParent(located);
        yield* checkBase(located, baseOf(row));
        const replaced = yield* replacedOf(located);
        const staged = yield* stagedFor(located.volume.id, row.id);
        yield* checkRoom(
          located.volume,
          staged.bytes + row.total_bytes,
          replaced.bytes,
          replaced.inodes === 1 ? 0 : staged.inodes + 1,
        );
        const written = yield* capped(
          located.volume,
          row.total_bytes,
          host.writeStreamToFile(located.directory, located.relPath, partsOf(row), {
            ...ownerOf(located, FILE, replaced),
            maxBytes: row.total_bytes,
          }),
        );
        yield* host.invalidateDiskUsageCache(located.directory);
        if (written !== row.total_bytes) {
          return yield* UploadRejected.make({
            uploadId: row.id,
            offset: written,
            reason: `${written} of ${row.total_bytes} bytes were written`,
          });
        }
        const now = yield* Clock.currentTimeMillis;
        yield* commits.commit(
          SqlClient.SqlClient.use((sql) =>
            Effect.as(sql`UPDATE upload SET completed_at = ${now} WHERE id = ${row.id}`, {
              result: undefined,
            }),
          ),
        );
      }).pipe(inPlace(located.path)),
      { serial: true },
    );
  });

  /** Deletes the staged parts, then forgets the upload: a retry after a lost reply finds it gone. */
  const forget = (id: Ids.UploadId) =>
    Effect.andThen(
      host.removeTree(stagingOf(id)),
      commits.commit(
        SqlClient.SqlClient.use((sql) =>
          Effect.as(sql`DELETE FROM upload WHERE id = ${id}`, { result: undefined }),
        ),
      ),
    );

  return { stagingOf, stagedFor, whole, assemble, forget };
});

const UPLOAD_STEP = "storage.files.upload";

/** The `refs.requestKey` of the operation landing `id`; a repeated completion shares it. */
const landingKey = (id: Ids.UploadId) =>
  Crypto.sha256Hex(canonicalJson([UPLOAD_STEP, id, { op: "completeUpload", upload: id }]));

/** The unfinished operation landing `id`: aborting or pruning the upload must wait for it. */
const landingOperation = (id: Ids.UploadId) => Repeats.runningOf(landingKey(id));

/** Where the upload's parts stage and how they were cut, as the upload's Files service had it. */
const UploadInput = Schema.Struct({
  uploadId: Ids.UploadId,
  uploadsRoot: Schema.String,
  chunkBytes: Schema.Int,
  offset: Schema.Int,
});
type UploadInput = typeof UploadInput.Type;

const REFUSALS: ReadonlySet<string> = new Set<FilesRefusal["_tag"]>([
  "FilesExist",
  "FilesNotFound",
  "FilesPathRefused",
  "FilesOverDiskLimit",
  "FilesHelperFailed",
  "UploadRejected",
  "Conflict",
]);

const isRefusal = (error: { readonly _tag: string }): error is FilesRefusal =>
  REFUSALS.has(error._tag);

/** Fails the operation with the problem a refusal answers, as completing it at once would have. */
const refuseWithProblem = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | StepRefused, R> =>
  Effect.catchIf(
    effect,
    (error): error is E & FilesRefusal => isRefusal(error),
    (error) => Effect.fail(StepRefused.make({ reason: error.message, problem: problemOf(error) })),
  );

/** Where an upload lands now; refused once its path resolves into another volume. */
const landingOf = (readDb: ReadDb["Service"], row: UploadRow) =>
  readDb.read(resolve(row.unit_id, row.path)).pipe(
    Effect.filterOrElse(
      (located) => located.volume.id === row.volume_id,
      () => refused(row.path, "the path now lands in another volume"),
    ),
  );

/**
 * Lands a whole upload and forgets it. A retry after a crash skips landing it again once its
 * record says so, then finishes forgetting it. A refusal (the file changed since, the volume is
 * full, a part went missing) fails the operation with its problem; the upload stays for another
 * try until it expires.
 */
export const steps = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const services = yield* Effect.context<
    Authorizer | Host | Volumes | ReadDb | CommitCoordinator | VolumeWrites
  >();
  const handlers: Readonly<Record<string, Steps.StepHandler>> = {
    [UPLOAD_STEP]: Steps.define(UploadInput, {
      state: Schema.Literal("landed"),
      run: Effect.fn("Files.landUpload")(
        function* (_context, input, checkpoint) {
          const access = yield* makePathAccess(input.offset, Managed.guard);
          const { assemble, forget } = yield* assembly(access, input.uploadsRoot, input.chunkBytes);
          const done = yield* checkpoint.read;
          if (Option.isNone(done)) {
            // Expiry cannot take an upload while this runs: pruning skips it.
            const row = yield* readDb.read(findUpload(input.uploadId, null)).pipe(
              Effect.catchTags({
                NotFound: () =>
                  UploadRejected.make({
                    uploadId: input.uploadId,
                    offset: 0,
                    reason: "the upload is gone: it expired or was aborted",
                  }),
              }),
            );
            const located = yield* landingOf(readDb, row);
            if (row.completed_at === null) yield* assemble(row, located);
            yield* checkpoint.write("landed");
          }
          yield* forget(input.uploadId);
        },
        refuseWithProblem,
        Effect.provideContext(services),
      ),
    }),
  };
  return handlers;
});

export const make = Effect.fn("Files.makeUploads")(function* (
  access: PathAccess,
  uploadsRoot: string,
  chunkBytes = UPLOAD_CHUNK_BYTES,
) {
  const authorizer = yield* Authorizer;
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const writes = yield* VolumeWrites;
  const room = yield* DiskRoom;
  const operationRunner = yield* OperationRunner;
  const { locate, authorizeAt, guarded, checkRoom, checkParent, checkBase, replacedOf } = access;
  const { stagingOf, stagedFor, whole } = yield* assembly(access, uploadsRoot, chunkBytes);

  const uploads = KeyedLock.make<Ids.UploadId>({ lock: LockOrder.Locks.upload });

  const uploadChange = <L, C, E, R, E2>(
    principal: Principal,
    id: Ids.UploadId,
    op: "appendChunk" | "completeUpload" | "abortUpload",
    request: unknown,
    runOptions: RunOptions | undefined,
    change: {
      readonly land: (row: UploadRow, located: Located) => Effect.Effect<L, E, R>;
      readonly record: (landed: L) => Effect.Effect<CommittedResult<C>, E2, SqlClient.SqlClient>;
    },
  ) =>
    uploads.withKey(
      id,
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const row = yield* readDb.read(findUpload(id, now));
        const proof = yield* authorizer.authorize(
          principal,
          "files.write",
          { unit: row.unit_id },
          request,
          pinned(runOptions, { op, upload: id }),
        );
        const located = yield* landingOf(readDb, row);
        yield* writable(located);
        if (op === "completeUpload") yield* guarded(principal, located, "change");
        const landed = yield* change.land(row, located);
        return yield* authorizer.record(proof, () => change.record(landed));
      }),
    );

  /**
   * Reserves volume room and creates the staging directory under the volume's serial lock until
   * the upload row commits, preventing concurrent saves or uploads from double-spending quota.
   */
  const stage = Effect.fn("Files.stageUpload")(function* (
    located: Located,
    unit: Ids.UnitId,
    path: string,
    totalBytes: number,
    base: WriteBase,
  ) {
    yield* checkBase(located, base);
    const replaced = yield* replacedOf(located);
    const staged = yield* stagedFor(located.volume.id, null);
    yield* checkRoom(
      located.volume,
      staged.bytes + totalBytes,
      0,
      replaced.inodes === 1 ? 0 : staged.inodes + 1,
    );
    // Parts stage outside the volume's quota, so check host disk room before reserving.
    yield* room.admit("this upload", [{ path: uploadsRoot, bytes: totalBytes }]).pipe(
      Effect.catchTags({
        NoDiskRoom: (refusal) => Conflict.make({ code: "node_disk_full", detail: refusal.message }),
      }),
    );
    const id = yield* Ids.make("upl");
    const now = yield* Clock.currentTimeMillis;
    yield* host.ensureVolumeDir(uploadsRoot, {
      uid: HOST_ROOT_UID,
      gid: HOST_ROOT_GID,
      mode: STAGING_DIRECTORY,
    });
    yield* host.ensureVolumeDir(stagingOf(id), {
      uid: HOST_ROOT_UID,
      gid: HOST_ROOT_GID,
      mode: STAGING_DIRECTORY,
    });
    const row: UploadRow = {
      id,
      volume_id: located.volume.id,
      unit_id: unit,
      path,
      offset_bytes: 0,
      total_bytes: totalBytes,
      if_match: "ifMatch" in base ? base.ifMatch : null,
      expires_at: now + UPLOAD_IDLE_MS,
      completed_at: null,
    };
    return { row, now };
  });

  const createUpload = Effect.fn("Files.createUpload")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    path: string,
    totalBytes: number,
    runOptions?: RunOptions,
    base: WriteBase = { ifMatch: ANY_VERSION },
  ) {
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
      return yield* refused(path, "an upload declares its whole size in bytes");
    }
    const request = {
      op: "createUpload",
      path,
      totalBytes,
      ...("createOnly" in base ? { createOnly: true } : { ifMatch: base.ifMatch }),
    };
    const [located] = yield* locate(principal, unit, [path]);
    if (located === undefined) return yield* Effect.die("one path resolves");
    return yield* writes.serialize(
      located.volume.id,
      Effect.gen(function* () {
        yield* notRoot(located);
        const proof = yield* authorizeAt(
          principal,
          located,
          request,
          pinned(runOptions, { op: "createUpload", path }),
        );
        yield* checkParent(located);
        const { row, now } = yield* stage(located, unit, path, totalBytes, base);
        return yield* authorizer.record(proof, () =>
          SqlClient.SqlClient.use((sql) =>
            Effect.as(
              sql`
                INSERT INTO upload
                  (id, volume_id, unit_id, path, offset_bytes, total_bytes, if_match, created_at,
                    updated_at, expires_at)
                VALUES (${row.id}, ${row.volume_id}, ${unit}, ${path}, 0, ${totalBytes},
                  ${row.if_match}, ${now}, ${now}, ${row.expires_at})
              `,
              { result: uploadOf(row, chunkBytes) },
            ),
          ),
        );
      }).pipe(Effect.scoped),
    );
  });

  const acceptChunk = (row: UploadRow, offsetBytes: number, length: number) => {
    const reason = checkChunk(progressOf(row), offsetBytes, length, chunkBytes);
    return reason === undefined
      ? Effect.void
      : Effect.fail(UploadRejected.make({ uploadId: row.id, offset: offsetBytes, reason }));
  };

  const land = Effect.fn("Files.landChunk")(function* (
    row: UploadRow,
    located: Located,
    offsetBytes: number,
    chunk: Uint8Array,
  ) {
    yield* writes.serialize(
      located.volume.id,
      Effect.gen(function* () {
        const replaced = yield* replacedOf(located);
        const staged = yield* stagedFor(located.volume.id, row.id);
        yield* checkRoom(
          located.volume,
          staged.bytes + row.total_bytes,
          0,
          replaced.inodes === 1 ? 0 : staged.inodes + 1,
        );
      }).pipe(inPlace(located.path)),
    );
    yield* host.writeFileAt(stagingOf(row.id), partOf(offsetBytes, chunkBytes), chunk, {
      mode: STAGING_PART,
      uid: HOST_ROOT_UID,
      gid: HOST_ROOT_GID,
    });
    const now = yield* Clock.currentTimeMillis;
    const next: UploadRow = {
      ...row,
      offset_bytes: offsetBytes + chunk.length,
      expires_at: now + UPLOAD_IDLE_MS,
    };
    return { next, now };
  });

  const appendChunk = Effect.fn("Files.appendChunk")(function* (
    principal: Principal,
    id: Ids.UploadId,
    offsetBytes: number,
    chunk: Uint8Array,
    runOptions?: RunOptions,
  ) {
    const request = { op: "appendChunk", upload: id, offset: offsetBytes, ...bytesOf(chunk) };
    return yield* uploadChange(principal, id, "appendChunk", request, runOptions, {
      land: (row, located) =>
        Effect.andThen(
          acceptChunk(row, offsetBytes, chunk.length),
          land(row, located, offsetBytes, chunk),
        ),
      record: ({ next, now }) =>
        SqlClient.SqlClient.use((sql) =>
          sql`
            UPDATE upload
            SET offset_bytes = ${next.offset_bytes}, updated_at = ${now},
              expires_at = ${next.expires_at}
            WHERE id = ${next.id} AND offset_bytes = ${offsetBytes} AND completed_at IS NULL
            RETURNING id
          `.pipe(
            Rows.oneOr(UploadIdRow, () =>
              UploadRejected.make({
                uploadId: next.id,
                offset: offsetBytes,
                reason: "another chunk landed there first",
              }),
            ),
            Effect.as({ result: uploadOf(next, chunkBytes) }),
          ),
        ),
    });
  });

  /**
   * Checks the upload holds every byte and its caller may land it, then starts the operation that
   * does. Repeating it while that runs answers with the same operation.
   */
  const completeUpload = (principal: Principal, id: Ids.UploadId, runOptions?: RunOptions) =>
    uploads
      .withKey(
        id,
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const row = yield* readDb.read(findUpload(id, now));
          yield* authorizer.read(principal, (viewer) => mayWrite(viewer, row.unit_id));
          const located = yield* landingOf(readDb, row);
          yield* writable(located);
          yield* guarded(principal, located, "change");
          yield* whole(row);
          // Answer a volume another operation holds at once, as a direct write would.
          yield* readDb.read(Locks.assertUnlocked([Locks.volumeLock(row.volume_id)]));
          const request = { op: "completeUpload", upload: id };
          const key = landingKey(id);
          const input: UploadInput = {
            uploadId: id,
            uploadsRoot,
            chunkBytes,
            offset: access.offset,
          };
          return yield* operationRunner
            .submit<"files.write", Repeats.AlreadyRunning | SqlError.SqlError>(
              principal,
              "files.write",
              { unit: row.unit_id },
              {
                kind: "files.upload",
                scope: Access.unitScope(row.unit_id),
                steps: [{ tag: UPLOAD_STEP, input }],
                request,
                refs: { requestKey: key },
                beforeInsert: () => Repeats.answerRepeat(key),
              },
              pinned(runOptions, { op: "completeUpload", upload: id }),
            )
            .pipe(Repeats.orRunning);
        }),
      )
      .pipe(Effect.withSpan("Files.completeUpload"));

  /** Refused while the upload lands: its parts are what the landing streams into the volume. */
  const abortUpload = (principal: Principal, id: Ids.UploadId, runOptions?: RunOptions) =>
    uploadChange(principal, id, "abortUpload", { op: "abortUpload", upload: id }, runOptions, {
      land: Effect.fn("Files.discardParts")(function* (row: UploadRow) {
        const landing = yield* readDb.read(landingOperation(id));
        if (Option.isSome(landing)) {
          return yield* OperationBusy.make({
            locks: [`upload:${id}`],
            operations: [landing.value],
          });
        }
        yield* host.removeTree(stagingOf(id));
        return row;
      }),
      record: forgetUpload,
    }).pipe(Effect.asVoid, Effect.withSpan("Files.abortUpload"));

  /**
   * Prunes an expired upload after rechecking under its lock, unless it is landing. Deletes staged
   * parts before the DB row so a failed removal leaves the upload eligible for the next prune pass.
   */
  const prune = (id: Ids.UploadId) =>
    uploads.withKey(
      id,
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const still = yield* readDb.read(
          SqlClient.SqlClient.use((sql) =>
            sql`SELECT id FROM upload WHERE id = ${id} AND expires_at <= ${now}`.pipe(
              Rows.all(UploadIdRow),
            ),
          ),
        );
        if (still.length === 0) return Option.none<Ids.UploadId>();
        const landing = yield* readDb.read(landingOperation(id));
        if (Option.isSome(landing)) return Option.none<Ids.UploadId>();
        yield* host.removeTree(stagingOf(id));
        yield* commits.commit(
          SqlClient.SqlClient.use((sql) =>
            Effect.as(sql`DELETE FROM upload WHERE id = ${id} AND expires_at <= ${now}`, {
              result: undefined,
            }),
          ),
        );
        return Option.some(id);
      }).pipe(
        Effect.catchTags({
          HostFsError: (failed) =>
            Effect.as(
              Effect.logWarning("an expired upload's parts stay", failed.message),
              Option.none(),
            ),
          SymlinkRefused: (failed) =>
            Effect.as(
              Effect.logWarning("an expired upload's parts stay", failed.message),
              Option.none(),
            ),
        }),
      ),
    );

  /**
   * Deletes an orphaned staging directory whose process crashed before committing its DB row.
   * Once the directory is a day old, no in-flight create can still commit it.
   */
  const pruneUnrecorded = (id: Ids.UploadId) =>
    uploads.withKey(
      id,
      Effect.gen(function* () {
        const recorded = yield* readDb.read(
          SqlClient.SqlClient.use((sql) =>
            sql`SELECT id FROM upload WHERE id = ${id}`.pipe(Rows.all(UploadIdRow)),
          ),
        );
        if (recorded.length > 0) return Option.none<Ids.UploadId>();
        yield* host.removeTree(stagingOf(id));
        return Option.some(id);
      }).pipe(
        Effect.catchTags({
          HostFsError: (failed) =>
            Effect.as(
              Effect.logWarning("unrecorded upload parts stay", failed.message),
              Option.none(),
            ),
          SymlinkRefused: (failed) =>
            Effect.as(
              Effect.logWarning("unrecorded upload parts stay", failed.message),
              Option.none(),
            ),
        }),
      ),
    );

  /**
   * Scans the entire staging root for day-old directories rather than taking a bounded slice, so
   * thousands of active uploads cannot mask an orphan sorted after them.
   */
  const unrecordedBefore = Effect.fn("Files.unrecordedBefore")(function* (cutoff: number) {
    const listed = yield* host.listDir(uploadsRoot, "", { limit: Number.MAX_SAFE_INTEGER });
    if (listed._tag !== "listed") return [];
    return Arr.filterMap(listed.entries, (entry) => {
      const minted = Ids.unixMillisOf(entry.name);
      return entry.type === "directory" &&
        isUploadId(entry.name) &&
        minted !== undefined &&
        minted <= cutoff
        ? Result.succeed(entry.name)
        : Result.failVoid;
    });
  });

  const pruneExpiredUploads = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const expired = yield* readDb.read(
      SqlClient.SqlClient.use((sql) =>
        sql`SELECT id FROM upload WHERE expires_at <= ${now} ORDER BY id`.pipe(
          Rows.all(UploadIdRow),
        ),
      ),
    );
    const pruned = yield* Effect.forEach(expired, (row) => prune(row.id), { concurrency: 1 });
    const orphans = yield* unrecordedBefore(now - UPLOAD_IDLE_MS).pipe(
      Effect.catchTags({
        HostFsError: (failed) =>
          Effect.as(Effect.logWarning("unrecorded upload parts stay", failed.message), []),
        SymlinkRefused: (failed) =>
          Effect.as(Effect.logWarning("unrecorded upload parts stay", failed.message), []),
      }),
    );
    const unrecorded = yield* Effect.forEach(orphans, pruneUnrecorded, { concurrency: 1 });
    return [...Arr.getSomes(pruned), ...Arr.getSomes(unrecorded)];
  });

  return {
    stagedFor,
    createUpload,
    appendChunk,
    completeUpload,
    abortUpload,
    pruneExpiredUploads,
  };
});
