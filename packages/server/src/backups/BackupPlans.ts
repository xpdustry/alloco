import { Access, Archives, Bytes, Ids, Retention } from "@alloco/contract";
import { isPrepared } from "@alloco/runtime/engine/VolumePresence.ts";
import * as Arr from "effect/Array";
import * as Brand from "effect/Brand";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { Check } from "#access/AccessPolicy.ts";
import * as Locks from "#ops/Locks.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import { preparationSteps } from "#storage/VolumeProvisioner.ts";
import {
  type VolumeRecord,
  affectedMountersOf,
  DEFAULT_BLOCK_BYTES,
  emptyRoomOf,
  fetchVolume,
  startingUntil,
  workScopeOf,
  writersOf,
} from "#storage/VolumeRows.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";

import { fetchPolicy } from "./BackupPolicies.ts";
import { BackupKind, BackupState } from "./BackupRecords.ts";
import { Row, rowOf } from "./BackupRows.ts";
import { STEPS } from "./BackupStepStates.ts";
import { NODE_LOCAL, StoredDestination } from "./BackupTargets.ts";

const StateRow = Schema.Struct({ state: BackupState });

export const refuseUnlessFinished = (backup: Ids.BackupId) =>
  ReadSql.use((sql) =>
    sql`SELECT state FROM backup WHERE id = ${backup}`.pipe(
      Rows.oneOption(StateRow),
      Effect.flatMap((row) =>
        Option.isSome(row) && row.value.state === "done"
          ? Effect.void
          : Conflict.make({
              code: "restore_refused",
              detail: "The backup is no longer a finished backup: it is being deleted or gone.",
            }),
      ),
    ),
  );

export const refuseManualPastLimit = (volume: Ids.VolumeId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT count(*) AS count FROM backup
      WHERE volume_id = ${volume} AND kind = 'manual' AND state <> 'failed'
    `.pipe(
      Rows.count,
      Effect.flatMap((count) =>
        count < Retention.MANUAL_BACKUPS_MAX
          ? Effect.void
          : Conflict.make({
              code: "backup_limit",
              detail: `The volume already has ${count} manual backups; delete one before taking another.`,
            }),
      ),
    ),
  );

const mountersChanged = Conflict.make({
  code: "volume_in_use",
  detail: "The servers using this volume changed. Try again.",
});

/**
 * In the submitting transaction: refuses if the volume's mounters differ from the ones the
 * operation locks and was authorized for. Otherwise a mount added since the read could make the
 * copy pause a server it has not locked.
 */
export const refuseIfMountersChanged = (
  volume: Ids.VolumeId,
  locked: ReadonlyArray<Ids.UnitId>,
  read: typeof writersOf,
) =>
  Effect.flatMap(Effect.orDie(read(volume)), (rows) => {
    const now = new Set(Arr.map(rows, (row) => row.unitId));
    return now.size === new Set(locked).size && Arr.every(locked, (unit) => now.has(unit))
      ? Effect.void
      : mountersChanged;
  });

/**
 * In the submitting transaction: refuses work planned to be filed where its volume's work no
 * longer goes. A server mounting the volume meanwhile, even read-only, moves it from its one
 * server to the project, and the operation and its history are filed as they are written.
 */
export const refuseIfFiledElsewhere = (volume: VolumeRecord, planned: Access.TenantScope) =>
  Effect.flatMap(Effect.orDie(workScopeOf(volume.id, volume.projectId)), (now) =>
    now === planned ? Effect.void : mountersChanged,
  );

/** Refuses submitting a backup whose planned S3 integration was deleted since planning. */
export const refuseIfDestinationGone = Effect.fn("Backups.refuseIfDestinationGone")(function* (
  destination: StoredDestination | undefined,
) {
  if (destination === undefined || destination.kind !== "s3") return;
  const sql = yield* ReadSql;
  const count = yield* sql`
    SELECT count(*) AS count FROM integration WHERE id = ${destination.integrationId}
  `.pipe(Rows.count, Effect.orDie);
  if (count === 0) {
    return yield* Conflict.make({
      code: "backup_destination_invalid",
      detail: "The backup destination's integration was deleted. Try again.",
    });
  }
});

/** The policy a backup of the volume follows. Exports stay on this node whatever it says. */
const policyFor = Effect.fnUntraced(function* (volume: VolumeRecord, kind: BackupKind) {
  if (kind === "export" || volume.backupPolicyId === null) return null;
  return yield* fetchPolicy(volume.backupPolicyId).pipe(
    Effect.catchTags({ NotFound: () => Effect.succeed(null) }),
  );
});

/** In the submitting transaction: refuses a backup planned from a policy that changed since. */
export const refuseIfPolicyChanged = Effect.fn("Backups.refuseIfPolicyChanged")(function* (
  volumeId: Ids.VolumeId,
  kind: BackupKind,
  planned: Effect.Success<ReturnType<typeof policyFor>>,
) {
  const now = yield* Effect.orDie(
    Effect.flatMap(fetchVolume(volumeId), (volume) => policyFor(volume, kind)),
  );
  if (now?.id !== planned?.id || now?.revision !== planned?.revision) {
    return yield* Conflict.make({
      code: "backup_destination_invalid",
      detail: "The volume's backup policy changed. Try again.",
    });
  }
});

const StartingRow = Schema.Struct({ until: Schema.NullOr(Schema.Int) });

/** In the submitting transaction: refuses a scheduled backup beside a server that still starts. */
export const refuseWhileStarting = Effect.fn("Backups.refuseWhileStarting")(function* (
  volumeId: Ids.VolumeId,
) {
  const sql = yield* ReadSql;
  const { until } = yield* sql`SELECT ${startingUntil(sql, sql`${volumeId}`)} AS until`.pipe(
    Rows.one(StartingRow),
    Effect.orDie,
  );
  if (until !== null && until > (yield* Clock.currentTimeMillis)) {
    return yield* Conflict.make({
      code: "volume_in_use",
      detail: "A server that uses this volume is still starting.",
    });
  }
});

export const backupSteps = Effect.fn("Backups.backupSteps")(function* (
  volumeId: Ids.VolumeId,
  kind: BackupKind,
  workerImage: string,
  /** `false` for a recipe run's safety copy: it stops no reader, only the writers it locked. */
  stopsReaders?: boolean,
) {
  const volume = yield* fetchVolume(volumeId);
  const policy = yield* policyFor(volume, kind);
  const destination = policy?.destination ?? NODE_LOCAL;
  const backupId = yield* Ids.make("bak");
  const steps: ReadonlyArray<StepDefinitions.StepDefinition> = [
    {
      tag: STEPS.copy,
      input: {
        volumeId,
        backupId,
        kind,
        workerImage,
        ...(stopsReaders === undefined ? {} : { stopsReaders }),
      },
    },
    {
      tag: STEPS.store,
      input: {
        volumeId,
        backupId,
        kind,
        policyId: policy?.id ?? null,
        destination,
      },
    },
  ];
  return { volume, steps, policy, destination, backupId };
});

const refused = (detail: string) => Conflict.make({ code: "restore_refused", detail });

/** What a backup takes of each server writing to its volume: it pauses each, then resumes it. */
export const restartsOf = (units: ReadonlyArray<Ids.UnitId>): ReadonlyArray<Check> =>
  Arr.map(units, (unit) => ({ action: "power.restart", targets: { unit } }));

/**
 * Extra checks for a backup that includes managed files: its bytes may contain rendered secrets
 * of any server in the project, so it requires the right to reveal them on the project.
 */
export const revealOf = (row: Row): ReadonlyArray<Check> =>
  row.managed_files === 1
    ? [{ action: "secret.reveal", targets: { scope: Access.projectScope(row.project_id) } }]
    : [];

/**
 * Reading the backup a restore copies from. Reaching the volume it writes no longer means reaching
 * every backup of its project, so the restore carries this to be checked where it is written, and
 * again on every recovery.
 */
export const listingOf = (row: Row): Check => ({
  action: "backup.list",
  targets: { scope: Access.projectScope(row.project_id), resource: row.id },
});

/**
 * Checks whether `volume` can receive a restore of a `project` backup, returning `true` when the
 * volume is fresh and must be prepared first (or `false` when already prepared). Refuses volumes
 * in another project or fresh volumes with no owner.
 */
export const restorableInto = (volume: VolumeRecord, project: Ids.ProjectId) => {
  if (volume.projectId !== project) {
    return refused("Choose a volume in the same project as this backup.");
  }
  const fresh = volume.allocation === null || !isPrepared(volume.allocation.preparation);
  return fresh && volume.owner === null
    ? refused(
        `${volume.name} has no owner. Mount it on a server or create a volume with an owner before restoring.`,
      )
    : Effect.succeed(fresh);
};

const RestoreLocks = Brand.nominal<Locks.RestoreLocks>();

export const restoreSteps = Effect.fn("Backups.restoreSteps")(function* (
  backupId: Ids.BackupId,
  keepStopped: boolean,
  workerImage: string,
  target?: Ids.VolumeId,
) {
  const row = yield* rowOf(backupId);
  if (row.state !== "done") return yield* refused("Only a finished backup restores.");
  const volume = yield* fetchVolume(target ?? row.volume_id);
  const fresh = yield* restorableInto(volume, row.project_id);
  const mounters = yield* affectedMountersOf(volume.id);
  const units = Arr.dedupe(Arr.map(mounters, (mounter) => mounter.unitId));
  const scope = yield* workScopeOf(volume.id, volume.projectId);
  const safety =
    fresh || volume.incomplete !== undefined
      ? undefined
      : yield* backupSteps(volume.id, "safety", workerImage);
  const steps: ReadonlyArray<StepDefinitions.StepDefinition> = [
    ...(fresh ? preparationSteps(volume.id, { workerImage }) : []),
    { tag: STEPS.check, input: { volumeId: volume.id, backupId, workerImage } },
    { tag: STEPS.stop, input: { volumeId: volume.id } },
    ...(safety?.steps ?? []),
    { tag: STEPS.replace, input: { volumeId: volume.id, backupId, workerImage } },
    { tag: STEPS.start, input: { volumeId: volume.id, keepStopped } },
  ];
  return {
    volume,
    scope,
    steps,
    locks: RestoreLocks([Locks.volumeLock(volume.id), ...Arr.map(units, Locks.unitLock)]),
    checkMounters: refuseIfMountersChanged(volume.id, units, affectedMountersOf),
    archiveBytes: row.size_bytes ?? 0,
    safetyDestination: safety?.destination,
    sourceChecks: [listingOf(row), ...revealOf(row)],
    fresh,
    uploaded: row.kind === "uploaded",
  };
});

/**
 * In the submitting transaction: refuses a restore planned for a fresh volume that a server
 * prepared since the plan was read. Its plan would empty what the server wrote, with no safety
 * backup first.
 */
export const refuseIfPreparedSince = Effect.fn("Backups.refuseIfPreparedSince")(function* (
  planned: VolumeRecord,
  fresh: boolean,
) {
  const volume = yield* fetchVolume(planned.id);
  const now = volume.allocation === null || !isPrepared(volume.allocation.preparation);
  if (planned.incomplete?.operation !== volume.incomplete?.operation) {
    return yield* Conflict.make({
      code: "volume_changed",
      detail: "The volume changed. Start the restore again.",
    });
  }
  if (now === fresh) return;
  return yield* Conflict.make({
    code: "volume_changed",
    detail: `A server prepared ${volume.name} meanwhile, so a restore planned for an empty volume no longer applies. Restore again: it will take a safety backup first.`,
  });
});

/** The largest archive `volume` can be restored from: what it holds once emptied, and overhead. */
export const archiveRoomOf = (volume: VolumeRecord) =>
  Archives.archiveRoomOf(emptyRoomOf(volume, DEFAULT_BLOCK_BYTES).bytes);

/**
 * Refuses a restore whose archive can never fit the volume, before its servers stop and its safety
 * backup is taken; the restore worker checks the exact room before it empties the volume.
 */
export const refuseLargerThan = (volume: VolumeRecord, archiveBytes: number) =>
  archiveBytes > archiveRoomOf(volume)
    ? refused(
        `The backup is ${Bytes.format(archiveBytes)} and ${volume.name} holds at most ${Bytes.format(volume.capBytes)}. Raise its cap first.`,
      )
    : Effect.void;
