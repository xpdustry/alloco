import { Ids, Retention } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import { zstdBound } from "@alloco/worker/Codecs.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Alerts from "#ops/AlertService.ts";
import { StepFailed } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import * as DiskRoom from "#storage/DiskRoom.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as VolumeMounters from "#units/VolumeMounters.ts";

import * as Archive from "./Archive.ts";
import { fetchPolicy } from "./BackupPolicies.ts";
import { backupChanged } from "./BackupRecords.ts";
import {
  packedBytes,
  noRoom,
  type WorkerOutcome,
  archiveFailure,
  SNAPSHOT,
  ARCHIVE,
  type BackupScratch,
} from "./BackupScratch.ts";
import { StoreInput, StoreState, specs } from "./BackupStepStates.ts";
import type { resolver } from "./BackupTargets.ts";
import type { RestoreMounters } from "./RestoreMounters.ts";
import type { Destination } from "./store/BackupDestination.ts";
import * as Prune from "./store/BackupRetentionPruner.ts";
import { BackupStore } from "./store/BackupStore.ts";
import { encodeDestination, backupsOfPolicy, readBackup, type deleter } from "./StoredBackups.ts";
import { Backup, into, type CopySource } from "./VolumeMachines.ts";

const EXPORT_KEPT_MS = Retention.EXPORT_KEPT_HOURS * 60 * 60 * 1000;

/**
 * Snapshots packed at once on the node. Their servers run meanwhile and want the same CPUs, and a
 * schedule may make many volumes due together.
 */
export const PACKS_AT_ONCE = 2;

/**
 * Where a new backup goes; its row keeps the key. The random part keeps it apart from a key that
 * another node sharing the bucket, or this one before a rollback, made for the same IDs.
 */
const objectKeyOf = (volume: Ids.VolumeId, backup: Ids.BackupId) =>
  Effect.map(Ids.nonce, (nonce) => `${volume}/${backup}.${nonce}.tar.zst`);

interface StoreStepDependencies {
  readonly scratchRoot: string;
  readonly deleteBackup: Effect.Success<typeof deleter>["remove"];
  readonly backupsDir: string;
  readonly resolve: Effect.Success<typeof resolver>;
  readonly discardAbandonedScratch: BackupScratch["discardAbandonedScratch"];
  readonly putBack: RestoreMounters["putBack"];
}

export const makeStoreStep = Effect.fnUntraced(function* ({
  scratchRoot,
  deleteBackup,
  backupsDir,
  resolve,
  discardAbandonedScratch,
  putBack,
}: StoreStepDependencies) {
  const readDb = yield* ReadDb;
  const room = yield* DiskRoom.DiskRoom;
  const host = yield* Host;
  const store = yield* BackupStore;

  const packs = yield* Semaphore.make(PACKS_AT_ONCE);

  const scratch: Destination = { kind: "local", root: scratchRoot };

  const insertRunning = Effect.fn("BackupSteps.insertRunning")(function* (
    context: StepDefinitions.StepContext,
    input: typeof StoreInput.Type,
    volume: CopySource,
    key: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const destination = yield* Effect.orDie(encodeDestination(input.destination));
    const expiresAt = input.kind === "export" ? volume.capturedAt + EXPORT_KEPT_MS : null;
    yield* context.commitStepData(
      WriteSql.use((sql) =>
        Effect.andThen(
          sql`
          INSERT INTO backup
            (id, project_id, backup_policy_id, volume_id, volume_name, destination_json,
              kind, format, object_key, state, managed_files, unsaved, seq, created_at,
              expires_at)
          VALUES (${input.backupId}, ${volume.projectId}, ${input.policyId}, ${volume.id},
            ${volume.name}, ${destination}, ${input.kind}, 'tar.zst',
            ${key}, 'running', ${volume.managedFiles ? 1 : 0}, ${volume.unsaved === true ? 1 : 0},
            ${volume.seq}, ${volume.capturedAt}, ${expiresAt})
          ON CONFLICT (id) DO UPDATE SET state = 'running', finished_at = NULL
        `,
          Effect.map(
            backupChanged(volume.projectId, input.backupId, "running", null, now),
            (changed) => ({ result: undefined, events: [changed] }),
          ),
        ),
      ),
    );
  });

  /**
   * Records how the backup ended. A stored one ends the volume's `backup_failed` alert, unless it
   * is an export, which is no backup of record. An export is kept `EXPORT_KEPT_HOURS` from here,
   * and a stored one expires the volume's earlier exports at once: a volume keeps its latest.
   */
  const finish = (
    checkpoint: StepDefinitions.Checkpoint<typeof StoreState.Type>,
    volume: CopySource,
    input: typeof StoreInput.Type,
    written: { readonly bytes: number; readonly sha256: string } | null,
  ) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      checkpoint.commit(
        Effect.gen(function* () {
          const sql = yield* WriteSql;
          const backup = input.backupId;
          const subject = `volume:${volume.id}`;
          const exported = input.kind === "export";
          const expiresAt = exported ? now + EXPORT_KEPT_MS : null;
          const state = Archive.finished(written !== null);
          const size =
            written === null
              ? sql``
              : sql`size_bytes = ${written.bytes}, sha256 = ${written.sha256},`;
          yield* sql`
            UPDATE backup SET state = ${state}, ${size} finished_at = ${now}, expires_at = ${expiresAt}
            WHERE id = ${backup}
          `;
          if (exported && written !== null) {
            // Exports copied later than this one keep it from being the latest.
            yield* sql`
              UPDATE backup SET expires_at = ${now}
              WHERE volume_id = ${volume.id} AND kind = 'export' AND expires_at > ${now}
                AND (seq < ${volume.seq}
                  OR (id = ${backup} AND EXISTS (
                    SELECT 1 FROM backup later
                    WHERE later.volume_id = ${volume.id} AND later.kind = 'export'
                      AND later.state = 'done' AND later.seq > ${volume.seq})))
            `;
          }
          const alerts =
            written === null || input.kind === "export"
              ? []
              : yield* Alerts.resolve("backup_failed", subject, now);
          return {
            result: undefined,
            checkpoint: written === null ? undefined : { phase: "done" as const },
            events: [
              yield* backupChanged(volume.projectId, backup, state, written?.bytes ?? null, now),
              ...alerts,
            ],
          };
        }),
      ),
    );

  /**
   * Deletes this volume's scheduled backups that the policy no longer keeps. Backups a restore
   * reads are kept; a failed deletion stays claimed for the next sweep.
   */
  const prune = Effect.fn("BackupSteps.prune")(function* (
    context: StepDefinitions.StepContext,
    volume: CopySource,
    policyId: Ids.BackupPolicyId,
  ) {
    const found = yield* readDb.read(
      Effect.all(
        [fetchPolicy(policyId).pipe(Effect.option), backupsOfPolicy(volume.id, policyId)],
        { concurrency: 1 },
      ),
    );
    const [policy, backups] = found;
    if (Option.isNone(policy)) return;
    const candidates = Arr.map(backups, (row): Prune.Candidate => ({
      id: row.id,
      kind: row.kind,
      state: row.state,
      unsaved: row.unsaved === 1,
      seq: row.seq,
      createdAt: row.created_at,
    }));
    const doomed = new Set(Prune.prunable(candidates, policy.value.tiers));
    for (const row of Arr.filter(backups, (candidate) => doomed.has(candidate.id))) {
      yield* deleteBackup(context.commitStepData, row, volume.organisationId, backupsDir);
    }
  });

  /**
   * Archives the snapshot `copy` took, next to it in scratch, then removes it. Nothing mounts the
   * volume: the worker reads the snapshot alone, so the volume may be gone by now.
   */
  const pack = Effect.fn("BackupSteps.pack")(function* (
    context: StepDefinitions.StepContext,
    input: typeof StoreInput.Type,
    snapshot: NonNullable<CopySource["snapshot"]>,
    checkpoint: StepDefinitions.Checkpoint<typeof StoreState.Type>,
  ) {
    const what =
      input.kind === "safety"
        ? "the safety backup before this restore"
        : input.kind === "export"
          ? "this export"
          : "this backup";
    const directory = `${scratchRoot}/${input.backupId}`;
    yield* room
      .admit(what, [
        { path: scratchRoot, bytes: packedBytes(snapshot.tarBytes, snapshot.heldBytes) },
      ])
      .pipe(Effect.catchTags({ NoDiskRoom: noRoom }));
    const failed = (failure: WorkerOutcome) =>
      Effect.fail(archiveFailure(failure, "the volume's backup", "backup"));
    const packing = context
      .runWorker({
        kind: "backup-pack",
        image: snapshot.workerImage,
        entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
        command: AllocoWorker.commandOf("pack", {
          snapshot: `/out/${SNAPSHOT}`,
          archive: `/out/${ARCHIVE}`,
          maxBytes: zstdBound(snapshot.tarBytes),
        }),
        mounts: [{ type: "folder", source: directory, target: "/out" }],
        limits: AllocoWorker.COPY_LIMITS,
      })
      .pipe(Effect.catchTags({ WorkerFailed: failed, WorkerDiskCapReached: failed }));
    yield* packs.withPermits(1)(packing);
    yield* checkpoint.write({ phase: "packed" });
    yield* host.removeTree(`${directory}/${SNAPSHOT}`);
  }, Effect.scoped);

  const upload = Effect.fn("BackupSteps.upload")(function* (
    input: typeof StoreInput.Type,
    volume: CopySource,
    key: string,
    archiveKey: string,
    archive: Stream.Stream<Uint8Array, Stream.Error<ReturnType<typeof store.get>>>,
  ) {
    const destination = yield* resolve(input.destination, volume.organisationId, backupsDir);
    if (input.destination.kind === "local") {
      // Read the size from the scratch store: what the copy left there, or nothing to store.
      const packed = yield* store.head(scratch, archiveKey);
      if (Option.isNone(packed)) {
        return yield* StepFailed.make({
          reason: `Backup ${input.backupId} is missing from storage.`,
        });
      }
      yield* room
        .admit(input.kind === "safety" ? "the safety backup before this restore" : "this backup", [
          { path: backupsDir, bytes: packed.value.bytes },
        ])
        .pipe(Effect.catchTags({ NoDiskRoom: noRoom }));
    }
    const written = yield* store.put(destination, key, archive);
    yield* store.verify(destination, key, written);
    return written;
  }, Effect.scoped);

  const packAndUpload = Effect.fn("BackupSteps.packAndUpload")(function* (
    context: StepDefinitions.StepContext,
    input: typeof StoreInput.Type,
    volume: CopySource,
    key: string,
    state: "checking" | "packing" | "packed",
    checkpoint: StepDefinitions.Checkpoint<typeof StoreState.Type>,
  ) {
    const archiveKey = `${input.backupId}/${ARCHIVE}`;
    const whole = upload(input, volume, key, archiveKey, store.get(scratch, archiveKey));
    if (state === "packed") return yield* whole;
    const { snapshot } = volume;
    if (snapshot === undefined) return yield* Effect.die("Expected a snapshot to pack");
    // A replacement worker truncates an earlier archive, even on the same attempt after reboot.
    const inspect = Effect.gen(function* () {
      const archive = yield* store.head(scratch, archiveKey);
      const mode = yield* into(
        Backup,
        { _tag: "checking" },
        { _tag: Option.isSome(archive) ? "Present" : "Missing" },
        "packing",
        "streaming",
      );
      return mode._tag;
    });
    const mode = state === "checking" ? yield* inspect : state;
    const packing = pack(context, input, snapshot, checkpoint);
    if (mode === "packing") return yield* Effect.andThen(packing, whole);
    const packed = yield* Deferred.make<void>();
    const archive = store.follow(scratch, archiveKey, Deferred.await(packed));
    const [, written] = yield* Effect.all(
      [
        Effect.tap(packing, () => Deferred.succeed(packed, undefined)),
        upload(input, volume, key, archiveKey, archive),
      ],
      { concurrency: 2 },
    );
    return written;
  });

  const copiedSource = Effect.fn("BackupSteps.copiedSource")(function* (
    context: StepDefinitions.StepContext,
    input: typeof StoreInput.Type,
  ) {
    const state = yield* VolumeMounters.earlierState(readDb, specs.copy, {
      operationId: context.operationId,
      beforeIdx: context.stepIdx,
      matches: (stepInput) => stepInput.backupId === input.backupId,
    });
    if (Option.isNone(state) || state.value._tag !== "copied") {
      return yield* StepFailed.make({ reason: `backup ${input.backupId} was never copied` });
    }
    return state.value;
  });

  const runStore = Effect.fn("BackupSteps.store")(function* (
    context: StepDefinitions.StepContext,
    input: typeof StoreInput.Type,
    checkpoint: StepDefinitions.Checkpoint<typeof StoreState.Type>,
  ) {
    const copied = yield* copiedSource(context, input);
    const volume = copied.source;
    const saved = yield* checkpoint.read;
    const state = yield* into(
      Backup,
      copied,
      {
        _tag: "Inspect",
        phase: Option.isSome(saved) ? saved.value.phase : null,
        local: input.destination.kind === "local",
        retry: context.attempt > 1,
      },
      "done",
      "packed",
      "checking",
      "packing",
    );
    if (state._tag === "done" && input.kind === "safety") {
      const row = yield* readDb.read(readBackup(input.backupId));
      if (Option.isNone(row) || row.value.state !== "done" || row.value.sha256 === null) {
        return yield* StepFailed.make({
          reason: "The safety backup is missing. Check backup storage and try again.",
        });
      }
    }
    if (state._tag !== "done") {
      // A retry keeps the key its first attempt recorded.
      const existing = yield* readDb.read(readBackup(input.backupId));
      const key = Option.isSome(existing)
        ? existing.value.object_key
        : yield* objectKeyOf(volume.id, input.backupId);
      yield* insertRunning(context, input, volume, key);
      const written = yield* packAndUpload(
        context,
        input,
        volume,
        key,
        state._tag,
        checkpoint,
      ).pipe(
        // Interrupted, the step runs again after a restart. Anything else ends it, a defect too.
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.void : finish(checkpoint, volume, input, null),
        ),
      );
      yield* finish(checkpoint, volume, input, written);
    }
    // Also runs on a resume past `finish`: remove the scratch copy once the record is done.
    yield* host.removeTree(`${scratchRoot}/${input.backupId}`);
    if (input.kind === "scheduled" && input.policyId !== null) {
      // The step's outcome is its own backup; a failed prune is retried on a later pass.
      yield* prune(context, volume, input.policyId).pipe(
        Effect.catch((error) =>
          Effect.logWarning("pruning after a scheduled backup failed", error).pipe(
            Effect.annotateLogs({ operation: context.operationId, volume: volume.id }),
          ),
        ),
      );
    }
  });

  const storeStep = StepDefinitions.define(specs.store, {
    run: (context, input, checkpoint) => runStore(context, input, checkpoint),
    cleanup: (context, input) =>
      Effect.andThen(putBack(context, input), discardAbandonedScratch(context, input)),
  });

  return { storeStep };
});
