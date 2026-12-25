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

import { PreparationSchema, recordPreparation } from "./VolumeRows.ts";

/** Reserves project IDs below 1000 for non-alloco workloads sharing the filesystem. */
export const FIRST_QUOTA_PROJECT = 1000;

export type QuotaFailure = QuotaError | StoreFailure | CommitFailure;

const QuotaIdRow = Schema.Struct({ quota_project_id: Schema.Int });
const QuotaStateRow = Schema.Struct({
  volume_id: Ids.VolumeId,
  cap_bytes: Schema.Int,
  revision: Schema.Int,
  allocation_id: Ids.AllocationId,
  directory: Schema.String,
  quota_project_id: Schema.NullOr(Schema.Int),
  preparation_json: Schema.fromJsonString(PreparationSchema),
});
type QuotaState = typeof QuotaStateRow.Type;

const quotaStates = (volume: Ids.VolumeId | null) =>
  ReadSql.use((sql) =>
    sql`
      SELECT v.id AS volume_id, v.cap_bytes, v.revision, a.id AS allocation_id, a.directory,
        a.quota_project_id, a.preparation_json
      FROM volume v JOIN volume_allocation a ON a.volume_id = v.id AND a.released_at IS NULL
      WHERE v.deleted_at IS NULL ${volume === null ? sql`` : sql`AND v.id = ${volume}`}
      ORDER BY v.id
    `.pipe(Rows.all(QuotaStateRow)),
  );

const quotaPending = (state: QuotaState) =>
  state.preparation_json.quota === "hard" &&
  state.quota_project_id !== null &&
  (state.preparation_json.appliedCapBytes !== state.cap_bytes ||
    state.preparation_json.appliedCapRevision !== state.revision);

/** Where `installation.settings_json` keeps the lowest project ID new volumes may take. */
const FLOOR_PATH = "$.volumes.firstQuotaProject";
const FloorRow = Schema.Struct({ first: Schema.NullOr(Schema.Int) });

export const nextQuotaProject = Effect.gen(function* () {
  const sql = yield* ReadSql;
  const floor = yield* sql`
    SELECT json_extract(settings_json, ${FLOOR_PATH}) AS first FROM installation
  `.pipe(Rows.all(FloorRow));
  const taken = yield* sql`
    SELECT quota_project_id FROM volume_allocation
    WHERE released_at IS NULL AND quota_project_id IS NOT NULL ORDER BY quota_project_id
  `.pipe(Rows.all(QuotaIdRow));
  return lowestFree(
    taken.map((row) => row.quota_project_id),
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

  /** Applies a cap to the volume whose quota lock `locked` lends. */
  const applyQuota = Effect.fn("Volumes.applyQuota")(function* <S>(
    locked: Lease.Locked<typeof LockOrder.Locks.volumeQuota, Ids.VolumeId, S>,
    state: QuotaState,
  ) {
    yield* locked.value;
    if (state.quota_project_id === null || !(yield* quotaGuard.hardQuotasAllowed)) return false;
    const applied = yield* host
      .setVolumeQuota(state.directory, {
        projectId: state.quota_project_id,
        bytesCap: state.cap_bytes,
        inodesCap: inodeCapOf(state.cap_bytes),
      })
      .pipe(Effect.as(true), Effect.catchTags({ QuotaUnavailable: () => Effect.succeed(false) }));
    yield* host.invalidateDiskUsageCache(state.directory);
    if (!applied || !quotaPending(state)) return applied;
    yield* commits.commit(
      Effect.as(
        recordPreparation(state.allocation_id, {
          appliedCapBytes: state.cap_bytes,
          appliedCapRevision: state.revision,
        }),
        { result: undefined },
      ),
    );
    return true;
  });

  const reconcileQuota = (volume: Ids.VolumeId): Effect.Effect<void, QuotaFailure> =>
    quotaLocks.withKey(volume, (locked) =>
      Effect.gen(function* () {
        // Loop until no newer cap revision commits while the kernel call is in flight.
        let previousRevision: number | undefined;
        while (true) {
          const [state] = yield* readDb.read(quotaStates(volume));
          if (state === undefined || !quotaPending(state) || state.revision === previousRevision) {
            return;
          }
          previousRevision = state.revision;
          yield* applyQuota(locked, state);
        }
      }),
    );

  /**
   * Gives a volume with a hard cap its limits again, which a new disk drops while the database
   * still says they were applied. Returns whether the kernel enforces them.
   */
  const reapplyQuota = (volume: Ids.VolumeId): Effect.Effect<boolean, QuotaFailure> =>
    quotaLocks.withKey(volume, (locked) =>
      Effect.gen(function* () {
        const [state] = yield* readDb.read(quotaStates(volume));
        if (state?.preparation_json.quota !== "hard") return false;
        return yield* applyQuota(locked, state);
      }),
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
  const reconcilePendingQuotas: Effect.Effect<
    ReadonlyArray<Ids.VolumeId>,
    StoreFailure | CommitFailure
  > = Effect.gen(function* () {
    const states = yield* readDb.read(quotaStates(null));
    const pending = Arr.map(Arr.filter(states, quotaPending), (state) => state.volume_id);
    for (const volume of failing.keys()) if (!pending.includes(volume)) failing.delete(volume);
    yield* Effect.forEach(pending, sweepQuota, { concurrency: 1, discard: true });
    return pending;
  });

  return { reconcileQuota, reconcilePendingQuotas, reapplyQuota };
});
