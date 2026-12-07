/**
 * Pure in-memory supervision state for a unit between reconciler passes (crashes, backoff timers,
 * drift episodes, and buffered Docker events).
 *
 * Losing this state on process restart resets backoff and halt counts but never loses a run:
 * Docker and SQLite hold all authoritative state. Timestamps are monotonic ms unless specified as
 * nanoseconds.
 */
import * as Arr from "effect/Array";
import * as Str from "effect/String";

export interface Policy {
  readonly crashWindowMs: number;
  readonly haltAfter: number;
  readonly backoffBaseMs: number;
  readonly backoffMaxMs: number;
  /** Run duration after which the crash streak resets. */
  readonly healthyRunMs: number;
  readonly retryBaseMs: number;
  readonly retryMaxMs: number;
  /** Window within which repeated drift stops escalate backoff as one episode. */
  readonly driftEpisodeMs: number;
  readonly driftMaxMs: number;
  /**
   * Crash-restart strategy when saved config differs from the container: `"reuse"` restarts the
   * existing container as-is; `"fresh"` recreates it from the desired spec.
   */
  readonly crashRestartWithPendingConfig: "reuse" | "fresh";
}

export const POLICY: Policy = {
  crashWindowMs: 10 * 60_000,
  haltAfter: 3,
  backoffBaseMs: 1000,
  backoffMaxMs: 60_000,
  healthyRunMs: 10 * 60_000,
  retryBaseMs: 30_000,
  retryMaxMs: 30 * 60_000,
  driftEpisodeMs: 10 * 60_000,
  driftMaxMs: 60_000,
  crashRestartWithPendingConfig: "fresh",
};

export interface Evidence {
  readonly containerId: string;
  readonly action: "start" | "die" | "kill" | "stop" | "oom" | "destroy";
  /** Docker `timeNano`. */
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
};

/** Bounds buffered Docker events per unit (covers several `kill`/`stop`/`die`/`start` bursts). */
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
});

export const admitted = (memory: Memory): Memory => ({
  ...ran(memory),
  crashes: [],
  streak: 0,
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
  policy: Policy = POLICY,
): Crash => {
  const lasted =
    memory.runSeen !== null && isRun(memory.runSeen, run.containerId, run.startedAt)
      ? now - memory.runSeen.at
      : run.lastedMs;
  const healthy = lasted >= policy.healthyRunMs;
  const earlier = healthy
    ? []
    : Arr.filter(memory.crashes, (at) => at > now - policy.crashWindowMs);
  const crashes = [...earlier, now];
  const streak = healthy ? 1 : memory.streak + 1;
  const halts = crashes.length >= policy.haltAfter;
  const delay = Math.min(policy.backoffBaseMs * 2 ** (streak - 1), policy.backoffMaxMs);
  return { memory: { ...memory, crashes, streak, due: halts ? null : now + delay }, halts };
};

export const quietlyEnded = (memory: Memory, unknown: boolean): Memory =>
  unknown ? { ...memory, crashes: [], streak: 0, due: null } : { ...memory, due: null };

export const startFailed = (memory: Memory, now: number, policy: Policy = POLICY): Memory => {
  const retries = memory.retries + 1;
  const delay = Math.min(policy.retryBaseMs * 2 ** (retries - 1), policy.retryMaxMs);
  return { ...memory, retries, due: now + delay, waitingSince: null };
};

/**
 * Rate-limits stops of externally started containers so an external restart loop cannot spin the
 * reconciler. Returns a future `stopAt` without mutating memory while throttled.
 */
export const drifting = (memory: Memory, now: number, policy: Policy = POLICY) => {
  const previous = memory.drift;
  const episode = previous !== null && now - previous.lastAt < policy.driftEpisodeMs;
  const count = episode ? previous.count + 1 : 1;
  const delayMs = count <= 1 ? 0 : Math.min(1000 * 2 ** (count - 2), policy.driftMaxMs);
  const stopAt = episode ? previous.lastAt + delayMs : now;
  return {
    /** True on the first stop of an episode so History logs one entry per episode. */
    first: !episode,
    stopAt,
    memory: stopAt > now ? memory : { ...memory, drift: { count, lastAt: now } },
  };
};
