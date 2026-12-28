import { Access, Backups as Wire, Bytes, Ids, Retention } from "@alloco/contract";
import { isPrepared } from "@alloco/runtime/engine/VolumePresence.ts";
import * as Codecs from "@alloco/worker/Codecs.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { Check } from "#access/AccessPolicy.ts";
import { Authorizer } from "#access/Authorizer.ts";
import { type Principal, actorKey } from "#access/PrincipalLoader.ts";
import * as Locks from "#ops/Locks.ts";
import type { Submission } from "#ops/OperationControl.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as DiskRoom from "#storage/DiskRoom.ts";
import { fetchVolume, requireComplete, writersOf, workScopeOf } from "#storage/VolumeRows.ts";
import { Volumes } from "#storage/Volumes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, Invalid, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as Archive from "./Archive.ts";
import { UploadTooLarge } from "./BackupErrors.ts";
import {
  archiveRoomOf,
  backupSteps,
  listingOf,
  refuseIfDestinationGone,
  refuseIfFiledElsewhere,
  refuseIfMountersChanged,
  refuseIfPolicyChanged,
  refuseIfPreparedSince,
  refuseLargerThan,
  refuseManualPastLimit,
  refuseUnlessFinished,
  refuseWhileStarting,
  restorableInto,
  restartsOf,
  restoreSteps,
  revealOf,
} from "./BackupPlans.ts";
import { BackupKind, backupChanged, forgetBackup, takeCaptureSeq } from "./BackupRecords.ts";
import { OrgRow, recordOf, rowOf } from "./BackupRows.ts";
import type { Options } from "./Backups.ts";
import { backupClaims } from "./BackupScratch.ts";
import { NODE_LOCAL, StoredDestination, type resolver } from "./BackupTargets.ts";
import { type Destination, digester } from "./store/BackupDestination.ts";
import { BackupStore } from "./store/BackupStore.ts";
import { BackupCorrupt } from "./store/BackupStoreErrors.ts";

const UPLOAD_KEPT_MS = Retention.UPLOAD_KEPT_HOURS * 60 * 60 * 1000;

const encodeDestination = Schema.encodeEffect(Schema.fromJsonString(StoredDestination));

/** The bytes of an upload `sniff` reads its format from. */
const HEAD_BYTES = 8;

const FORMATS: { readonly [Format in Codecs.Format]: Wire.ArchiveFormat } = {
  tar: "tar",
  gzip: "tar.gz",
  bzip2: "tar.bz2",
  xz: "tar.xz",
  zstd: "tar.zst",
  zip: "zip",
};

const bounded = (body: Stream.Stream<Uint8Array, Conflict>, limit: number) =>
  Stream.mapAccumEffect(
    body,
    () => 0,
    (total, chunk) => {
      const next = total + chunk.byteLength;
      return next > limit
        ? Effect.fail(
            UploadTooLarge.make({
              limitBytes: limit,
              detail: `The archive is larger than its declared ${limit} bytes.`,
            }),
          )
        : Effect.succeed([next, [chunk]] as const);
    },
  );

interface BackupRequestsDependencies {
  readonly scratchRoot: string;
  readonly backupsDir: string;
  readonly options: Options;
  readonly resolve: Effect.Success<typeof resolver>;
}

export const makeBackupRequests = Effect.fnUntraced(function* ({
  scratchRoot,
  backupsDir,
  options,
  resolve,
}: BackupRequestsDependencies) {
  const authorizer = yield* Authorizer;
  const volumes = yield* Volumes;
  const room = yield* DiskRoom.DiskRoom;
  const readDb = yield* ReadDb;
  const operationRunner = yield* OperationRunner;
  const store = yield* BackupStore;
  const commits = yield* CommitCoordinator;

  const local: Destination = { kind: "local", root: backupsDir };

  const admitted = (principal: Principal, checks: Arr.NonEmptyReadonlyArray<Access.Check>) =>
    authorizer.admits(principal, checks).pipe(Effect.catchTags({ Invalid: Effect.die }));

  const owned = (backup: Ids.BackupId) =>
    readDb.read(
      ReadSql.use((sql) =>
        Effect.gen(function* () {
          const row = yield* rowOf(backup);
          const [project] = yield* sql`
          SELECT organisation_id FROM project WHERE id = ${row.project_id}
        `.pipe(Rows.all(OrgRow));
          if (project === undefined) return yield* NotFound.make({ resource: backup });
          return { row, org: project.organisation_id };
        }),
      ),
    );

  const download = Effect.fn("Backups.download")(function* (
    principal: Principal,
    backup: Ids.BackupId,
  ) {
    const { row, org } = yield* owned(backup);
    const scope = Access.projectScope(row.project_id);
    // The archive goes to the caller in plaintext, so its managed files take `secret.reveal`
    // too. Both are decided at once: a link that adds one to a token is no use without the other.
    yield* authorizer.read(principal, (viewer) =>
      viewer.requireAll([
        { action: "backup.download", targets: { scope, resource: backup } },
        ...(row.managed_files === 1
          ? [{ action: "secret.reveal", targets: { scope } } satisfies Check]
          : []),
      ]),
    );
    if (row.kind === "uploaded") {
      return yield* Conflict.make({
        code: "backup_unavailable",
        detail: "An uploaded archive does not download: it is what was sent to restore.",
      });
    }
    if (
      row.state !== "done" ||
      row.sha256 === null ||
      row.size_bytes === null ||
      row.format === null
    ) {
      return yield* Conflict.make({
        code: "backup_unavailable",
        detail: "Only a finished backup downloads.",
      });
    }
    const destination = yield* resolve(row.destination_json, org, backupsDir);
    const found = yield* store.head(destination, row.object_key);
    if (Option.isNone(found)) {
      return yield* Conflict.make({
        code: "backup_unavailable",
        detail: "The backup's archive is no longer in its destination.",
      });
    }
    const sha256 = row.sha256;
    const sizeBytes = row.size_bytes;
    const digest = digester();
    // Verified after the last byte is sent: a corrupt archive ends the download with an error.
    const checked = Stream.fromEffectDrain(
      Effect.suspend(() => {
        const read = digest.finish();
        return read.sha256 === sha256 && read.bytes === sizeBytes
          ? Effect.void
          : BackupCorrupt.make({
              key: row.object_key,
              expected: `${sizeBytes} bytes, sha256 ${sha256}`,
              actual: `${read.bytes} bytes, sha256 ${read.sha256}`,
            });
      }),
    );
    const bytes = store.get(destination, row.object_key).pipe(
      Stream.tap((chunk) => Effect.sync(() => digest.update(chunk))),
      Stream.concat(checked),
    );
    return { format: row.format, sizeBytes, sha256, bytes };
  });

  const upload = Effect.fn("Backups.upload")(function* (
    principal: Principal,
    volumeId: Ids.VolumeId,
    input: {
      readonly declaredBytes: number | undefined;
      readonly body: Stream.Stream<Uint8Array, Conflict>;
    },
  ) {
    yield* admitted(principal, [{ action: "volume.restore", targets: { volume: volumeId } }]);
    const declared = input.declaredBytes;
    if (declared === undefined) {
      return yield* Invalid.make({
        code: "length_required",
        detail: "Send the archive's size as Content-Length or X-Upload-Length.",
      });
    }
    const volume = yield* readDb.read(fetchVolume(volumeId));
    yield* restorableInto(volume, volume.projectId);
    const fits = archiveRoomOf(volume);
    const limit = Math.min(fits, Retention.UPLOAD_MAX_BYTES);
    if (declared > limit) {
      return yield* UploadTooLarge.make({
        limitBytes: limit,
        detail:
          limit === fits
            ? `${volume.name} holds at most ${Bytes.format(volume.capBytes)}; the archive is ${Bytes.format(declared)}.`
            : `An upload takes at most ${Bytes.format(Retention.UPLOAD_MAX_BYTES)}; the archive is ${Bytes.format(declared)}.`,
      });
    }
    const backupId = yield* Ids.make("bak");
    // The random part keeps it apart from a key this node made for the same IDs before a rollback.
    const key = `${volume.id}/${backupId}.${yield* Ids.nonce}.upload`;
    const head = new Uint8Array(HEAD_BYTES);
    let headBytes = 0;
    const keepHead = (chunk: Uint8Array) =>
      Effect.sync(() => {
        const take = Math.min(HEAD_BYTES - headBytes, chunk.byteLength);
        if (take <= 0) return;
        head.set(chunk.subarray(0, take), headBytes);
        headBytes += take;
      });
    const arrive = authorizer.run(
      principal,
      "volume.restore",
      { volume: volume.id },
      Effect.fn("Backups.arrive")(function* (proof) {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        const arriving = yield* sql`
          SELECT count(*) AS count FROM backup
          WHERE volume_id = ${volume.id} AND kind = 'uploaded' AND state = 'running'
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
          WHERE volume_id = ${volume.id} AND kind = 'uploaded' AND expires_at > ${now}
        `;
        const destination = yield* Effect.orDie(encodeDestination(NODE_LOCAL));
        const seq = yield* takeCaptureSeq;
        yield* sql`
          INSERT INTO backup
            (id, project_id, volume_id, volume_name, destination_json, kind, object_key, state,
              size_bytes, managed_files, seq, created_at, uploaded_by, expires_at)
          VALUES (${backupId}, ${volume.projectId}, ${volume.id}, ${volume.name},
            ${destination}, 'uploaded', ${key}, 'running', ${declared}, 0, ${seq}, ${now},
            ${actorKey(proof.actor)}, ${now + UPLOAD_KEPT_MS})
        `;
        return {
          result: undefined,
          events: [yield* backupChanged(volume.projectId, backupId, "running", declared, now)],
        };
      }),
    );
    const arrived = (written: { readonly bytes: number; readonly sha256: string }) =>
      commits.commit(
        Effect.gen(function* () {
          const sql = yield* WriteSql;
          const now = yield* Clock.currentTimeMillis;
          const state = Archive.finished(true);
          const format = FORMATS[Codecs.sniff(Buffer.from(head.subarray(0, headBytes)))];
          yield* sql`
            UPDATE backup SET state = ${state}, sha256 = ${written.sha256}, format = ${format},
              finished_at = ${now}, expires_at = ${now + UPLOAD_KEPT_MS}
            WHERE id = ${backupId}
          `;
          return {
            result: undefined,
            events: [yield* backupChanged(volume.projectId, backupId, state, written.bytes, now)],
          };
        }),
      );
    const receive = Effect.fn("Backups.receive")(function* (
      restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
    ) {
      // Only waiting on the sender is interruptible: once the archive is whole, it is stored
      // and recorded even if its sender hangs up.
      const body = Stream.transformPull(
        bounded(input.body, declared).pipe(Stream.tap(keepHead)),
        (pull) => Effect.succeed(restore(pull)),
      );
      const written = yield* store
        .put(local, key, body)
        .pipe(Effect.catchTags({ BackupCorrupt: Effect.die }));
      if (written.bytes !== declared) {
        return yield* Conflict.make({
          code: "upload_rejected",
          detail: `The archive ended after ${written.bytes} of its declared ${declared} bytes.`,
        });
      }
      yield* arrived(written);
    });
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* room.admit("this upload", [{ path: backupsDir, bytes: declared }]).pipe(
          Effect.catchTags({
            NoDiskRoom: DiskRoom.refusedFor(authorizer, principal),
            HostFsError: Effect.die,
          }),
        );
        // The arrival is acquired whole: an interrupt either stops it or finds its release set.
        yield* Effect.uninterruptibleMask((restore) =>
          Effect.acquireUseRelease(
            arrive,
            () => receive(restore),
            (_, exit) =>
              exit._tag === "Success"
                ? Effect.void
                : Effect.ignore(
                    Effect.andThen(
                      store.remove(local, key),
                      commits.commit(
                        Effect.flatMap(Clock.currentTimeMillis, (now) =>
                          forgetBackup({ id: backupId, project_id: volume.projectId }, now),
                        ),
                      ),
                    ),
                  ),
          ),
        );
      }),
    );
    const stored = yield* readDb.read(rowOf(backupId));
    return recordOf(stored);
  });

  const refuseWithoutRoom = Effect.fn("Backups.refuseWithoutRoom")(function* (
    what: string,
    volumeId: Ids.VolumeId,
    copied: StoredDestination | undefined,
    restored: number,
  ) {
    const archive =
      copied === undefined
        ? Option.none<number>()
        : yield* volumes.measureArchive(volumeId).pipe(
            Effect.asSome,
            Effect.catchTags({
              VolumeUnmeasurable: (refusal) =>
                Conflict.make({ code: "volume_unmeasurable", detail: refusal.message }),
            }),
            Effect.catchIf(
              (error) => error._tag !== "Conflict",
              () => Effect.succeedNone,
            ),
          );
    const claims = [
      ...(copied === undefined || Option.isNone(archive)
        ? []
        : backupClaims(scratchRoot, backupsDir, copied, archive.value)),
      ...(restored > 0 ? [{ path: scratchRoot, bytes: restored }] : []),
    ];
    yield* room.check(what, claims).pipe(Effect.catchTags({ HostFsError: Effect.die }));
  });

  const backupSubmission = Effect.fn("Backups.backupSubmission")(function* (
    volumeId: Ids.VolumeId,
    kind: BackupKind,
  ) {
    return yield* readDb.read(
      Effect.gen(function* () {
        const { volume, steps, policy, destination, backupId } = yield* backupSteps(
          volumeId,
          kind,
          options.workerImage,
        );
        const writers = yield* writersOf(volumeId);
        const units = Arr.dedupe(Arr.map(writers, (writer) => writer.unitId));
        const scope = yield* workScopeOf(volumeId, volume.projectId);
        const submission = {
          kind: "volume.backup",
          scope,
          steps,
          locks: [Locks.volumeLock(volumeId), ...Arr.map(units, Locks.unitLock)],
          requiredChecks: restartsOf(units),
          refs: { volumeId },
          input: { volumeId, kind },
          ...(kind === "export"
            ? { history: { verb: "volume.export", detail: { volumeId, volume: volume.name } } }
            : {}),
          beforeInsert: () =>
            Effect.all(
              [
                requireComplete({ volume: volumeId }),
                refuseIfDestinationGone(destination),
                refuseIfPolicyChanged(volumeId, kind, policy),
                refuseIfMountersChanged(volumeId, units, writersOf),
                refuseIfFiledElsewhere(volume, scope),
              ],
              { concurrency: 1, discard: true },
            ),
        } satisfies Submission<Conflict>;
        return {
          submission,
          destination,
          backupId,
          volume,
        };
      }),
    );
  });

  const backupChecks = (volume: Ids.VolumeId) =>
    readDb.read(
      Effect.map(writersOf(volume), (writers): Arr.NonEmptyReadonlyArray<Access.Check> => [
        { action: "backup.create", targets: { volume } },
        ...restartsOf(Arr.dedupe(Arr.map(writers, (writer) => writer.unitId))),
      ]),
    );

  const restoreChecks = (backup: Ids.BackupId, target?: Ids.VolumeId) =>
    readDb.read(
      Effect.map(rowOf(backup), (row): Arr.NonEmptyReadonlyArray<Access.Check> => [
        listingOf(row),
        { action: "volume.restore", targets: { volume: target ?? row.volume_id } },
        ...revealOf(row),
      ]),
    );

  const backup = Effect.fn("Backups.backup")(function* (
    principal: Principal,
    volumeId: Ids.VolumeId,
    kind: "manual" | "export" = "manual",
  ) {
    const { submission, destination, backupId, volume } = yield* backupSubmission(volumeId, kind);
    // Check permissions before disk room so unauthorized callers cannot probe volume size or free space.
    yield* admitted(principal, [
      { action: "backup.create", targets: { volume: volumeId } },
      ...submission.requiredChecks,
    ]);
    if (volume.allocation === null || !isPrepared(volume.allocation.preparation)) {
      return yield* Conflict.make({
        code: "backup_unavailable",
        detail: `${volume.name} is empty because no server has mounted it yet.`,
      });
    }
    yield* refuseWithoutRoom(
      kind === "export" ? "this export" : "this backup",
      volumeId,
      destination,
      0,
    ).pipe(Effect.catchTags({ NoDiskRoom: DiskRoom.refusedFor(authorizer, principal) }));
    const operationId = yield* operationRunner.submit(
      principal,
      "backup.create",
      { volume: volumeId },
      kind === "export"
        ? submission
        : {
            ...submission,
            beforeInsert: () =>
              Effect.andThen(submission.beforeInsert(), refuseManualPastLimit(volumeId)),
          },
    );
    return { operationId, backupId };
  });

  /** Never waits for the volume: a server that starts on it makes it busy. */
  const scheduled = Effect.fn("Backups.scheduled")(function* (volumeId: Ids.VolumeId) {
    const { submission, volume } = yield* backupSubmission(volumeId, "scheduled");
    if (volume.allocation === null || !isPrepared(volume.allocation.preparation))
      return yield* Conflict.make({
        code: "volume_incomplete",
        detail: "Volume preparation is incomplete.",
      });
    return yield* operationRunner.submitSystem(
      "backup policy",
      "backup.create",
      { volume: volumeId },
      {
        ...submission,
        beforeInsert: () =>
          Effect.andThen(submission.beforeInsert(), refuseWhileStarting(volumeId)),
      },
    );
  });

  const restore = Effect.fn("Backups.restore")(function* (
    principal: Principal,
    backupId: Ids.BackupId,
    input: { readonly keepStopped: boolean; readonly volumeId?: Ids.VolumeId | undefined },
  ) {
    const checks = yield* restoreChecks(backupId, input.volumeId);
    yield* admitted(principal, checks);
    const {
      volume,
      scope,
      steps,
      locks,
      checkMounters,
      archiveBytes,
      safetyDestination,
      sourceChecks,
      fresh,
      uploaded,
    } = yield* readDb.read(
      restoreSteps(backupId, input.keepStopped, options.workerImage, input.volumeId),
    );
    yield* refuseLargerThan(volume, archiveBytes);
    yield* refuseWithoutRoom("this restore", volume.id, safetyDestination, archiveBytes).pipe(
      Effect.catchTags({ NoDiskRoom: DiskRoom.refusedFor(authorizer, principal) }),
    );
    return yield* operationRunner.submit(
      principal,
      "volume.restore",
      { volume: volume.id },
      {
        kind: "volume.restore",
        scope,
        steps,
        locks,
        refs: { volumeId: volume.id, sourceBackupId: backupId },
        input: { volumeId: volume.id, backupId, keepStopped: input.keepStopped },
        requiredChecks: sourceChecks,
        ...(uploaded
          ? {
              history: {
                verb: "volume.import",
                detail: { volumeId: volume.id, volume: volume.name },
              },
            }
          : {}),
        beforeInsert: () =>
          Effect.all(
            [
              refuseUnlessFinished(backupId),
              refuseIfDestinationGone(safetyDestination),
              checkMounters,
              refuseIfFiledElsewhere(volume, scope),
              refuseIfPreparedSince(volume, fresh),
            ],
            { concurrency: 1, discard: true },
          ),
      },
    );
  });

  return { owned, download, upload, backupChecks, restoreChecks, backup, scheduled, restore };
});
