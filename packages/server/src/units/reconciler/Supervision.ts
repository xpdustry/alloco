/**
 * Pure in-memory supervision state for a unit between reconciler passes (crashes, backoff timers,
 * and drift episodes).
 *
 * Losing this state on process restart resets backoff and halt counts but never loses a run:
 * The engine and SQLite hold all authoritative state. Timestamps are monotonic ms.
 */
import { Restart, fresh, type RestartState } from "./Restart.ts";
import { free, StartSlot, type Slot } from "./StartSlot.ts";

const POLICY = {
  /** Window within which repeated drift stops escalate backoff as one episode. */
  driftEpisodeMs: 10 * 60_000,
  driftMaxMs: 60_000,
} as const;

interface RunSeen {
  readonly containerId: string;
  readonly startedAt: bigint;
  readonly at: number;
}

export interface Memory {
  readonly restart: RestartState;
  readonly runSeen: RunSeen | null;
  readonly drift: { readonly count: number; readonly lastAt: number } | null;
  readonly waitingSince: number | null;
  /** Actor who requested bypassing dependency wait once; cleared after use. */
  readonly startAnyway: string | null;
  /**
   * A person, a token or an operation asked for the next start: it takes no start slot. Used up
   * by that start, or by a pass that finds the unit running already.
   */
  readonly manual: boolean;
  /**
   * The unit ran when its start began to wait, so it counts against its organisation's budget
   * already: the start is not admitted again, and a budget lowered meanwhile does not evict it.
   */
  readonly admitted: boolean;
  readonly slot: Slot;
  /** The readiness wait ran out, and History was told. */
  readonly readyLate: boolean;
  /** When the run's readiness was last probed. */
  readonly probedAt: number | null;
  /** The last console line a `console` readiness check read. */
  readonly probeSeq: number | null;
  /** The run has lasted `healthyRunMs`, and the alerts a healthy run ends were resolved. */
  readonly healthy: boolean;
}

export const EMPTY: Memory = {
  restart: fresh,
  runSeen: null,
  drift: null,
  waitingSince: null,
  startAnyway: null,
  manual: false,
  admitted: false,
  slot: free(),
  readyLate: false,
  probedAt: null,
  probeSeq: null,
  healthy: false,
};

/** Drops what belongs to a start or a run, for a unit that has neither. */
export const idle = (memory: Memory): Memory =>
  memory.slot._tag === "none" &&
  memory.slot.readyBy === null &&
  !memory.readyLate &&
  memory.probedAt === null &&
  memory.probeSeq === null &&
  !memory.healthy
    ? memory
    : {
        ...memory,
        slot: free(),
        readyLate: false,
        probedAt: null,
        probeSeq: null,
        healthy: false,
      };

/** The unit has one of the node's start slots at `now`: never past its readiness deadline. */
export const holdsSlot = (memory: Memory, now: number) =>
  memory.slot._tag === "held" && memory.slot.readyBy > now;

/** The node grants a queued start one of its slots: the start's readiness wait runs from here. */
export const granted = (memory: Memory, now: number): Memory => ({
  ...memory,
  slot: StartSlot.transition(memory.slot, { _tag: "Grant", at: now }),
});

/**
 * A start gets its turn at `now`. One that holds a slot keeps it, and the deadline its grant set;
 * any other may take `withinMs` from here to become ready.
 */
export const slotted = (memory: Memory, now: number, withinMs: number): Memory => ({
  ...idle(memory),
  restart: Restart.transition(memory.restart, { _tag: "ClearDeadline", at: now }),
  slot: StartSlot.transition(memory.slot, { _tag: "Start", at: now, withinMs }),
});

/** An unready run was paused for `pausedMs`: it gets that time back. */
export const extended = (memory: Memory, pausedMs: number, at: number): Memory => ({
  ...memory,
  slot: StartSlot.transition(memory.slot, { _tag: "Resumed", pausedMs, at }),
});

export const judged = (memory: Memory): Memory => ({ ...idle(memory), runSeen: null });

const isRun = (seen: RunSeen | null, containerId: string, startedAt: bigint) =>
  seen !== null && seen.containerId === containerId && seen.startedAt === startedAt;

export const seen = (memory: Memory, containerId: string, startedAt: bigint, now: number): Memory =>
  isRun(memory.runSeen, containerId, startedAt)
    ? memory
    : { ...memory, runSeen: { containerId, startedAt, at: now } };

const running = (memory: Memory, restart: RestartState): Memory => ({
  ...memory,
  restart,
  waitingSince: null,
  drift: null,
  startAnyway: null,
  manual: false,
  admitted: false,
});

export const ran = (memory: Memory, at: number): Memory =>
  running(memory, Restart.transition(memory.restart, { _tag: "Ran", at }));

/**
 * Somebody asked for the unit's start. It takes no start slot, so one the node's own start of the
 * unit waited for or held goes back to the queue.
 */
export const admitted = (memory: Memory, at: number): Memory => ({
  ...running(memory, Restart.transition(memory.restart, { _tag: "Admit", at })),
  manual: true,
  slot: free(memory.slot.readyBy),
});

export interface Crash {
  readonly memory: Memory;
  readonly halts: boolean;
}

/**
 * Records a counted crash and computes exponential backoff. Resets streak and window if the run
 * lasted at least `healthyRunMs`.
 */
export const crashed = (
  memory: Memory,
  run: { readonly containerId: string; readonly startedAt: bigint; readonly lastedMs: number },
  now: number,
): Crash => {
  const lasted =
    memory.runSeen !== null && isRun(memory.runSeen, run.containerId, run.startedAt)
      ? now - memory.runSeen.at
      : run.lastedMs;
  const restart = Restart.transition(memory.restart, { _tag: "Crash", at: now, lasted });
  return { memory: { ...memory, restart }, halts: restart._tag === "halt" };
};

export const quietlyEnded = (memory: Memory, unknown: boolean, at: number): Memory => ({
  ...memory,
  restart: Restart.transition(memory.restart, { _tag: unknown ? "LostRun" : "ClearDeadline", at }),
});

export const startFailed = (memory: Memory, now: number): Memory => ({
  ...idle(memory),
  restart: Restart.transition(memory.restart, { _tag: "FailedStart", at: now }),
  waitingSince: null,
  manual: false,
  admitted: false,
});

/**
 * Rate-limits stops of externally started containers so an external restart loop cannot spin the
 * reconciler. Returns a future `stopAt` without mutating memory while throttled.
 */
export const drifting = (memory: Memory, now: number) => {
  const previous = memory.drift;
  const episode = previous !== null && now - previous.lastAt < POLICY.driftEpisodeMs;
  const count = episode ? previous.count + 1 : 1;
  const delayMs = count <= 1 ? 0 : Math.min(1000 * 2 ** (count - 2), POLICY.driftMaxMs);
  const stopAt = episode ? previous.lastAt + delayMs : now;
  return {
    /** True on the first stop of an episode so History logs one entry per episode. */
    first: !episode,
    stopAt,
    memory: stopAt > now ? memory : { ...memory, drift: { count, lastAt: now } },
  };
};
