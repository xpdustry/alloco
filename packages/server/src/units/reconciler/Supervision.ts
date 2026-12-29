/**
 * What the reconciler remembers of a unit between passes. Losing it restarts backoff and crash
 * counts but never loses a run: the engine and SQLite hold those. Times are monotonic milliseconds.
 */
import type { Ids } from "@alloco/contract";

import { fresh, Restart, type RestartState } from "./Restart.ts";

interface RunSeen {
  readonly containerId: string;
  readonly startedAt: bigint;
  readonly at: number;
}

export interface Memory {
  readonly restart: RestartState;
  readonly runSeen: RunSeen | null;
  /** Since when it waits for a dependency that is not starting. */
  readonly waitingSince: number | null;
  /** A person asked for the next start to skip its dependencies. */
  readonly startAnyway: boolean;
  /** Who asked for the next start, which then takes no start slot. */
  readonly manual: string | null;
  /** The run ID that person was told their start gets. */
  readonly promised: Ids.RunId | null;
  /** When the readiness wait of the start or run under way ends. */
  readonly readyBy: number | null;
  readonly readyLate: boolean;
  readonly probedAt: number | null;
  /** The last console line a `console` readiness check read. */
  readonly probeSeq: number | null;
  /** The run has lasted long enough to end its crash-loop alert. */
  readonly healthy: boolean;
}

const NO_RUN = {
  readyBy: null,
  readyLate: false,
  probedAt: null,
  probeSeq: null,
  healthy: false,
} as const;

export const EMPTY: Memory = {
  restart: fresh,
  runSeen: null,
  waitingSince: null,
  startAnyway: false,
  manual: null,
  promised: null,
  ...NO_RUN,
};

/** Drops what belongs to a start or a run, for a unit that has neither. */
export const idle = (memory: Memory): Memory => ({ ...memory, ...NO_RUN });

/** A start gets its turn at `now` and may take `withinMs` to become ready. */
export const starting = (memory: Memory, now: number, withinMs: number): Memory => ({
  ...idle(memory),
  restart: Restart.transition(memory.restart, { _tag: "ClearDeadline" }),
  waitingSince: null,
  startAnyway: false,
  readyBy: now + withinMs,
});

const isRun = (seen: RunSeen | null, containerId: string, startedAt: bigint) =>
  seen !== null && seen.containerId === containerId && seen.startedAt === startedAt;

export const seen = (memory: Memory, containerId: string, startedAt: bigint, now: number): Memory =>
  isRun(memory.runSeen, containerId, startedAt)
    ? memory
    : { ...memory, runSeen: { containerId, startedAt, at: now } };

const settled = (memory: Memory, restart: RestartState): Memory => ({
  ...memory,
  restart,
  waitingSince: null,
  startAnyway: false,
  manual: null,
  promised: null,
});

export const ran = (memory: Memory) =>
  settled(memory, Restart.transition(memory.restart, { _tag: "Ran" }));

/** Somebody asked for the unit's start: crashes counted so far no longer matter. */
export const admitted = (memory: Memory, actor: string, promised: Ids.RunId): Memory => ({
  ...settled(memory, Restart.transition(memory.restart, { _tag: "Admit" })),
  manual: actor,
  promised,
});

/** Counts a crash. One after a long run starts the count over. */
export const crashed = (
  memory: Memory,
  run: { readonly containerId: string; readonly startedAt: bigint; readonly lastedMs: number },
  now: number,
): Memory => {
  const lasted =
    memory.runSeen !== null && isRun(memory.runSeen, run.containerId, run.startedAt)
      ? now - memory.runSeen.at
      : run.lastedMs;
  return {
    ...idle(memory),
    runSeen: null,
    restart: Restart.transition(memory.restart, { _tag: "Crash", at: now, lasted }),
  };
};

export const quietlyEnded = (memory: Memory, unknown: boolean): Memory => ({
  ...idle(memory),
  runSeen: null,
  restart: Restart.transition(memory.restart, { _tag: unknown ? "LostRun" : "ClearDeadline" }),
});

export const startFailed = (memory: Memory, now: number): Memory => ({
  ...idle(memory),
  restart: Restart.transition(memory.restart, { _tag: "FailedStart", at: now }),
  waitingSince: null,
  manual: null,
  promised: null,
});
