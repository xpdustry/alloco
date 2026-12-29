/**
 * Restore runs `check`, `stop`, a safety backup, `replace`, then `start`. One that ends before
 * `replace` writes has changed nothing, and its cleanup puts the servers back. One that ends later
 * leaves them stopped, and pins its safety backup until a person decides.
 */
import { Catalog, FileMode, Ids } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import { diskGid, diskUid } from "@alloco/runtime/host/Ownership.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { saidBy, StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { archiveOf } from "#storage/ManagedFilePlacement.ts";
import { ownershipIn } from "#storage/VolumeOwnership.ts";
import {
  clearWrite,
  DEFAULT_BLOCK_BYTES,
  emptyRoomOf,
  fetchVolume,
  recordWrite,
} from "#storage/VolumeRows.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";
import * as VolumeMounters from "#units/VolumeMounters.ts";

import { mountersOf } from "./BackupPlans.ts";
import { type Archives, backupChanged, fetchBackup } from "./BackupRecords.ts";
import {
  archiveFailure,
  archiveFailures,
  type BackupScratch,
  type Prepared,
  refuseLost,
} from "./BackupScratch.ts";
import {
  type Mounter,
  type ReplaceState,
  type RestoreInput,
  specs,
  STEPS,
} from "./BackupStepStates.ts";
import { digested } from "./store/BackupDestination.ts";
import { BackupStore } from "./store/BackupStore.ts";

const READ_ONLY = FileMode.of({ owner: { r: true } });

/** The restore worker tells what kind of archive it is. */
const ARCHIVE = "restore.archive";

/** Ends the operation as `failed`, whose cleanup puts the servers back. */
const unchanged = (error: { readonly message: string }) => {
  const { reason, rest } = saidBy(error);
  return StepRefused.make({ reason, rest: [...rest, "Nothing was changed."] });
};

interface Ending {
  readonly phase: ReplaceState["phase"] | null;
  readonly keepStopped: boolean;
  readonly abandoned: boolean;
}

/** What becomes of a server that a restore stopped and that wants to run, as it was `before`. */
const placementOf = (before: Mounter["state"], { phase, keepStopped, abandoned }: Ending) => {
  if (phase === "writing" || (phase === "replaced" && keepStopped)) return "keepStopped";
  if (before === "stopped" || (phase === "replaced" && abandoned)) return "leave";
  if (abandoned) return "resume";
  return "start";
};

const WantedRow = Schema.Struct({ id: Ids.UnitId });
const SizeRow = Schema.Struct({ bytes: Schema.NullOr(Schema.Int) });

const wantedOn = (volume: Ids.VolumeId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id FROM unit
      WHERE deleted_at IS NULL AND wanted_state = 'running'
        AND id IN (SELECT unit_id FROM mount WHERE volume_id = ${volume})
      ORDER BY name
    `.pipe(Rows.all(WantedRow)),
  );

interface Dependencies {
  readonly archives: Archives;
  readonly mounters: Effect.Success<typeof VolumeMounters.make>;
  readonly scratch: BackupScratch;
  readonly scratchRoot: string;
}

export const makeRestoreSteps = Effect.fnUntraced(function* ({
  archives,
  mounters,
  scratch,
  scratchRoot,
}: Dependencies) {
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const reconciler = yield* UnitReconciler;
  const store = yield* BackupStore;
  const writes = yield* VolumeWrites;

  /** Every server that mounts the volume stops, readers too. */
  const quietOf = ({ volume }: Prepared): VolumeMounters.QuietOptions => ({
    allowed: mountersOf(volume, "all"),
    how: "restore",
    reason: Catalog.STOPPED_FOR_RESTORE,
    record: false,
  });

  const stop = StepDefinitions.define(specs.stop, {
    run: Effect.fn("BackupSteps.stop")(function* (context, { volumeId }, checkpoint) {
      const found = yield* scratch.prepared(volumeId);
      const quiet = quietOf(found);
      // Refused before anything stops.
      const live = yield* mounters
        .survey(context, [found.target], quiet)
        .pipe(Effect.catchTags({ VolumeLost: refuseLost }));
      const before = yield* checkpoint.read;
      if (Option.isNone(before)) {
        const observed = new Map(Arr.map(live, ({ writer, resumeTo }) => [writer, resumeTo]));
        const wanted = yield* readDb.read(wantedOn(volumeId));
        yield* checkpoint.write({
          mounters: Arr.map(wanted, ({ id }) => ({
            unit: id,
            state: observed.get(id) ?? "stopped",
          })),
        });
      }
      yield* mounters.quiesceAll(context.holdUnit, live, quiet);
    }),
    cleanup: (context, input) => putBack(context, input),
  });

  type Placement = Pick<StepDefinitions.CleanupContext, "operationId" | "holdUnit">;

  const place = Effect.fn("BackupSteps.place")(function* (
    { operationId, holdUnit }: Placement,
    { unit, state }: Mounter,
    ending: Ending,
  ) {
    const placement = placementOf(state, ending);
    if (placement === "leave") return;
    if (placement === "resume") return yield* reconciler.startAllFor([unit], { operationId });
    if (placement === "keepStopped") {
      const held = yield* holdUnit(unit);
      const reason = "Kept stopped after a restore.";
      return yield* reconciler.stopFor(held, { reason, wanted: "stopped" });
    }
    yield* reconciler.startFor(unit, { operationId });
  });

  const placeAll = Effect.fn("BackupSteps.placeAll")(function* (
    context: Placement,
    volumeId: Ids.VolumeId,
    abandoned: boolean,
  ) {
    const where = {
      operationId: context.operationId,
      beforeIdx: Number.POSITIVE_INFINITY,
      matches: (input: { readonly volumeId: Ids.VolumeId }) => input.volumeId === volumeId,
    };
    const stopped = yield* VolumeMounters.earlierState(readDb, specs.stop, where);
    if (Option.isNone(stopped)) return;
    const starting = yield* VolumeMounters.earlierStep(readDb, specs.start, where);
    const phase = yield* VolumeMounters.earlierState(readDb, specs.replace, where).pipe(
      Effect.map((state) => Option.getOrUndefined(state)?.phase ?? null),
      // A record that cannot be read: the volume may hold anything.
      Effect.catchTags({ StepFailed: () => Effect.succeed("writing" as const) }),
    );
    const keepStopped = Option.exists(starting, ({ input }) => input.keepStopped);
    yield* Effect.forEach(
      stopped.value.mounters,
      (mounter) => place(context, mounter, { phase, keepStopped, abandoned }),
      { concurrency: 1, discard: true },
    );
  });

  /** Placing a server twice is harmless, so every step's cleanup does it. */
  const putBack = (
    context: StepDefinitions.CleanupContext,
    { volumeId }: { readonly volumeId: Ids.VolumeId },
  ) => (context.reason === "abandon" ? placeAll(context, volumeId, true) : Effect.void);

  const start = StepDefinitions.define(specs.start, {
    run: (context, { volumeId }) => placeAll(context, volumeId, false),
    cleanup: putBack,
  });

  const finished = Effect.fn("BackupSteps.finished")(function* (id: Ids.BackupId) {
    const row = yield* readDb.read(fetchBackup(id));
    const { sha256, sizeBytes } = row;
    if (row.state !== "done" || sha256 === null || sizeBytes === null) {
      return yield* StepFailed.make({ reason: `backup ${id} is not a finished backup` });
    }
    return { ...row, sha256, sizeBytes };
  });

  /** Brings the archive next to the volumes, for the worker to open and no one else to list. */
  const fetch = Effect.fn("BackupSteps.fetch")(function* (
    { operationId }: StepDefinitions.StepContext,
    { backupId }: RestoreInput,
    { owner }: Prepared,
  ) {
    const row = yield* finished(backupId);
    const { objectKey: key, sha256, sizeBytes: bytes } = row;
    const destination = yield* archives.resolve(row.destination, row.organisationId);
    yield* scratch.hold("this restore", bytes);
    const directory = yield* scratch.makeFolder(operationId, true);
    const { stream } = digested(key, store.get(destination, key), { bytes, sha256 });
    yield* host
      .writeStreamToFile(directory, ARCHIVE, stream, {
        mode: READ_ONLY,
        uid: diskUid(owner.uid),
        gid: diskGid(owner.gid),
        maxBytes: bytes,
      })
      .pipe(
        Effect.catchTags({
          BackupCorrupt: () =>
            StepFailed.make({
              reason: `backup ${backupId} no longer matches what was recorded. Choose another backup.`,
            }),
        }),
      );
  }, Effect.scoped);

  /** The worker that checks the archive as its owner, or the one that restores the volume from it. */
  const workerOf = Effect.fn("BackupSteps.workerOf")(function* (
    { volume, owner, directory, engineVolume }: Prepared,
    { backupId, workerImage }: RestoreInput,
    source: string,
    job: "check" | "restore",
  ) {
    const { kind, sha256 } = yield* finished(backupId);
    const storage = yield* Effect.option(host.storageOf(directory));
    const blockBytes = Option.getOrUndefined(storage)?.blockBytes ?? DEFAULT_BLOCK_BYTES;
    const { exclude } = yield* readDb.read(archiveOf(volume.id, "restore"));
    const { shared, container } = ownershipIn(volume, owner);
    const checked = {
      volume: "/v",
      archive: `/in/${ARCHIVE}`,
      source: kind === "uploaded" ? ("upload" as const) : ("backup" as const),
      sha256,
      room: emptyRoomOf(volume, blockBytes),
      exclude,
    };
    const archive = { type: "folder", source, target: "/in", readOnly: true } as const;
    const base = {
      image: workerImage,
      volume: volume.id,
    };
    const request: StepDefinitions.StepWorkerRequest =
      job === "check"
        ? {
            ...base,
            kind: "restore-check",
            ...AllocoWorker.job("check", checked),
            user: owner,
            mounts: [archive],
          }
        : {
            ...base,
            kind: shared ? "restore-shared" : "restore",
            ...AllocoWorker.job("restore", {
              ...checked,
              shared: shared ? { ownerUid: owner.uid, shareGid: container.gid } : null,
            }),
            ...(shared ? {} : { user: owner }),
            mounts: [{ type: "volume", name: engineVolume, target: "/v" }, archive],
          };
    return request;
  });

  /** Checks all of the archive as the restore will, before any server stops. */
  const check = StepDefinitions.define(specs.check, {
    run: Effect.fn("BackupSteps.check")(function* (context, input, checkpoint) {
      const checked = yield* checkpoint.read;
      if (Option.isSome(checked)) return;
      const directory = `${scratchRoot}/${context.operationId}`;
      yield* Effect.gen(function* () {
        const found = yield* scratch.prepared(input.volumeId);
        yield* fetch(context, input, found);
        const request = yield* workerOf(found, input, directory, "check");
        yield* context
          .runWorker(request)
          .pipe(Effect.catchTags(archiveFailures(`backup ${input.backupId}`, "restore")));
      }).pipe(
        Effect.catch((error) => Effect.andThen(host.removeTree(directory), unchanged(error))),
      );
      yield* checkpoint.write({ phase: "checked" });
    }),
    cleanup: scratch.discardAbandoned,
  });

  /** Otherwise the volume's cap would not hold what its servers write, or they could not write. */
  const requireRestored = Effect.fn("BackupSteps.requireRestored")(function* ({
    volume: { allocation, shareGroupGid },
    owner,
    directory,
  }: Prepared) {
    const at = directory.lastIndexOf("/");
    const root = yield* host.statPath(directory.slice(0, at), directory.slice(at + 1));
    const { uid } = ownershipIn({ shareGroupGid }, owner).host;
    if (Option.isNone(root) || root.value.type !== "directory" || root.value.uid !== uid) {
      return yield* StepFailed.make({
        reason: `The restored volume's directory does not belong to its owner, user ${owner.uid}.`,
      });
    }
    const projectId = allocation?.quotaProjectId ?? null;
    if (allocation?.preparation.quota !== "hard" || projectId === null) return;
    const found = yield* host.getVolumeProject(directory);
    if (found.projectId === projectId && found.inherit) return;
    return yield* StepFailed.make({
      reason: `The restored volume's directory is not held to its cap: it is in quota project ${found.projectId}${found.inherit ? "" : ", which new files do not inherit"}, not ${projectId}.`,
    });
  });

  const replaceFiles = Effect.fn("BackupSteps.replaceFiles")(function* (
    context: StepDefinitions.StepContext,
    input: RestoreInput,
    checkpoint: StepDefinitions.Checkpoint<ReplaceState>,
    saved: ReplaceState | undefined,
  ) {
    const directory = `${scratchRoot}/${context.operationId}`;
    const found = yield* scratch.prepared(input.volumeId);
    const { volume, target } = found;
    const quiet = quietOf(found);
    const survey = mounters
      .survey(context, [target], quiet)
      .pipe(Effect.catchTags({ VolumeLost: refuseLost }));
    yield* survey;
    if (saved === undefined) {
      const staged = yield* host.statPath(directory, ARCHIVE);
      if (Option.isNone(staged)) yield* fetch(context, input, found);
      yield* checkpoint.write({ phase: "fetched" });
    }
    const request = yield* workerOf(found, input, directory, "restore");
    const writing = Effect.gen(function* () {
      if ((yield* survey).length > 0) {
        return yield* StepFailed.make({
          reason: `A server mounted the volume again before the restore could ${saved?.phase === "writing" ? "finish" : "start"}.`,
        });
      }
      yield* context.createWorker(request);
      yield* checkpoint.commit(
        Effect.gen(function* () {
          const { result, events } = yield* recordWrite(volume, context.operationId);
          const marker = result.incomplete;
          if (volume.incomplete === undefined && marker?.safety != null && !marker.available) {
            return yield* StepFailed.make({
              reason: "The safety backup is missing. Check backup storage and try again.",
            });
          }
          const attempt = saved?.attempt ?? context.attempt;
          return { events, result: undefined, checkpoint: { phase: "writing" as const, attempt } };
        }),
      );
      yield* context.runWorker(request);
      yield* host.invalidateDiskUsageCache(found.directory);
      yield* requireRestored(found);
    });
    yield* mounters.whileQuiet(context, [target], quiet, writes.exclusive(volume.id, writing));
    yield* checkpoint.commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        const now = yield* Clock.currentTimeMillis;
        const { events } = yield* clearWrite(volume);
        // A restored upload is of no more use.
        const expired = yield* sql`
          UPDATE backup SET expires_at = ${now}
          WHERE id = ${input.backupId} AND kind = 'uploaded' AND expires_at > ${now}
          RETURNING size_bytes AS bytes
        `.pipe(Rows.all(SizeRow));
        const { id: volumeId, projectId } = volume;
        const changed = yield* Effect.forEach(
          expired,
          ({ bytes }) =>
            backupChanged({ id: input.backupId, volumeId, projectId }, "done", bytes, now),
          { concurrency: 1 },
        );
        return {
          result: undefined,
          events: [...events, ...changed],
          checkpoint: { phase: "replaced" as const },
        };
      }),
    );
  });

  /**
   * Until the worker may write, a failure changed nothing. The same goes for a first worker that
   * says it left the volume as it was. After that the volume holds neither its old files nor the
   * backup's, so the operation waits on a person.
   */
  const replace = StepDefinitions.define(specs.replace, {
    destructive: true,
    run: Effect.fn("BackupSteps.replace")(function* (context, input, checkpoint) {
      const directory = `${scratchRoot}/${context.operationId}`;
      const progress = Effect.map(checkpoint.read, Option.getOrUndefined);
      const saved = yield* progress;
      if (saved?.phase === "replaced") return yield* host.removeTree(directory);
      const outcome = yield* Effect.result(replaceFiles(context, input, checkpoint, saved));
      const state = yield* progress;
      if (outcome._tag === "Success" || state?.phase === "replaced") {
        return yield* host.removeTree(directory);
      }
      const { failure } = outcome;
      const worker = failure._tag === "WorkerFailed" ? failure : undefined;
      const error =
        worker === undefined ? failure : archiveFailure(worker, "The restore", "restore");
      if (state?.phase === "writing") {
        const said = AllocoWorker.resultOf(worker?.logs ?? "");
        const untouched =
          state.attempt === context.attempt &&
          said !== undefined &&
          "mutated" in said &&
          said.mutated === false;
        if (!untouched) {
          const { incomplete } = yield* readDb.read(fetchVolume(input.volumeId));
          const { reason, rest } = saidBy(error);
          return yield* StepFailed.make({
            reason,
            rest: [
              ...rest,
              "Some files may already be replaced. The restore did not finish.",
              ...(incomplete?.available === true ? [`Safety backup: ${incomplete.safety}`] : []),
            ],
          });
        }
        yield* checkpoint.commit(
          Effect.gen(function* () {
            const current = yield* fetchVolume(input.volumeId);
            const { events } =
              current.incomplete?.operation === context.operationId
                ? yield* clearWrite(current)
                : { events: [] };
            return { events, result: undefined, checkpoint: { phase: "fetched" as const } };
          }),
        );
      }
      yield* host.removeTree(directory);
      return yield* unchanged(error);
    }),
    cleanup: (context, input) =>
      Effect.andThen(putBack(context, input), scratch.discardAbandoned(context, input)),
  });

  return {
    putBack,
    [STEPS.check]: check,
    [STEPS.stop]: stop,
    [STEPS.replace]: replace,
    [STEPS.start]: start,
  };
});
