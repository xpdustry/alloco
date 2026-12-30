import { Access, Archives, type Backups, Bytes, Ids } from "@alloco/contract";
import { isPrepared } from "@alloco/runtime/engine/VolumePresence.ts";
import * as Arr from "effect/Array";
import * as Brand from "effect/Brand";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import type { Check } from "#access/Authorizer.ts";
import * as Locks from "#ops/Locks.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import {
  DEFAULT_BLOCK_BYTES,
  emptyRoomOf,
  fetchVolume,
  requireComplete,
  startingUntil,
  type VolumeRecord,
  workScopeOf,
} from "#storage/VolumeRows.ts";
import { preparationSteps } from "#storage/VolumeSteps.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";

import { fetchPolicy } from "./BackupPolicies.ts";
import {
  type BackupKind,
  type BackupRow,
  fetchBackup,
  NODE_LOCAL,
  type StoredDestination,
} from "./BackupRecords.ts";
import { STEPS } from "./BackupStepStates.ts";

const refused = (detail: string) => Conflict.make({ code: "restore_refused", detail });

export const isFresh = ({ allocation }: VolumeRecord) =>
  allocation === null || !isPrepared(allocation.preparation);

export const mountersOf = ({ mounters }: VolumeRecord, which: "writers" | "all") =>
  Arr.dedupe(
    Arr.map(
      Arr.filter(mounters, ({ readOnly }) => which === "all" || !readOnly),
      ({ unitId }) => unitId,
    ),
  );

/** The policy a backup of the volume follows. Exports stay on this node whatever it says. */
const policyFor = (volume: VolumeRecord, kind: BackupKind) =>
  kind === "export" || volume.backupPolicyId === null
    ? Effect.succeed(null)
    : fetchPolicy(volume.backupPolicyId).pipe(
        Effect.catchTags({ NotFound: () => Effect.succeed(null) }),
      );

export const backupSteps = Effect.fn("Backups.backupSteps")(function* (
  volumeId: Ids.VolumeId,
  kind: BackupKind,
  workerImage: string,
  stopsReaders?: boolean,
) {
  const volume = yield* fetchVolume(volumeId);
  const policy: Backups.BackupPolicy | null = yield* policyFor(volume, kind);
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
      input: { volumeId, backupId, kind, policyId: policy?.id ?? null, destination },
    },
  ];
  return { volume, steps, policy, destination, backupId };
});

/** In the submitting transaction, of an integration deleted since the plan was read. */
export const refuseIfDestinationGone = Effect.fn("Backups.refuseIfDestinationGone")(function* (
  destination: StoredDestination,
) {
  if (destination.kind === "local") return;
  const sql = yield* ReadSql;
  const count = yield* sql`
    SELECT count(*) AS count FROM integration WHERE id = ${destination.integrationId}
  `.pipe(Rows.count, Effect.orDie);
  if (count > 0) return;
  return yield* Conflict.make({
    code: "backup_destination_invalid",
    detail: "The backup destination's integration was deleted. Try again.",
  });
});

/** What a backup takes of each server writing to its volume: it pauses each, then resumes it. */
const restartsOf = (units: ReadonlyArray<Ids.UnitId>): ReadonlyArray<Check> =>
  Arr.map(units, (unit) => ({ action: "power.restart", targets: { unit } }));

/** Managed files may hold rendered secrets of any server in the project. */
export const revealOf = (row: BackupRow): ReadonlyArray<Check> =>
  row.includesManagedFiles
    ? [{ action: "secret.reveal", targets: { scope: Access.projectScope(row.projectId) } }]
    : [];

/** What work on `volume` was planned from, which must still hold as it is submitted. */
const basisOf = Effect.fnUntraced(function* (volume: VolumeRecord, units: ReadonlyArray<string>) {
  return {
    units: [...units].toSorted(),
    scope: yield* workScopeOf(volume.id, volume.projectId),
    fresh: isFresh(volume),
    incomplete: volume.incomplete?.operation,
  };
});

const StartingRow = Schema.Struct({ until: Schema.NullOr(Schema.Int) });

/** A scheduled backup would hold up a server that writes to the volume and still starts. */
const refuseWhileStarting = Effect.fnUntraced(function* (volumeId: Ids.VolumeId) {
  const sql = yield* ReadSql;
  const { until } = yield* sql`SELECT ${startingUntil(sql, sql`${volumeId}`)} AS until`.pipe(
    Rows.one(StartingRow),
  );
  if ((until ?? 0) <= (yield* Clock.currentTimeMillis)) return;
  return yield* Conflict.make({
    code: "volume_in_use",
    detail: "A server that uses this volume is still starting.",
  });
});

export const planBackup = Effect.fn("Backups.planBackup")(function* (
  volumeId: Ids.VolumeId,
  kind: BackupKind,
  workerImage: string,
) {
  const planned = yield* backupSteps(volumeId, kind, workerImage);
  const { volume, policy, destination } = planned;
  yield* requireComplete({ volume: volumeId });
  if (isFresh(volume)) {
    return yield* Conflict.make({
      code: "backup_unavailable",
      detail: `${volume.name} is empty because no server has mounted it yet.`,
    });
  }
  if (kind === "scheduled") yield* refuseWhileStarting(volumeId);
  const units = mountersOf(volume, "writers");
  const basis = yield* basisOf(volume, units);
  return {
    ...planned,
    units,
    restarts: restartsOf(units),
    basis: { ...basis, policy: policy?.id, revision: policy?.revision, destination },
  };
});

/**
 * Whether `volume` can receive a backup of `project`, and whether it must be prepared first: `true`
 * for one no server has mounted yet.
 */
export const restorableInto = (volume: VolumeRecord, project: Ids.ProjectId) => {
  if (volume.projectId !== project) {
    return refused("Choose a volume in the same project as this backup.");
  }
  return isFresh(volume) && volume.owner === null
    ? refused(
        `${volume.name} has no owner. Mount it on a server or create a volume with an owner before restoring.`,
      )
    : Effect.succeed(isFresh(volume));
};

/** The largest archive `volume` can be restored from: what it holds once emptied, and overhead. */
export const archiveRoomOf = (volume: VolumeRecord) =>
  Archives.archiveRoomOf(emptyRoomOf(volume, DEFAULT_BLOCK_BYTES).bytes);

const RestoreLocks = Brand.nominal<Locks.RestoreLocks>();

export const planRestore = Effect.fn("Backups.planRestore")(function* (
  backupId: Ids.BackupId,
  keepStopped: boolean,
  workerImage: string,
  target?: Ids.VolumeId,
) {
  const row = yield* fetchBackup(backupId);
  if (row.state !== "done") return yield* refused("Only a finished backup restores.");
  const volume = yield* fetchVolume(target ?? row.volumeId);
  const { id: volumeId } = volume;
  const fresh = yield* restorableInto(volume, row.projectId);
  const archiveBytes = row.sizeBytes ?? 0;
  if (archiveBytes > archiveRoomOf(volume)) {
    return yield* refused(
      `The backup is ${Bytes.format(archiveBytes)} and ${volume.name} holds at most ${Bytes.format(volume.capBytes)}. Raise its cap first.`,
    );
  }
  const safety =
    fresh || volume.incomplete !== undefined
      ? undefined
      : yield* backupSteps(volumeId, "safety", workerImage);
  const input = { volumeId, backupId, workerImage };
  const steps: ReadonlyArray<StepDefinitions.StepDefinition> = [
    ...(fresh ? preparationSteps(volumeId, { workerImage }) : []),
    { tag: STEPS.check, input },
    { tag: STEPS.stop, input: { volumeId } },
    ...(safety?.steps ?? []),
    { tag: STEPS.replace, input },
    { tag: STEPS.start, input: { volumeId, keepStopped } },
  ];
  const units = mountersOf(volume, "all");
  const scope = Access.projectScope(row.projectId);
  const checks: ReadonlyArray<Check> = [
    { action: "backup.list", targets: { scope, resource: row.id } },
    ...revealOf(row),
  ];
  return {
    row,
    volume,
    steps,
    locks: RestoreLocks([Locks.volumeLock(volumeId), ...Arr.map(units, Locks.unitLock)]),
    checks,
    basis: { ...(yield* basisOf(volume, units)), destination: safety?.destination },
  };
});

/**
 * In the submitting transaction: plans again, and refuses if that comes out differently. Otherwise
 * a server that mounted the volume since could be paused without its lock, or a volume it prepared
 * emptied without a safety backup.
 */
export const refuseIfChanged = <B, E, R>(
  planned: { readonly basis: B },
  again: Effect.Effect<{ readonly basis: B }, E, R>,
) =>
  Effect.flatMap(again, ({ basis }) =>
    Equal.equals(basis, planned.basis)
      ? Effect.void
      : Conflict.make({
          code: "volume_changed",
          detail: "The volume, its servers or its backup policy changed. Try again.",
        }),
  );
