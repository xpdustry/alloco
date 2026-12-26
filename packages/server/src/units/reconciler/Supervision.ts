/**
 * Pure in-memory supervision state for a unit between reconciler passes (crashes, backoff timers,
 * drift episodes, and buffered engine events).
 *
 * Losing this state on process restart resets backoff and halt counts but never loses a run:
 * The engine and SQLite hold all authoritative state. Timestamps are monotonic ms unless specified as
 * nanoseconds.
 */
import * as Arr from "effect/Array";
import * as Str from "effect/String";

export const POLICY = {
  crashWindowMs: 10 * 60_000,
  haltAfter: 3,
  backoffBaseMs: 1000,
  backoffMaxMs: 60_000,
  /** Run duration after which the crash streak resets. */
  healthyRunMs: 10 * 60_000,
  retryBaseMs: 30_000,
  retryMaxMs: 30 * 60_000,
  /** Window within which repeated drift stops escalate backoff as one episode. */
  driftEpisodeMs: 10 * 60_000,
  driftMaxMs: 60_000,
} as const;

export interface Evidence {
  readonly containerId: string;
  readonly action: "start" | "die" | "kill" | "stop" | "oom" | "destroy";
  /** The engine's `timeNano`. */
  readonly at: bigint;
  /** Exit code on `die` events; `null` otherwise. */
  readonly exitCode: number | null;
  /** True for `stop` or a `kill` carrying a terminating signal. */
  readonly terminating: boolean;
}

interface RunSeen {
  readonly containerId: string;
  readonly startedAt: bigint;
  readonly at: number;
}

interface OomSamples {
  readonly containerId: string;
  readonly generation: number;
  readonly baseline: number;
  readonly latest: number;
}

export interface Memory {
  /** Timestamps of counted crashes within the window, oldest first. */
  readonly crashes: ReadonlyArray<number>;
  /** Consecutive crashes since a manual start or healthy run (backoff exponent). */
  readonly streak: number;
  readonly runSeen: RunSeen | null;
  /** Earliest monotonic timestamp when the unit may start again. */
  readonly due: number | null;
  readonly retries: number;
  readonly drift: { readonly count: number; readonly lastAt: number } | null;
  readonly waitingSince: number | null;
  readonly events: ReadonlyArray<Evidence>;
  readonly oom: OomSamples | null;
  /** When a pass first observed an ended run whose `die` event had not yet arrived. */
  readonly exitSeenAt: number | null;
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
  /**
   * The unit's place in the node's queue of automatic starts: `queued` waits for a slot, `held`
   * has one, from its grant until its run is ready or `readyBy` at the latest.
   */
  readonly slot: "none" | "queued" | "held";
  /** While `queued`: how long the start's run may take to become ready once it has its slot. */
  readonly readyWithinMs: number | null;
  /**
   * When the current start's readiness wait runs out. Set once, as the start gets its turn: with
   * its slot for an automatic start, as it begins for one somebody asked for, as it is found for a
   * container adopted running. The run row keeps it for a later process. `null` with no start
   * under way.
   */
  readonly readyBy: number | null;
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
  crashes: [],
  streak: 0,
  runSeen: null,
  due: null,
  retries: 0,
  drift: null,
  waitingSince: null,
  events: [],
  oom: null,
  exitSeenAt: null,
  startAnyway: null,
  manual: false,
  admitted: false,
  slot: "none",
  readyWithinMs: null,
  readyBy: null,
  readyLate: false,
  probedAt: null,
  probeSeq: null,
  healthy: false,
};

/** Drops what belongs to a start or a run, for a unit that has neither. */
export const idle = (memory: Memory): Memory =>
  memory.slot === "none" &&
  memory.readyWithinMs === null &&
  memory.readyBy === null &&
  !memory.readyLate &&
  memory.probedAt === null &&
  memory.probeSeq === null &&
  !memory.healthy
    ? memory
    : {
        ...memory,
        slot: "none",
        readyWithinMs: null,
        readyBy: null,
        readyLate: false,
        probedAt: null,
        probeSeq: null,
        healthy: false,
      };

/** The unit has one of the node's start slots at `now`: never past its readiness deadline. */
export const holdsSlot = (memory: Memory, now: number) =>
  memory.slot === "held" && memory.readyBy !== null && memory.readyBy > now;

/** The node grants a queued start one of its slots: the start's readiness wait runs from here. */
export const granted = (memory: Memory, now: number): Memory => ({
  ...memory,
  slot: "held",
  readyWithinMs: null,
  readyBy: now + (memory.readyWithinMs ?? 0),
});

/**
 * A start gets its turn at `now`. One that holds a slot keeps it, and the deadline its grant set;
 * any other may take `withinMs` from here to become ready.
 */
export const slotted = (memory: Memory, now: number, withinMs: number): Memory =>
  holdsSlot(memory, now)
    ? { ...idle(memory), slot: "held", readyBy: memory.readyBy }
    : { ...idle(memory), readyBy: now + withinMs };

/** An unready run was paused for `pausedMs`: it gets that time back. */
export const extended = (memory: Memory, pausedMs: number): Memory =>
  memory.readyBy === null ? memory : { ...memory, readyBy: memory.readyBy + pausedMs };

/** Bounds buffered engine events per unit (covers several `kill`/`stop`/`die`/`start` bursts). */
const EVIDENCE_KEPT = 64;

/** Signals that terminate a process (excludes non-fatal signals like `USR1` and `HUP`). */
const TERMINATING = new Set(["TERM", "KILL", "INT", "QUIT", "15", "9", "2", "3"]);

/** Returns true if a `kill` signal terminates the process; unnamed signals count as terminating. */
const isTerminatingSignal = (signal: string | undefined) =>
  signal === undefined ||
  signal === "" ||
  TERMINATING.has(Str.toUpperCase(signal).replace(/^SIG/u, ""));

const exitCodeOf = (attribute: string | undefined): number | null => {
  const code = attribute === undefined || attribute === "" ? Number.NaN : Number(attribute);
  return Number.isInteger(code) ? code : null;
};

export const evidenceOf = (event: {
  readonly containerId: string;
  readonly action: string;
  readonly timeNano: bigint;
  readonly attributes: Readonly<Record<string, string>>;
}): Evidence | null => {
  const action = event.action;
  if (
    action !== "start" &&
    action !== "die" &&
    action !== "kill" &&
    action !== "stop" &&
    action !== "oom" &&
    action !== "destroy"
  ) {
    return null;
  }
  return {
    containerId: event.containerId,
    action,
    at: event.timeNano,
    exitCode: action === "die" ? exitCodeOf(event.attributes["exitCode"]) : null,
    terminating:
      action === "stop" || (action === "kill" && isTerminatingSignal(event.attributes["signal"])),
  };
};

export const noted = (memory: Memory, evidence: Evidence): Memory => ({
  ...memory,
  events: Arr.takeRight([...memory.events, evidence], EVIDENCE_KEPT),
});

export const judged = (memory: Memory, containerId: string, endedAt: bigint | null): Memory => ({
  ...memory,
  events:
    endedAt === null
      ? memory.events
      : Arr.filter(
          memory.events,
          (event) => event.containerId !== containerId || event.at > endedAt,
        ),
  runSeen: null,
  exitSeenAt: null,
  oom: null,
  slot: "none",
  readyWithinMs: null,
  readyBy: null,
  readyLate: false,
  probedAt: null,
  probeSeq: null,
  healthy: false,
});

export const dieOf = (memory: Memory, containerId: string, startedAt: bigint) =>
  Arr.findFirst(
    memory.events,
    (event) => event.containerId === containerId && event.action === "die" && event.at >= startedAt,
  );

export const sawWithin = (
  memory: Memory,
  containerId: string,
  from: bigint,
  to: bigint,
  matches: (event: Evidence) => boolean,
) =>
  Arr.some(
    memory.events,
    (event) =>
      event.containerId === containerId && event.at >= from && event.at <= to && matches(event),
  );

export const oomSampled = (
  memory: Memory,
  sample: { readonly containerId: string; readonly generation: number; readonly oomKill: number },
): Memory => {
  const same =
    memory.oom !== null &&
    memory.oom.containerId === sample.containerId &&
    memory.oom.generation === sample.generation;
  return {
    ...memory,
    oom: same
      ? { ...memory.oom, latest: Math.max(memory.oom.latest, sample.oomKill) }
      : { ...sample, baseline: sample.oomKill, latest: sample.oomKill },
  };
};

export const oomCounted = (memory: Memory, containerId: string, generation: number) =>
  memory.oom !== null &&
  memory.oom.containerId === containerId &&
  memory.oom.generation === generation &&
  memory.oom.latest > memory.oom.baseline;

const isRun = (seen: RunSeen | null, containerId: string, startedAt: bigint) =>
  seen !== null && seen.containerId === containerId && seen.startedAt === startedAt;

export const seen = (memory: Memory, containerId: string, startedAt: bigint, now: number): Memory =>
  isRun(memory.runSeen, containerId, startedAt)
    ? memory
    : { ...memory, runSeen: { containerId, startedAt, at: now } };

export const ran = (memory: Memory): Memory => ({
  ...memory,
  retries: 0,
  due: null,
  waitingSince: null,
  drift: null,
  startAnyway: null,
  manual: false,
  admitted: false,
});

/**
 * Somebody asked for the unit's start. It takes no start slot, so one the node's own start of the
 * unit waited for or held goes back to the queue.
 */
export const admitted = (memory: Memory): Memory => ({
  ...ran(memory),
  crashes: [],
  streak: 0,
  manual: true,
  slot: "none",
  readyWithinMs: null,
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
  const healthy = lasted >= POLICY.healthyRunMs;
  const earlier = healthy
    ? []
    : Arr.filter(memory.crashes, (at) => at > now - POLICY.crashWindowMs);
  const crashes = [...earlier, now];
  const streak = healthy ? 1 : memory.streak + 1;
  const halts = crashes.length >= POLICY.haltAfter;
  const delay = Math.min(POLICY.backoffBaseMs * 2 ** (streak - 1), POLICY.backoffMaxMs);
  return { memory: { ...memory, crashes, streak, due: halts ? null : now + delay }, halts };
};

export const quietlyEnded = (memory: Memory, unknown: boolean): Memory =>
  unknown ? { ...memory, crashes: [], streak: 0, due: null } : { ...memory, due: null };

export const startFailed = (memory: Memory, now: number): Memory => {
  const retries = memory.retries + 1;
  const delay = Math.min(POLICY.retryBaseMs * 2 ** (retries - 1), POLICY.retryMaxMs);
  return {
    ...idle(memory),
    retries,
    due: now + delay,
    waitingSince: null,
    manual: false,
    admitted: false,
  };
};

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
