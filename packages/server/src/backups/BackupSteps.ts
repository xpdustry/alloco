/**
 * Backup runs `copy`, then `store`. Neither changes the volume, so a failure ends the operation.
 *
 * Restore runs `check`, `stop`, a safety backup, `replace`, then `start`: see `RestoreSteps.ts`.
 */
import { Access, Bytes, Catalog, Ids, Retention } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import { zstdBound } from "@alloco/worker/Codecs.ts";
import { SCRATCH } from "@alloco/worker/Leftovers.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";

import * as Alerts from "#ops/Alerts.ts";
import { StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { holdsInstallerScratch } from "#recipes/RecipeRevisions.ts";
import * as DiskRoom from "#storage/DiskRoom.ts";
import { archiveOf } from "#storage/ManagedFilePlacement.ts";
import { Volumes } from "#storage/Volumes.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as GracefulStop from "#units/GracefulStop.ts";
import * as VolumeMounters from "#units/VolumeMounters.ts";

import { mountersOf } from "./BackupPlans.ts";
import { fetchPolicy } from "./BackupPolicies.ts";
import {
  backupChanged,
  backupKeyOf,
  type BackupKind,
  DEFAULT_BACKUPS_DIR,
  encodeDestination,
  makeArchives,
  selectBackups,
  takeCaptureSeq,
} from "./BackupRecords.ts";
import { prunable } from "./BackupRetention.ts";
import {
  archiveFailures,
  makeBackupScratch,
  type Prepared,
  refuseLost,
  scratchRootOf,
} from "./BackupScratch.ts";
import {
  type CopyInput,
  type CopySource,
  specs,
  STEPS,
  type StoreInput,
} from "./BackupStepStates.ts";
import { makeRestoreSteps } from "./RestoreSteps.ts";
import type { Destination, Written } from "./store/BackupDestination.ts";
import { BackupStore } from "./store/BackupStore.ts";

const EXPORT_KEPT_MS = Retention.EXPORT_KEPT_HOURS * 60 * 60 * 1000;

/** Copies that share the disk make each other's pauses longer. */
export const COPIES_AT_ONCE = 2;
/** The servers of a packed snapshot run meanwhile, and want the same CPUs. */
const PACKS_AT_ONCE = 2;

/** The largest archive written while a server is paused, where no snapshot can be made. */
const PAUSED_ARCHIVE_BYTES = 256 * Bytes.MiB;
const PAUSED_COPY = Duration.seconds(20);

const ARCHIVE = "archive.tar.zst";
const SNAPSHOT = "snapshot";

const failures = archiveFailures("the volume's backup", "backup");

const whatOf = (kind: BackupKind) => (kind === "safety" ? "the safety backup" : "this backup");

const isRestores = ({ kind, stopsReaders }: CopyInput) =>
  kind === "safety" && stopsReaders !== false;

const FailedVolumeRow = Schema.Struct({ name: Schema.String, projectId: Ids.ProjectId });

/**
 * The alert is about the volume, and outlives any server that mounts it. A restore says itself that
 * its safety copy failed, and an export is no backup of record.
 */
const backupFailed = Effect.fn("BackupSteps.backupFailed")(function* (
  ending: StepDefinitions.Ending,
  { volumeId, kind }: CopyInput,
) {
  if (kind === "safety" || kind === "export") return [];
  const sql = yield* ReadSql;
  const found = yield* sql`
    SELECT name, project_id AS "projectId" FROM volume
    WHERE id = ${volumeId} AND deleted_at IS NULL
  `.pipe(Rows.oneOption(FailedVolumeRow));
  if (Option.isNone(found)) return [];
  const { name, projectId } = found.value;
  return [
    yield* Alerts.raise({
      kind: "backup_failed",
      severity: "warning",
      scope: Access.projectScope(projectId),
      subject: `volume:${volumeId}`,
      summary: `The backup of ${name} failed.`,
      detail: { volume: name, kind, operation: ending.operationId },
      at: ending.at,
    }),
  ];
});

export interface Options {
  readonly volumesDir?: string;
  readonly backupsDir?: string;
}

const make = Effect.fn("BackupSteps.make")(function* (options: Options = {}) {
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const store = yield* BackupStore;
  const volumes = yield* Volumes;
  const writes = yield* VolumeWrites;
  const { room } = yield* DiskRoom.DiskRoom;
  const graceful = yield* GracefulStop.make;
  const mounters = yield* VolumeMounters.make;
  const copies = yield* Semaphore.make(COPIES_AT_ONCE);
  const packs = yield* Semaphore.make(PACKS_AT_ONCE);
  const backupsDir = options.backupsDir ?? DEFAULT_BACKUPS_DIR;
  const scratchRoot = scratchRootOf(options.volumesDir);
  const scratch = yield* makeBackupScratch(scratchRoot);
  const archives = yield* makeArchives(backupsDir);
  const { putBack, ...restoreSteps } = yield* makeRestoreSteps({
    archives,
    mounters,
    scratch,
    scratchRoot,
  });

  /** Asks each writer to save, and returns whether one did not confirm that it had. */
  const saveAll = Effect.fn("BackupSteps.saveAll")(function* (
    context: StepDefinitions.StepContext,
    units: ReadonlyArray<Ids.UnitId>,
    again: boolean,
  ) {
    const answers = yield* Effect.forEach(
      units,
      Effect.fnUntraced(function* (unit) {
        const runtime = yield* mounters.runtimeOf(unit);
        // One that a reboot stopped since it was first asked may not have saved.
        return runtime.state === "stopped" && !again
          ? Option.none<string>()
          : yield* graceful.saveForBackup(unit, runtime);
      }),
      { concurrency: "unbounded" },
    );
    const notes = Arr.getSomes(answers);
    yield* context.note(notes.length === 0 ? null : Arr.join(notes, "\n"));
    return notes.length > 0;
  });

  /** How to copy the volume as it is now, and how large that may get. */
  const measure = Effect.fn("BackupSteps.measure")(function* (
    { volume, directory }: Prepared,
    { kind }: CopyInput,
    out: string,
    pauses: boolean,
  ) {
    const unmeasured = (error: { readonly message: string }) =>
      StepFailed.make({ reason: `Could not measure the volume's size: ${error.message}` });
    const tarBytes = yield* volumes
      .measureArchive(volume.id)
      .pipe(
        Effect.mapError((error) =>
          error._tag === "VolumeUnmeasurable"
            ? StepRefused.make({ reason: error.message })
            : unmeasured(error),
        ),
      );
    // Beside a safety copy that pauses nobody, a snapshot would spare no one, and nothing grows.
    if (kind === "safety" && !pauses) return { tarBytes, heldBytes: null };
    const free = yield* room;
    const clones = yield* host.canClone(directory, out);
    // Small files fill whole blocks of a snapshot.
    const usage = yield* Effect.mapError(volumes.measureUsage(volume.id), unmeasured);
    const heldBytes = Math.max(tarBytes, usage.bytesUsed);
    const spareBeside = free - zstdBound(tarBytes) - heldBytes;
    const snapshots = clones && spareBeside >= 0;
    if (pauses && !snapshots && tarBytes > PAUSED_ARCHIVE_BYTES && free >= zstdBound(tarBytes)) {
      return yield* StepRefused.make({
        reason: `Could not make ${whatOf(kind)}`,
        rest: [
          clones
            ? `The node needs ${Bytes.format(zstdBound(tarBytes) + heldBytes)} free. Free up space, or stop the server and try again.`
            : `The server would freeze while ${Bytes.format(tarBytes)} is copied. Stop the server and try again.`,
        ],
      });
    }
    // Servers may write until they are paused: leave half of the spare room to another backup.
    const spare = snapshots ? spareBeside / 2 : free - zstdBound(tarBytes);
    const growth = Math.min(
      Math.max(64 * Bytes.MiB, Math.ceil(tarBytes / 16)),
      Math.max(0, Math.floor(spare / 2)),
    );
    return {
      tarBytes: tarBytes + growth,
      heldBytes: snapshots ? heldBytes + growth : null,
    };
  });

  /**
   * Copies the volume with its servers quiet. A restore has stopped all of them, readers too, and
   * any other copy pauses the writers that run. A copy cut short is made again from nothing: nobody
   * saw whether its servers stayed paused until it ended.
   */
  const copyQuiet = Effect.fn("BackupSteps.copyQuiet")(
    function* (context: StepDefinitions.StepContext, input: CopyInput, again: boolean) {
      const paused = yield* VolumeMounters.recordedOn(readDb, context);
      yield* mounters.resumeAll(context.operationId, paused);
      if (paused.length > 0) yield* context.recordWriterStates([]);
      yield* context.discardWorker;

      const restoring = isRestores(input);
      const found = yield* scratch.prepared(input.volumeId);
      const { volume, target, engineVolume } = found;
      const allowed = mountersOf(volume, restoring ? "all" : "writers");
      const running = restoring
        ? []
        : yield* mounters.survey(context, [target], { allowed, how: "backup" });
      const unsaved = restoring ? false : yield* saveAll(context, allowed, again);
      // The operation's lock refuses new direct writes: this waits for the ones before it.
      yield* writes.exclusive(volume.id, Effect.void);

      const out = yield* scratch.makeFolder(input.backupId, false);
      const pauses = running.length > 0;
      const { tarBytes, heldBytes } = yield* measure(found, input, out, pauses);
      const [{ exclude, managedFiles }, installs] = yield* readDb.read(
        Effect.all(
          [
            // An export leaves managed files out, as a restore would write them again.
            archiveOf(volume.id, input.kind === "export" ? "restore" : "backup"),
            holdsInstallerScratch(volume.id),
          ],
          { concurrency: 1 },
        ),
      );
      const maxBytes = zstdBound(tarBytes);
      yield* scratch.hold(whatOf(input.kind), maxBytes);
      const request: StepDefinitions.StepWorkerRequest = {
        kind: "backup-copy",
        image: input.workerImage,
        // It runs as root with only `DAC_READ_SEARCH`: it reads whatever modes the files have.
        ...AllocoWorker.job("backup", {
          volume: "/v",
          archive: `/out/${ARCHIVE}`,
          exclude,
          leaveOut: installs ? [SCRATCH] : [],
          maxBytes,
          maxReadBytes: pauses ? PAUSED_ARCHIVE_BYTES : null,
          snapshot: heldBytes === null ? null : `/out/${SNAPSHOT}`,
        }),
        mounts: [
          { type: "volume", name: engineVolume, target: "/v", readOnly: true },
          { type: "folder", source: out, target: "/out" },
        ],
        volume: volume.id,
      };
      const run = context.runWorker(request);
      const runPaused = Effect.gen(function* () {
        const worker = yield* context.createWorker(request);
        const ended = yield* mounters
          .runPaused(context, [target], { allowed, writers: running, worker, atMost: PAUSED_COPY })
          .pipe(copies.withPermits(1));
        if (Option.isNone(ended)) {
          return yield* StepRefused.make({
            reason: "The copy took too long",
            rest: [
              "The server runs again, without a backup. Stop it and back it up then, or delete files it does not need.",
            ],
          });
        }
        yield* context.recordWriterStates([]);
        return yield* run;
      });
      const runQuiet = Effect.tap(run, () => mounters.requireQuiet(context, [target], allowed));
      const { logs } = yield* restoring
        ? mounters.whileQuiet(
            context,
            [target],
            { allowed, record: false, how: "restore", reason: Catalog.STOPPED_FOR_RESTORE },
            run,
          )
        : pauses
          ? runPaused
          : input.kind === "safety"
            ? runQuiet
            : copies.withPermits(1)(runQuiet);
      const said = AllocoWorker.resultOf(logs);
      const snapshotted = said?.status === "ok" && said.snapshotted === true;
      return {
        ...Struct.pick(volume, ["id", "name", "projectId", "organisationId"]),
        managedFiles,
        unsaved,
        ...(snapshotted && heldBytes !== null
          ? { snapshot: { tarBytes, heldBytes, workerImage: input.workerImage } }
          : {}),
      };
    },
    Effect.scoped,
    Effect.catchTags({ ...failures, VolumeLost: refuseLost }),
  );

  /**
   * A standalone backup lets go of its locks as it takes its place in the order, so a slow upload
   * never blocks a server's power actions, nor lands as newer than a copy taken since.
   */
  const copy = StepDefinitions.define(specs.copy, {
    run: Effect.fn("BackupSteps.copy")(function* (context, input, checkpoint) {
      const saved = yield* checkpoint.read;
      if (Option.exists(saved, ({ source }) => source !== undefined)) return;
      if (Option.isNone(saved)) yield* checkpoint.write({ phase: "saving" });
      const copied = yield* copyQuiet(context, input, Option.isSome(saved));
      yield* checkpoint.commit(
        Effect.gen(function* () {
          const seq = yield* takeCaptureSeq;
          const source = { ...copied, seq, capturedAt: yield* Clock.currentTimeMillis };
          return {
            result: undefined,
            checkpoint: { phase: "copied", source },
            releasesLocks: input.kind !== "safety",
          };
        }),
      );
    }),
    failed: backupFailed,
    cleanupContext: (context) => mounters.resumeAll(context.operationId, context.writers),
    cleanup: (context, input) =>
      Effect.andThen(putBack(context, input), scratch.discardAbandoned(context, input)),
  });

  const begin = Effect.fn("BackupSteps.begin")(function* (
    context: StepDefinitions.StepContext,
    input: StoreInput,
    source: CopySource,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const id = input.backupId;
    // A retry keeps the key it recorded.
    const key = yield* backupKeyOf(source.id, id);
    const destination = yield* encodeDestination(input.destination);
    const expiresAt = input.kind === "export" ? source.capturedAt + EXPORT_KEPT_MS : null;
    const named = { id, projectId: source.projectId, volumeId: source.id };
    return yield* context.commitStepData(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        const row = yield* sql`
          INSERT INTO backup
            (id, project_id, backup_policy_id, volume_id, volume_name, destination_json, kind,
              format, object_key, state, managed_files, unsaved, seq, created_at, expires_at)
          VALUES (${id}, ${source.projectId}, ${input.policyId}, ${source.id}, ${source.name},
            ${destination}, ${input.kind}, 'tar.zst', ${key}, 'running',
            ${source.managedFiles ? 1 : 0}, ${source.unsaved === true ? 1 : 0}, ${source.seq},
            ${source.capturedAt}, ${expiresAt})
          ON CONFLICT (id) DO UPDATE SET state = 'running', finished_at = NULL
          RETURNING object_key AS key
        `.pipe(Rows.one(KeyRow));
        return {
          result: row.key,
          events: [yield* backupChanged(named, "running", null, now)],
        };
      }),
    );
  });

  /** Records how the backup ended. A stored one resolves the volume's `backup_failed` alert. */
  const finish = Effect.fn("BackupSteps.finish")(function* (
    checkpoint: StepDefinitions.Checkpoint<{ readonly phase: "packed" | "done" }>,
    { backupId: id, kind }: StoreInput,
    source: CopySource,
    written: Written | null,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const exported = kind === "export";
    const expiresAt = exported ? now + EXPORT_KEPT_MS : null;
    const state = written === null ? "failed" : "done";
    const bytes = written?.bytes ?? null;
    yield* checkpoint.commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        yield* sql`
          UPDATE backup SET state = ${state}, size_bytes = ${bytes},
            sha256 = ${written?.sha256 ?? null}, finished_at = ${now}, expires_at = ${expiresAt}
          WHERE id = ${id}
        `;
        if (exported) {
          // A volume keeps only the latest export, which may have been stored before this one.
          yield* sql`
            UPDATE backup SET expires_at = ${now}
            WHERE volume_id = ${source.id} AND kind = 'export' AND expires_at > ${now}
              AND seq < (
                SELECT max(seq) FROM backup
                WHERE volume_id = ${source.id} AND kind = 'export' AND state = 'done'
              )
          `;
        }
        const named = { id, projectId: source.projectId, volumeId: source.id };
        const alerts =
          written === null || exported
            ? []
            : yield* Alerts.resolve("backup_failed", `volume:${source.id}`, now);
        return {
          result: undefined,
          checkpoint: written === null ? undefined : { phase: "done" as const },
          events: [yield* backupChanged(named, state, bytes, now), ...alerts],
        };
      }),
    );
  });

  /** Archives the snapshot next to it. Its volume is not mounted, and may be gone by now. */
  const pack = Effect.fn("BackupSteps.pack")(function* (
    context: StepDefinitions.StepContext,
    { backupId, kind }: StoreInput,
    snapshot: NonNullable<CopySource["snapshot"]>,
  ) {
    const directory = `${scratchRoot}/${backupId}`;
    const maxBytes = zstdBound(snapshot.tarBytes);
    yield* scratch.hold(whatOf(kind), maxBytes + snapshot.heldBytes);
    yield* context
      .runWorker({
        kind: "backup-pack",
        image: snapshot.workerImage,
        ...AllocoWorker.job("pack", {
          snapshot: `/out/${SNAPSHOT}`,
          archive: `/out/${ARCHIVE}`,
          maxBytes,
        }),
        mounts: [{ type: "folder", source: directory, target: "/out" }],
      })
      .pipe(Effect.catchTags(failures), packs.withPermits(1));
  }, Effect.scoped);

  const upload = Effect.fn("BackupSteps.upload")(function* (
    { backupId, destination: stored, kind }: StoreInput,
    source: CopySource,
    key: string,
  ) {
    const from: Destination = { kind: "local", root: scratchRoot };
    const archive = `${backupId}/${ARCHIVE}`;
    const destination = yield* archives.resolve(stored, source.organisationId);
    const packed = yield* store.head(from, archive);
    if (Option.isNone(packed)) {
      return yield* StepFailed.make({ reason: `Backup ${backupId} is missing from storage.` });
    }
    if (stored.kind === "local") {
      yield* scratch.hold(whatOf(kind), packed.value.bytes, backupsDir);
    }
    const written = yield* store.put(destination, key, store.get(from, archive));
    yield* store.verify(destination, key, written);
    return written;
  }, Effect.scoped);

  /** Deletes the volume's scheduled backups its policy no longer keeps. */
  const prune = Effect.fn("BackupSteps.prune")(function* (
    context: StepDefinitions.StepContext,
    volumeId: Ids.VolumeId,
    policyId: Ids.BackupPolicyId,
  ) {
    const [{ tiers }, stored] = yield* readDb.read(
      Effect.all(
        [
          fetchPolicy(policyId),
          selectBackups(
            (sql) => sql`
              b.volume_id = ${volumeId} AND b.backup_policy_id = ${policyId}
              AND b.kind = 'scheduled' AND b.state = 'done'
            `,
          ),
        ],
        { concurrency: 1 },
      ),
    );
    // A pinned one is kept beside what the policy keeps.
    const free = Arr.filter(stored, (row) => row.pinned === 0);
    yield* Effect.forEach(
      prunable(free, tiers),
      (row) => archives.remove(context.commitStepData, row),
      { concurrency: 1, discard: true },
    );
  });

  const storeStep = StepDefinitions.define(specs.store, {
    run: Effect.fn("BackupSteps.store")(function* (context, input, checkpoint) {
      const copied = yield* VolumeMounters.earlierState(readDb, specs.copy, {
        operationId: context.operationId,
        beforeIdx: context.stepIdx,
        matches: ({ backupId }) => backupId === input.backupId,
      });
      const source = Option.getOrUndefined(copied)?.source;
      if (source === undefined) {
        return yield* StepFailed.make({ reason: `backup ${input.backupId} was never copied` });
      }
      const before = yield* checkpoint.read;
      const phase = Option.getOrUndefined(before)?.phase;
      if (phase !== "done") {
        const key = yield* begin(context, input, source);
        const { snapshot } = source;
        const storing = Effect.gen(function* () {
          if (snapshot !== undefined && phase !== "packed") {
            yield* pack(context, input, snapshot);
            yield* checkpoint.write({ phase: "packed" });
            yield* host.removeTree(`${scratchRoot}/${input.backupId}/${SNAPSHOT}`);
          }
          return yield* upload(input, source, key);
        });
        const written = yield* storing.pipe(
          // Interrupted, the step runs again after a restart. Anything else ends it, a defect too.
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.void : finish(checkpoint, input, source, null),
          ),
        );
        yield* finish(checkpoint, input, source, written);
      }
      yield* host.removeTree(`${scratchRoot}/${input.backupId}`);
      if (input.kind === "scheduled" && input.policyId !== null) {
        yield* prune(context, source.id, input.policyId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("pruning after a scheduled backup failed", error),
          ),
        );
      }
    }),
    cleanup: (context, input) =>
      Effect.andThen(putBack(context, input), scratch.discardAbandoned(context, input)),
  });

  const steps: StepDefinitions.HandlerMap<(typeof specs)[keyof typeof specs]> = {
    [STEPS.copy]: copy,
    [STEPS.store]: storeStep,
    ...restoreSteps,
  };
  return { steps };
});

const KeyRow = Schema.Struct({ key: Schema.String });

export class BackupSteps extends Context.Service<BackupSteps>()("alloco/backups/BackupSteps", {
  make,
}) {}

export const layer = (options?: Options) => Layer.effect(BackupSteps, make(options));
