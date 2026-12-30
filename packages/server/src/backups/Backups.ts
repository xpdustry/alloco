import { Access, Backups as Wire, Bytes, type Events, Ids, Retention } from "@alloco/contract";
import * as Codecs from "@alloco/worker/Codecs.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { Statement } from "effect/sql";
import * as Stream from "effect/Stream";

import { Authorizer } from "#access/Authorizer.ts";
import { actorKey, type Principal, selectMounters } from "#access/PrincipalLoader.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as DiskRoom from "#storage/DiskRoom.ts";
import { fetchVolume } from "#storage/VolumeRows.ts";
import { Volumes } from "#storage/Volumes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import {
  archiveRoomOf,
  mountersOf,
  planBackup,
  planRestore,
  refuseIfChanged,
  restorableInto,
  revealOf,
} from "./BackupPlans.ts";
import {
  archiveChanged,
  backupChanged,
  type BackupRow,
  claimDeletion,
  DEFAULT_BACKUPS_DIR,
  encodeDestination,
  fetchBackup,
  makeArchives,
  NODE_LOCAL,
  pinned,
  isBackupKey,
  recordOf,
  selectBackups,
  type StoredDestination,
} from "./BackupRecords.ts";
import { scratchRootOf } from "./BackupScratch.ts";
import { type Destination, digested, type Written } from "./store/BackupDestination.ts";
import { BackupStore } from "./store/BackupStore.ts";
import { UploadTooLarge } from "./store/BackupStoreErrors.ts";

const UPLOAD_KEPT_MS = Retention.UPLOAD_KEPT_HOURS * 60 * 60 * 1000;

const FORMATS: { readonly [Format in Codecs.Format]: Wire.ArchiveFormat } = {
  tar: "tar",
  gzip: "tar.gz",
  bzip2: "tar.bz2",
  xz: "tar.xz",
  zstd: "tar.zst",
  zip: "zip",
};

export interface Options {
  /** alloco's own pinned image, used to run the contained worker for backups and restores. */
  readonly workerImage: string;
  readonly backupsDir?: string;
  /** The volumes directory; backup copies are staged in scratch space beside it. */
  readonly volumesDir?: string;
}

const inUse = (detail: string) => Conflict.make({ code: "backup_in_use", detail });
const unavailable = (detail: string) => Conflict.make({ code: "backup_unavailable", detail });

const refuseManualPastLimit = Effect.fnUntraced(function* (volume: Ids.VolumeId) {
  const sql = yield* ReadSql;
  const count = yield* sql`
    SELECT count(*) AS count FROM backup
    WHERE volume_id = ${volume} AND kind = 'manual' AND state <> 'failed'
  `.pipe(Rows.count);
  if (count < Retention.MANUAL_BACKUPS_MAX) return;
  return yield* Conflict.make({
    code: "backup_limit",
    detail: `The volume already has ${count} manual backups; delete one before taking another.`,
  });
});

const make = Effect.fn("Backups.make")(function* (options: Options) {
  const authorizer = yield* Authorizer;
  const { commit } = yield* CommitCoordinator;
  const operationRunner = yield* OperationRunner;
  const readDb = yield* ReadDb;
  const room = yield* DiskRoom.DiskRoom;
  const store = yield* BackupStore;
  const volumes = yield* Volumes;
  const { workerImage } = options;
  const backupsDir = options.backupsDir ?? DEFAULT_BACKUPS_DIR;
  const archives = yield* makeArchives(backupsDir);

  const logged = (row: BackupRow) => (error: unknown) =>
    Effect.logWarning("a backup deletion failed; the next sweep retries it", error).pipe(
      Effect.annotateLogs({ backup: row.id }),
      Effect.as(false),
    );

  // An upload this node was receiving as it ended is gone with its sender.
  const cutOff = yield* readDb.read(
    selectBackups((sql) => sql`b.kind = 'uploaded' AND b.state = 'running'`),
  );
  yield* Effect.forEach(
    cutOff,
    (row) => Effect.catch(archives.finishDeletion(commit, row), logged(row)),
    { concurrency: 1, discard: true },
  );

  const admitted = (principal: Principal, checks: Arr.NonEmptyReadonlyArray<Access.Check>) =>
    authorizer.admits(principal, checks).pipe(Effect.catchTags({ Invalid: Effect.die }));

  /**
   * Refuses before any server saves or stops, and only a caller with the rights: it tells the
   * volume's size. Each step still holds the room it takes.
   */
  const refuseWithoutRoom = Effect.fn("Backups.refuseWithoutRoom")(function* (
    principal: Principal,
    what: string,
    volume: Ids.VolumeId,
    copiedTo: StoredDestination | undefined,
    restoredBytes = 0,
  ) {
    const claims: Array<{ readonly path: string; readonly bytes: number }> = [];
    let scratchBytes = restoredBytes;
    if (copiedTo !== undefined) {
      const tarBytes = yield* volumes.measureArchive(volume).pipe(
        Effect.catchTags({
          VolumeUnmeasurable: ({ message }) =>
            Conflict.make({ code: "volume_unmeasurable", detail: message }),
        }),
        // The copy measures again, and says what is wrong with the volume.
        Effect.catchIf(
          (error) => error._tag !== "Conflict",
          () => Effect.succeed(0),
        ),
      );
      const bytes = Codecs.zstdBound(tarBytes);
      scratchBytes += bytes;
      if (copiedTo.kind === "local") claims.push({ path: backupsDir, bytes });
    }
    claims.push({ path: scratchRootOf(options.volumesDir), bytes: scratchBytes });
    yield* room.check(what, claims).pipe(
      Effect.catchTags({
        HostFsError: Effect.die,
        NoDiskRoom: DiskRoom.refusedFor(authorizer, principal),
      }),
    );
  });

  const backupChecks = (volume: Ids.VolumeId) =>
    readDb.read(
      Effect.map(fetchVolume(volume), (found): Arr.NonEmptyReadonlyArray<Access.Check> => [
        { action: "backup.create", targets: { volume } },
        ...Arr.map(mountersOf(found, "writers"), (unit) => ({
          action: "power.restart" as const,
          targets: { unit },
        })),
      ]),
    );

  const submissionOf = Effect.fnUntraced(function* (
    volumeId: Ids.VolumeId,
    kind: "manual" | "export" | "scheduled",
  ) {
    const plan = planBackup(volumeId, kind, workerImage);
    const planned = yield* readDb.read(plan);
    const { volume, basis, steps, units, restarts } = planned;
    const submission = {
      kind: "volume.backup",
      scope: basis.scope,
      steps,
      locks: [Locks.volumeLock(volumeId), ...Arr.map(units, Locks.unitLock)],
      requiredChecks: restarts,
      refs: { volumeId },
      input: { volumeId, kind },
      ...(kind === "export"
        ? {
            history: {
              verb: "volume.export" as const,
              detail: { volumeId, volume: volume.name },
            },
          }
        : {}),
      beforeInsert: () =>
        Effect.andThen(
          refuseIfChanged(planned, plan),
          kind === "manual" ? refuseManualPastLimit(volumeId) : Effect.void,
        ),
    };
    return { ...planned, submission };
  });

  const backup = Effect.fn("Backups.backup")(function* (
    principal: Principal,
    volumeId: Ids.VolumeId,
    kind: "manual" | "export" = "manual",
  ) {
    // Before anything is said of the volume, such as that it is empty.
    const checks = yield* backupChecks(volumeId);
    yield* admitted(principal, checks);
    const { submission, backupId, destination } = yield* submissionOf(volumeId, kind);
    const what = kind === "export" ? "this export" : "this backup";
    yield* refuseWithoutRoom(principal, what, volumeId, destination);
    const targets = { volume: volumeId };
    const operationId = yield* operationRunner.submit(
      principal,
      "backup.create",
      targets,
      submission,
    );
    return { operationId, backupId };
  });

  /** Never waits for the volume: a server that starts on it makes it busy. */
  const scheduled = Effect.fn("Backups.scheduled")(function* (volumeId: Ids.VolumeId) {
    const { submission } = yield* submissionOf(volumeId, "scheduled");
    const targets = { volume: volumeId };
    return yield* operationRunner.submitSystem(
      "backup policy",
      "backup.create",
      targets,
      submission,
    );
  });

  const restoreChecks = (backupId: Ids.BackupId, target?: Ids.VolumeId) =>
    readDb.read(
      Effect.map(fetchBackup(backupId), (row): Arr.NonEmptyReadonlyArray<Access.Check> => [
        {
          action: "backup.list",
          targets: { scope: Access.projectScope(row.projectId), resource: row.id },
        },
        { action: "volume.restore", targets: { volume: target ?? row.volumeId } },
        ...revealOf(row),
      ]),
    );

  const restore = Effect.fn("Backups.restore")(function* (
    principal: Principal,
    backupId: Ids.BackupId,
    input: { readonly keepStopped: boolean; readonly volumeId?: Ids.VolumeId | undefined },
  ) {
    const mayRestore = yield* restoreChecks(backupId, input.volumeId);
    yield* admitted(principal, mayRestore);
    const plan = planRestore(backupId, input.keepStopped, workerImage, input.volumeId);
    const planned = yield* readDb.read(plan);
    const { row, volume, steps, locks, checks, basis } = planned;
    const volumeId = volume.id;
    yield* refuseWithoutRoom(
      principal,
      "this restore",
      volumeId,
      basis.destination,
      row.sizeBytes ?? 0,
    );
    return yield* operationRunner.submit(
      principal,
      "volume.restore",
      { volume: volumeId },
      {
        kind: "volume.restore",
        scope: basis.scope,
        steps,
        locks,
        refs: { volumeId, sourceBackupId: backupId },
        input: { volumeId, backupId, keepStopped: input.keepStopped },
        requiredChecks: checks,
        ...(row.kind === "uploaded"
          ? { history: { verb: "volume.import", detail: { volumeId, volume: volume.name } } }
          : {}),
        beforeInsert: () => refuseIfChanged(planned, plan),
      },
    );
  });

  /** A project's backups that the caller reaches, through the project or through their volumes. */
  const list = (principal: Principal, project: Ids.ProjectId) =>
    authorizer.read(
      principal,
      Effect.fnUntraced(function* (viewer) {
        const scope = Access.projectScope(project);
        yield* viewer.reached(scope);
        const rows = yield* selectBackups((sql) => sql`b.project_id = ${project}`);
        const mountersAt = yield* selectMounters(
          rows.flatMap(({ volumeId }) => (volumeId === null ? [] : [volumeId])),
        );
        const reached = yield* viewer.allowedVolumes(
          "backup.list",
          Arr.map(rows, (row) => ({
            row,
            projectId: row.projectId,
            mounters: row.volumeId === null ? [] : mountersAt(row.volumeId),
          })),
        );
        return reached.map(({ row }) => recordOf(row));
      }),
    );

  const get = (principal: Principal, backupId: Ids.BackupId) =>
    authorizer.read(
      principal,
      Effect.fnUntraced(function* (viewer) {
        const row = yield* fetchBackup(backupId);
        const scope = Access.projectScope(row.projectId);
        yield* viewer.require("backup.list", { scope, resource: backupId });
        return recordOf(row);
      }),
    );

  const remove = Effect.fn("Backups.delete")(function* (
    principal: Principal,
    backupId: Ids.BackupId,
  ) {
    const row = yield* readDb.read(fetchBackup(backupId));
    yield* authorizer.run(
      principal,
      "backup.delete",
      { scope: Access.projectScope(row.projectId), resource: backupId },
      Effect.fn("Backups.claimBody")(function* (proof) {
        const current = yield* fetchBackup(proof.targets.resource);
        const now = yield* Clock.currentTimeMillis;
        const claimed = yield* claimDeletion(current, now);
        if (claimed.result) return { result: undefined, events: claimed.events };
        if (current.state === "running") {
          return yield* inUse(
            "This backup is still being made; delete it once it is done or failed.",
          );
        }
        const { incomplete } = yield* fetchVolume(current.volumeId);
        return yield* inUse(
          incomplete?.safety === backupId
            ? "This backup protects a volume whose restore stopped halfway. Restore it or keep the current files first."
            : "An operation is using this backup. Try again when it finishes.",
        );
      }),
    );
    yield* archives.finishDeletion(commit, row);
  });

  const download = Effect.fn("Backups.download")(function* (
    principal: Principal,
    backupId: Ids.BackupId,
  ) {
    const row = yield* readDb.read(fetchBackup(backupId));
    const scope = Access.projectScope(row.projectId);
    // Decided at once: a link that adds one right to a token is no use without the other.
    yield* authorizer.read(principal, (viewer) =>
      viewer.requireAll([
        { action: "backup.download", targets: { scope, resource: backupId } },
        ...revealOf(row),
      ]),
    );
    if (row.kind === "uploaded") {
      return yield* unavailable(
        "An uploaded archive does not download: it is what was sent to restore.",
      );
    }
    const { state, sha256, sizeBytes, format } = row;
    if (state !== "done" || sha256 === null || sizeBytes === null || format === null) {
      return yield* unavailable("Only a finished backup downloads.");
    }
    const destination = yield* archives.resolve(row.destination, row.organisationId);
    const stored = yield* store.head(destination, row.objectKey);
    if (Option.isNone(stored)) {
      return yield* unavailable("The backup's archive is no longer in its destination.");
    }
    // A corrupt archive ends the download with an error, after its last byte.
    const { stream: bytes } = digested(row.objectKey, store.get(destination, row.objectKey), {
      bytes: sizeBytes,
      sha256,
    });
    return { format, sizeBytes, sha256, bytes };
  });

  /** Receives an archive to restore the volume from. Nothing is kept unless all of it arrives. */
  const upload = Effect.fn("Backups.upload")(function* (
    principal: Principal,
    volumeId: Ids.VolumeId,
    input: {
      readonly declaredBytes: number | undefined;
      readonly body: Stream.Stream<Uint8Array, Conflict>;
    },
  ) {
    yield* admitted(principal, [{ action: "volume.restore", targets: { volume: volumeId } }]);
    const { declaredBytes: declared } = input;
    if (declared === undefined) {
      return yield* Invalid.make({
        code: "length_required",
        detail: "Send the archive's size as Content-Length or X-Upload-Length.",
      });
    }
    const volume = yield* readDb.read(fetchVolume(volumeId));
    yield* restorableInto(volume, volume.projectId);
    const fits = archiveRoomOf(volume);
    const limitBytes = Math.min(fits, Retention.UPLOAD_MAX_BYTES);
    const tooLarge = (detail: string) => UploadTooLarge.make({ limitBytes, detail });
    if (declared > limitBytes) {
      return yield* tooLarge(
        limitBytes === fits
          ? `${volume.name} holds at most ${Bytes.format(volume.capBytes)}; the archive is ${Bytes.format(declared)}.`
          : `An upload takes at most ${Bytes.format(limitBytes)}; the archive is ${Bytes.format(declared)}.`,
      );
    }
    const id = yield* Ids.make("bak");
    // The random part keeps it apart from a key this node made for the same IDs before a rollback.
    const key = `${volumeId}/${id}.${yield* Ids.nonce}.upload`;
    const local: Destination = { kind: "local", root: backupsDir };
    const named = { id, projectId: volume.projectId, volumeId };
    const destination = yield* encodeDestination(NODE_LOCAL);

    const arrive = authorizer.run(
      principal,
      "volume.restore",
      { volume: volumeId },
      Effect.fn("Backups.arrive")(function* (proof) {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        const arriving = yield* sql`
          SELECT count(*) AS count FROM backup
          WHERE volume_id = ${volumeId} AND kind = 'uploaded' AND state = 'running'
        `.pipe(Rows.count);
        if (arriving > 0) {
          return yield* Conflict.make({
            code: "upload_in_progress",
            detail: `An archive is already arriving for ${volume.name}. Wait for it, or cancel it, first.`,
          });
        }
        // A volume keeps only its latest upload.
        yield* sql`
          UPDATE backup SET expires_at = ${now}
          WHERE volume_id = ${volumeId} AND kind = 'uploaded' AND expires_at > ${now}
        `;
        yield* sql`
          INSERT INTO backup
            (id, project_id, volume_id, volume_name, destination_json, kind, object_key, state,
              size_bytes, created_at, uploaded_by, expires_at)
          VALUES (${id}, ${volume.projectId}, ${volumeId}, ${volume.name}, ${destination},
            'uploaded', ${key}, 'running', ${declared}, ${now}, ${actorKey(proof.actor)},
            ${now + UPLOAD_KEPT_MS})
        `;
        return {
          result: undefined,
          events: [yield* backupChanged(named, "running", declared, now)],
        };
      }),
    );

    const arrived = ({ bytes, sha256 }: Written, format: Wire.ArchiveFormat) =>
      commit(
        Effect.gen(function* () {
          const sql = yield* WriteSql;
          const now = yield* Clock.currentTimeMillis;
          yield* sql`
            UPDATE backup SET state = 'done', sha256 = ${sha256}, format = ${format},
              finished_at = ${now}, expires_at = ${now + UPLOAD_KEPT_MS}
            WHERE id = ${id}
          `;
          return {
            result: undefined,
            events: [yield* backupChanged(named, "done", bytes, now)],
          };
        }),
      );

    let total = 0;
    let recorded = false;
    const receive = Effect.fn("Backups.receive")(function* () {
      const body = Stream.tap(input.body, (chunk) => {
        total += chunk.byteLength;
        return total > declared
          ? tooLarge(`The archive is larger than its declared ${declared} bytes.`)
          : Effect.void;
      });
      const written = yield* store.put(local, key, body);
      if (written.bytes !== declared) {
        return yield* Conflict.make({
          code: "upload_rejected",
          detail: `The archive ended after ${written.bytes} of its declared ${declared} bytes.`,
        });
      }
      const head = yield* Stream.runHead(store.get(local, key));
      const start = Option.getOrElse(head, () => new Uint8Array());
      const format = FORMATS[Codecs.sniff(Buffer.from(start))];
      yield* Effect.uninterruptible(
        Effect.andThen(
          arrived(written, format),
          Effect.sync(() => {
            recorded = true;
          }),
        ),
      );
    });

    // One whose sender hung up as it was recorded is kept: it arrived whole.
    const receiving = Effect.acquireUseRelease(arrive, receive, () =>
      recorded
        ? Effect.void
        : readDb.read(fetchBackup(id)).pipe(
            Effect.flatMap((row) => archives.finishDeletion(commit, row)),
            Effect.ignore,
          ),
    );
    yield* room
      .admit("this upload", [{ path: backupsDir, bytes: declared, written: () => total }])
      .pipe(
        Effect.catchTags({ HostFsError: Effect.die }),
        Effect.andThen(receiving),
        Effect.scoped,
        Effect.catchTags({
          BackupCorrupt: Effect.die,
          BackupNotFound: Effect.die,
          NoDiskRoom: DiskRoom.refusedFor(authorizer, principal),
        }),
      );
    return yield* Effect.map(readDb.read(fetchBackup(id)), recordOf);
  });

  /** Deletes what `where` finds, and returns what went. The rest waits for the next pass. */
  const sweep = Effect.fnUntraced(function* (where: (sql: Query) => Statement.Fragment) {
    const rows = yield* readDb.read(selectBackups(where));
    const gone = yield* Effect.filter(
      rows,
      (row) =>
        (row.state === "deleting"
          ? Effect.as(archives.finishDeletion(commit, row), true)
          : archives.remove(commit, row)
        ).pipe(Effect.catch(logged(row))),
      { concurrency: 1 },
    );
    return Arr.map(gone, ({ id }) => id);
  });

  /** Finishes deletions, and deletes expired transfers and all but the newest safety backups. */
  const settle = Effect.flatMap(Clock.currentTimeMillis, (now) =>
    sweep(
      (sql) => sql`
        b.state = 'deleting'
        OR (b.expires_at <= ${now} AND b.state <> 'running' AND NOT ${pinned(sql, sql`b.id`)})
        OR (b.kind = 'safety' AND b.state IN ('done', 'missing')
          AND NOT ${pinned(sql, sql`b.id`)}
          AND (
            SELECT count(*) FROM backup newer
            WHERE newer.volume_id = b.volume_id AND newer.kind = 'safety'
              AND newer.state IN ('done', 'missing') AND newer.seq > b.seq
          ) >= ${Retention.SAFETY_BACKUPS_KEPT})
      `,
    ),
  ).pipe(Effect.withSpan("Backups.settle"));

  const expireFailed = (before: number) =>
    Effect.map(
      sweep((sql) => sql`b.state = 'failed' AND coalesce(b.finished_at, b.created_at) < ${before}`),
      Arr.length,
    );

  const finishDeletions = (ids: ReadonlyArray<Ids.BackupId>) =>
    ids.length === 0
      ? Effect.succeed([])
      : sweep((sql) => sql`b.state = 'deleting' AND ${sql.in("b.id", ids)}`);

  /** One backup of each destination that `where` finds backups in. */
  const destinations = (where: (sql: Query) => Statement.Fragment) =>
    Effect.map(readDb.read(selectBackups(where)), (rows) =>
      Object.values(
        Arr.groupBy(rows, ({ destination, organisationId }) =>
          destination.kind === "local"
            ? "local"
            : Arr.join([organisationId, ...Object.values(destination)], " "),
        ),
      ),
    );

  /** Clears the parts that uploads cut short left in each bucket: it charges for them. */
  const sweepUploads = Effect.gen(function* () {
    for (const [{ destination, organisationId }] of yield* destinations((sql) => sql`true`)) {
      yield* archives.resolve(destination, organisationId).pipe(
        Effect.flatMap((resolved) => store.sweepUploads(resolved, isBackupKey)),
        Effect.catch((error) =>
          Effect.logWarning("a bucket's unfinished uploads could not be cleared", error),
        ),
      );
    }
  }).pipe(Effect.withSpan("Backups.sweepUploads"));

  /** `None` for a destination that cannot be listed now: that says nothing about its archives. */
  const keysIn = Effect.fnUntraced(function* ({ destination, organisationId }: BackupRow) {
    const resolved = yield* archives.resolve(destination, organisationId);
    const objects = yield* store.list(resolved);
    return new Set(Arr.map(objects, ({ key }) => key));
  });

  /** Marks finished backups whose archive is gone `missing`, and those found again `done`. */
  const checkArchives = Effect.gen(function* () {
    const groups = yield* destinations((sql) => sql`b.state IN ('done', 'missing')`);
    const changed: Array<{ readonly row: BackupRow; readonly state: "done" | "missing" }> = [];
    for (const group of groups) {
      const keys = yield* keysIn(group[0]).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("a backup destination could not be listed", error),
        ),
        Effect.option,
      );
      if (Option.isNone(keys)) continue;
      for (const row of group) {
        const state = keys.value.has(row.objectKey) ? "done" : "missing";
        if (state !== row.state) changed.push({ row, state });
      }
    }
    if (changed.length === 0) return { missing: [], found: [] };
    return yield* commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        const missing: Array<Ids.BackupId> = [];
        const found: Array<Ids.BackupId> = [];
        const events: Array<Events.EventDraft> = [];
        for (const { row, state } of changed) {
          // A deletion or a restore that began since the listing wins.
          const updated = yield* sql`
            UPDATE backup SET state = ${state}
            WHERE id = ${row.id} AND state = ${row.state} AND NOT EXISTS (
              SELECT 1 FROM operation WHERE finished_at IS NULL AND source_backup_id = ${row.id}
            )
            RETURNING id
          `;
          if (updated.length === 0) continue;
          (state === "missing" ? missing : found).push(row.id);
          events.push(...(yield* archiveChanged(row, state, now)));
        }
        return { result: { missing, found }, events };
      }),
    );
  }).pipe(Effect.withSpan("Backups.checkArchives"));

  return {
    upload,
    list,
    get,
    backupChecks,
    restoreChecks,
    delete: remove,
    download,
    backup,
    scheduled,
    restore,
    settle,
    expireFailed,
    finishDeletions,
    checkArchives,
    sweepUploads,
  } as const;
});

export class Backups extends Context.Service<Backups>()("alloco/backups/Backups", { make }) {}

/** Requires the operation runner, whose registry must include the backup steps. */
export const layer = (options: Options) => Layer.effect(Backups, make(options));
