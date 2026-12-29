import { Ids } from "@alloco/contract";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import type { QuotaError } from "@alloco/runtime/host/HostErrors.ts";
import { inodeCapOf, lowestFree } from "@alloco/runtime/host/ProjectQuota.ts";
import { QuotaGuard } from "@alloco/runtime/host/QuotaGuard.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import type { StoreFailure } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { recordPreparation, selectVolumes, type VolumeRecord } from "./VolumeRows.ts";

/** Reserves project IDs below 1000 for non-alloco workloads sharing the filesystem. */
export const FIRST_QUOTA_PROJECT = 1000;

export type QuotaFailure = QuotaError | StoreFailure | CommitFailure;

const QuotaIdRow = Schema.Struct({ id: Schema.Int });
/** The volume, if the kernel holds it to its cap. */
const heldByKernel = (volume: Ids.VolumeId) =>
  Effect.map(
    ReadSql.use((sql) => selectVolumes(sql`v.id = ${volume}`)),
    ([found]) => (found?.allocation?.preparation.quota === "hard" ? found : undefined),
  );

const isPending = ({ allocation, capBytes, revision }: VolumeRecord) =>
  allocation?.preparation.quota === "hard" &&
  // The revision tells apart a cap that was changed and changed back while the kernel was asked.
  (allocation.preparation.appliedCapBytes !== capBytes ||
    allocation.preparation.appliedCapRevision !== revision);

/** Where `installation.settings_json` keeps the lowest project ID new volumes may take. */
const FLOOR_PATH = "$.volumes.firstQuotaProject";
const FloorRow = Schema.Struct({ first: Schema.NullOr(Schema.Int) });

export const nextQuotaProject = Effect.gen(function* () {
  const sql = yield* ReadSql;
  const floor = yield* sql`
    SELECT json_extract(settings_json, ${FLOOR_PATH}) AS first FROM installation
  `.pipe(Rows.all(FloorRow));
  const taken = yield* sql`
    SELECT quota_project_id AS id FROM volume_allocation
    WHERE released_at IS NULL AND quota_project_id IS NOT NULL ORDER BY quota_project_id
  `.pipe(Rows.all(QuotaIdRow));
  return lowestFree(
    taken.map(({ id }) => id),
    Math.max(FIRST_QUOTA_PROJECT, floor[0]?.first ?? 0),
  );
});

/** Keeps every project ID below `first` from new volumes; never lowers an earlier floor. */
export const reserveQuotaProjectsBelow = (first: number) =>
  WriteSql.use(
    (sql) => sql`
      UPDATE installation SET settings_json = json_set(settings_json, ${FLOOR_PATH},
        max(coalesce(json_extract(settings_json, ${FLOOR_PATH}), 0), ${first}))
    `,
  );

export const quotaProjectsIn = Effect.fn("VolumeQuota.quotaProjectsIn")(function* (
  volumesDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* Host;
  const ids: Array<number> = [];
  for (const name of yield* fs.readDirectory(volumesDir)) {
    const dir = `${volumesDir}/${name}`;
    if ((yield* fs.stat(dir)).type !== "Directory") continue;
    const attr = yield* host
      .getVolumeProject(dir)
      .pipe(Effect.asSome, Effect.catchTags({ QuotaUnavailable: () => Effect.succeedNone }));
    if (Option.isNone(attr)) return [];
    if (attr.value.projectId !== 0) ids.push(attr.value.projectId);
  }
  return ids;
});

export const make = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const host = yield* Host;
  const quotaGuard = yield* QuotaGuard;

  const quotaLocks = Lease.keyed(LockOrder.Locks.volumeQuota);

  /** Gives the kernel the volume's cap. Returns whether it took it. */
  const apply = Effect.fn("Volumes.applyQuota")(function* (volume: VolumeRecord) {
    const { allocation, capBytes, revision } = volume;
    if (allocation?.quotaProjectId == null || !(yield* quotaGuard.hardQuotasAllowed)) return false;
    const { directory, id, quotaProjectId: projectId } = allocation;
    const limit = { projectId, bytesCap: capBytes, inodesCap: inodeCapOf(capBytes) };
    const applied = yield* host
      .setVolumeQuota(directory, limit)
      .pipe(Effect.as(true), Effect.catchTags({ QuotaUnavailable: () => Effect.succeed(false) }));
    yield* host.invalidateDiskUsageCache(directory);
    if (!applied || !isPending(volume)) return applied;
    const done = { appliedCapBytes: capBytes, appliedCapRevision: revision };
    yield* commits.commit(Effect.as(recordPreparation(id, done), { result: undefined }));
    return true;
  });

  /** Gives the kernel the cap that was last committed, also one committed while it was asked. */
  const reconcileQuota = (volume: Ids.VolumeId): Effect.Effect<void, QuotaFailure> =>
    quotaLocks.withKey(
      volume,
      Effect.gen(function* () {
        let tried: number | undefined;
        for (;;) {
          const found = yield* readDb.read(heldByKernel(volume));
          if (found === undefined || !isPending(found) || found.revision === tried) return;
          tried = found.revision;
          yield* apply(found);
        }
      }),
    );

  /**
   * Gives a volume with a hard cap its limits again, which a new disk drops while the database
   * still says they were applied. Returns whether the kernel enforces them.
   */
  const reapplyQuota = (volume: Ids.VolumeId): Effect.Effect<boolean, QuotaFailure> =>
    quotaLocks.withKey(
      volume,
      Effect.flatMap(readDb.read(heldByKernel(volume)), (found) =>
        found === undefined ? Effect.succeed(false) : apply(found),
      ),
    );

  /** The errno each volume's last failed sweep logged, so a lasting failure logs once. */
  const failing = new Map<Ids.VolumeId, string>();

  const sweepQuota = (volume: Ids.VolumeId) =>
    reconcileQuota(volume).pipe(
      Effect.tap(() => Effect.sync(() => failing.delete(volume))),
      Effect.catchTags({
        QuotaError: (error) =>
          failing.get(volume) === error.errno
            ? Effect.void
            : Effect.andThen(
                Effect.sync(() => failing.set(volume, error.errno)),
                Effect.logWarning("volume.quota.failed").pipe(
                  Effect.annotateLogs({
                    volumeId: volume,
                    operation: error.operation,
                    errno: error.errno,
                  }),
                ),
              ),
      }),
    );

  /** Applies every pending cap; a volume whose kernel call fails waits for the next sweep. */
  const reconcilePendingQuotas = Effect.gen(function* () {
    const volumes = yield* readDb.read(ReadSql.use((sql) => selectVolumes(sql`true`)));
    const pending = Arr.map(Arr.filter(volumes, isPending), ({ id }) => id);
    for (const volume of failing.keys()) if (!pending.includes(volume)) failing.delete(volume);
    yield* Effect.forEach(pending, sweepQuota, { concurrency: 1, discard: true });
    return pending;
  });

  return { reconcileQuota, reconcilePendingQuotas, reapplyQuota };
});
