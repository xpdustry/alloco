import { Backups as Wire, Bytes, Ids, Retention } from "@alloco/contract";
import * as Codecs from "@alloco/worker/Codecs.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Authorizer } from "#access/Authorizer.ts";
import { type Principal, actorKey } from "#access/PrincipalLoader.ts";
import * as DiskRoom from "#storage/DiskRoom.ts";
import { fetchVolume } from "#storage/VolumeRows.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as Archive from "./Archive.ts";
import { UploadTooLarge } from "./BackupErrors.ts";
import { restorableInto, archiveRoomOf } from "./BackupPlans.ts";
import { forgetBackup, takeCaptureSeq, backupChanged } from "./BackupRecords.ts";
import type { BackupRequests } from "./BackupRequests.ts";
import { rowOf, recordOf } from "./BackupRows.ts";
import { StoredDestination, NODE_LOCAL } from "./BackupTargets.ts";
import type { Destination } from "./store/BackupDestination.ts";
import { BackupStore } from "./store/BackupStore.ts";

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

interface BackupUploadsDependencies {
  readonly backupsDir: string;
  readonly admitted: BackupRequests["admitted"];
}

export const makeBackupUploads = Effect.fnUntraced(function* ({
  backupsDir,
  admitted,
}: BackupUploadsDependencies) {
  const readDb = yield* ReadDb;
  const store = yield* BackupStore;
  const commits = yield* CommitCoordinator;
  const authorizer = yield* Authorizer;
  const room = yield* DiskRoom.DiskRoom;

  const local: Destination = { kind: "local", root: backupsDir };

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

  return upload;
});
