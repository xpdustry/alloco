import { Events, Ids } from "@alloco/contract";

import * as ReconcileRows from "./ReconcileRows.ts";

/** The unit's current run, identified by the engine's `StartedAt` from an inspection. */
export interface UnitRun {
  readonly runId: Ids.RunId;
  readonly containerId: string;
  readonly generation: number;
  readonly engineStartedAt: bigint;
}

export interface UnitView {
  readonly unitId: Ids.UnitId;
  readonly wanted: "running" | "stopped";
  readonly state: Events.UnitState;
  /** A human-readable reason for `state`; `null` while it runs as asked. */
  readonly cause: string | null;
  /** When alloco recorded `state`, in epoch milliseconds. */
  readonly since: number;
  /** The container with the unit's name, as alloco last recorded it. */
  readonly containerId: string | null;
  readonly run: UnitRun | null;
  /** When the run passed its readiness check, in epoch milliseconds; `null` until it does. */
  readonly readyAt: number | null;
  /**
   * A start has attached the console but not recorded its run yet, so the start owns the console.
   */
  readonly starting: boolean;
}

/** What the reconciler did, in order. Only tests and labs wait on this; nothing decides from it. */
export type Activity =
  | {
      readonly _tag: "observed";
      readonly action: string;
      readonly containerId: string;
      readonly timeNano: bigint;
    }
  | { readonly _tag: "restartScheduled"; readonly unitId: Ids.UnitId; readonly delayMs: number }
  | { readonly _tag: "restarted"; readonly unitId: Ids.UnitId; readonly outcome: string }
  | { readonly _tag: "restartFailed"; readonly unitId: Ids.UnitId; readonly reason: string }
  | { readonly _tag: "driftStopped"; readonly unitId: Ids.UnitId; readonly containerId: string }
  | { readonly _tag: "oomEvidence"; readonly unitId: Ids.UnitId; readonly source: string }
  | { readonly _tag: "eventsEnded"; readonly reason: string };

const runOf = (row: ReconcileRows.ViewRow): UnitRun | null =>
  row.run_id === null ||
  row.run_container_id === null ||
  row.run_generation === null ||
  row.run_engine_started_at === null
    ? null
    : {
        runId: row.run_id,
        containerId: row.run_container_id,
        generation: row.run_generation,
        engineStartedAt: BigInt(row.run_engine_started_at),
      };

export const viewOf = (
  row: ReconcileRows.ViewRow,
  starting: boolean,
  refusing: string | undefined,
): UnitView => ({
  unitId: row.id,
  wanted: row.wanted_state,
  state: row.observed_state ?? "new",
  cause: refusing ?? row.observed_cause,
  since: row.observed_at ?? 0,
  containerId: row.run_container_id ?? row.applied_container_id,
  run: runOf(row),
  readyAt: row.run_id === null ? null : row.run_ready_at,
  starting,
});
