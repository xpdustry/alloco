/**
 * One reconciler pass over one unit, as a pure function: from its SQLite rows, its container and
 * what the reconciler remembers, to what to record, at most one engine action and the next pass.
 *
 * The inspected container is the source of truth for what runs. A run is one start of a container,
 * identified by its start time. Engine events only wake a pass: containerd can send them late,
 * twice or never.
 */
import type { Events, Ids } from "@alloco/contract";
import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Arr from "effect/Array";

import {
  ENDED_CAUSE,
  HALTED_CAUSE,
  QUEUED_CAUSE,
  RECOVERING_CAUSE,
  WAITING_CAUSE,
} from "./Causes.ts";
import { POLICY } from "./Restart.ts";
import * as Supervision from "./Supervision.ts";

/** Why a run ended. Only `crash` and `after OOM` count toward a halt. */
export type RunCause =
  | "crash"
  | "after OOM"
  | "planned stop"
  | "manual stop"
  | "engine restart"
  | "unknown";

export const isCrash = (cause: RunCause | null | undefined) =>
  cause === "crash" || cause === "after OOM";

export interface ProbeAnswer {
  readonly ok: boolean;
  readonly detail: string;
}

/** The run SQLite has open. */
export interface OpenRun {
  readonly runId: Ids.RunId;
  readonly containerId: string;
  readonly generation: number;
  /** In nanoseconds. */
  readonly engineStartedAt: bigint;
  readonly startedAt: number;
  readonly readyAt: number | null;
  readonly probe: ProbeAnswer | null;
  /** When its readiness wait ends, in epoch milliseconds. */
  readonly readyBy: number | null;
  /** Since when alloco held it paused, until a pass sees it run again. */
  readonly pausedAt: number | null;
}

/** `running` is ready at once, `docker` by the image's HEALTHCHECK, `probe` by a check we run. */
export interface Readiness {
  readonly kind: "running" | "docker" | "probe";
  readonly intervalMs: number;
  readonly timeoutMs: number;
}

/**
 * A unit this one starts after that is not ready. One that is `starting` is given up on at its own
 * deadline, an `idle` one after our own wait, and one that is itself `queued` never.
 */
export type Blocker =
  | { readonly _tag: "starting"; readonly unitId: Ids.UnitId; readonly readyBy: number }
  | { readonly _tag: "queued" | "idle"; readonly unitId: Ids.UnitId };

export interface Rows {
  readonly unitId: Ids.UnitId;
  readonly wanted: "running" | "stopped";
  readonly state: Events.UnitState;
  readonly cause: string | null;
  readonly openRun: OpenRun | null;
  readonly lastRun: { readonly exitedAt: number; readonly cause: RunCause | null } | null;
  readonly generation: number;
  /** A recorded stop of the open run that has not finished yet. */
  readonly intent: {
    readonly containerId: string;
    readonly reason: string;
    readonly at: number;
  } | null;
  /** Only the operation that holds the unit may start, stop or unpause it. */
  readonly held: boolean;
  /** Of the process the container runs. */
  readonly readiness: Readiness;
  /** Of the saved process, which a start that creates the container runs. */
  readonly savedReadiness: Readiness;
  readonly blockers: ReadonlyArray<Blocker>;
  readonly dependencyWaitMs: number;
  /** The saved configuration differs from the container's. */
  readonly configPending: boolean;
}

/** The container that has the unit's name. */
export interface ObservedContainer {
  /** It binds a managed file from a directory alloco no longer uses. */
  readonly staleManagedBind?: boolean;
  readonly containerId: string;
  /** `true` for a paused container too. */
  readonly running: boolean;
  readonly paused: boolean;
  /** In nanoseconds. */
  readonly startedAt: bigint | null;
  readonly finishedAt: bigint | null;
  readonly exitCode: number | null;
  readonly oomKilled: boolean;
  /** The host rebooted since it started. */
  readonly rebooted: boolean;
  /** `null` for an image without a `HEALTHCHECK`. */
  readonly health: string | null;
}

export interface Node {
  /** The engine came back and its volumes are not all recorded yet: a missing one may not be lost. */
  readonly recovering: boolean;
  /** The unit has a start slot, or one is free. */
  readonly slot: boolean;
  /** When the next slot frees at the latest. */
  readonly slotFreeAt: number | null;
}

export interface Now {
  /** Epoch milliseconds. */
  readonly wall: number;
  /** Monotonic milliseconds. */
  readonly mono: number;
}

export interface Closing {
  readonly runId: Ids.RunId;
  readonly containerId: string;
  readonly exitedAt: number;
  readonly exitCode: number | null;
  readonly oomKilled: boolean;
  readonly cause: RunCause;
}

/** A running container without an open run, to record as one. */
interface Adopting {
  readonly containerId: string;
  readonly engineStartedAt: bigint;
  readonly generation: number;
  readonly ready: boolean;
  readonly readyBy: number | null;
}

type Action =
  | { readonly _tag: "none" | "probe" }
  | { readonly _tag: "stop" | "unpause"; readonly containerId: string }
  /** `reuse`: a crash restart keeps its container. `applies`: one that takes saved changes. */
  | { readonly _tag: "start"; readonly reuse: boolean; readonly applies: boolean };

interface Changes {
  readonly close: Closing | null;
  readonly adopt: Adopting | null;
  /** `null` if it matches what is recorded. */
  readonly state: { readonly state: Events.UnitState; readonly cause: string | null } | null;
  readonly closeIntent: boolean;
  readonly action: Action;
  /** The dependencies this start stopped waiting for. */
  readonly waitedOutFor: ReadonlyArray<Ids.UnitId>;
  readonly ready: boolean;
  /** A readiness answer read by this pass. */
  readonly probe: ProbeAnswer | null;
  readonly readyLate: boolean;
  /** When the readiness wait of a run that alloco had paused ends now, in epoch milliseconds. */
  readonly resumedBy: number | null;
  /** The run has now lasted `healthyRunMs`. */
  readonly healthy: boolean;
  /** Whether the unit takes a start slot, keeps the one it may have, or gives it back. */
  readonly slot: "take" | "keep" | "free";
  /** In monotonic milliseconds. */
  readonly wakeAt: number | null;
  readonly memory: Supervision.Memory;
}

export type Row = (typeof Reconciler.rules)[number];
export interface Plan extends Changes {
  readonly row: Row;
}

/** Nothing to record and no engine action. What a probe finds is recorded after it answers. */
export const isQuiet = (plan: Plan) =>
  plan.close === null &&
  plan.adopt === null &&
  plan.state === null &&
  !plan.closeIntent &&
  !plan.ready &&
  plan.probe === null &&
  !plan.readyLate &&
  plan.resumedBy === null &&
  plan.waitedOutFor.length === 0 &&
  (plan.action._tag === "none" || plan.action._tag === "probe");

const millisOf = (nanos: bigint) => Number(nanos / 1_000_000n);

/**
 * Why a run ended. containerd keeps an ended task until the container's next start, unless the host
 * or containerd restarts. A run that ended before its stop was recorded ended by itself.
 */
const judge = (
  run: OpenRun,
  seen: ObservedContainer | null,
  intent: Rows["intent"],
  now: Now,
): Closing => {
  const same = seen?.containerId === run.containerId ? seen : null;
  const ended = same?.startedAt === run.engineStartedAt ? same : null;
  const finishedAt = ended?.finishedAt ?? null;
  // Started again since: this run had ended by then.
  const endedBy = finishedAt ?? (ended === null ? (same?.startedAt ?? null) : null);
  const byItself = finishedAt !== null && intent !== null && millisOf(finishedAt) < intent.at;
  const cause = (): RunCause => {
    if (intent?.containerId === run.containerId && !byItself) return "planned stop";
    if (ended?.rebooted === true) return "engine restart";
    if (ended === null || finishedAt === null) return "unknown";
    return ended.oomKilled ? "after OOM" : "crash";
  };
  return {
    runId: run.runId,
    containerId: run.containerId,
    cause: cause(),
    exitedAt: Math.max(run.startedAt, endedBy === null ? now.wall : millisOf(endedBy)),
    exitCode: finishedAt === null ? null : (ended?.exitCode ?? null),
    oomKilled: ended?.oomKilled ?? false,
  };
};

/** The unit once a run that ended is closed. */
interface After extends Pick<Rows, "state" | "cause" | "lastRun"> {
  readonly close: Closing | null;
  readonly memory: Supervision.Memory;
}

const afterEnd = (
  rows: Rows,
  run: OpenRun,
  close: Closing,
  memory: Supervision.Memory,
  now: Now,
): After => {
  if (!isCrash(close.cause)) {
    const planned = close.cause === "planned stop" && rows.intent !== null;
    return {
      close,
      lastRun: close,
      state: "stopped",
      cause: planned ? rows.intent.reason : ENDED_CAUSE[close.cause],
      memory: Supervision.quietlyEnded(memory, close.cause === "unknown"),
    };
  }
  const lastedMs = close.exitedAt - run.startedAt;
  const ended = { containerId: run.containerId, startedAt: run.engineStartedAt, lastedMs };
  const crashed = Supervision.crashed(memory, ended, now.mono);
  const halts = crashed.restart._tag === "halt";
  const restarts = rows.wanted === "running" && !rows.held;
  return {
    close,
    lastRun: close,
    state: halts ? "halted" : restarts ? "starting" : "stopped",
    cause: halts ? HALTED_CAUSE : ENDED_CAUSE[close.cause],
    memory: crashed,
  };
};

interface Pass {
  readonly rows: Rows;
  readonly seen: ObservedContainer | null;
  readonly node: Node;
  readonly now: Now;
  readonly after: After;
  /** The running or paused container. */
  readonly running: ObservedContainer | null;
  /** The open run, if that is what runs. */
  readonly run: OpenRun | null;
}

const NOTHING = { _tag: "none" } as const;

const earliest = (...times: ReadonlyArray<number | null>) => {
  const known = Arr.filter(times, (at): at is number => at !== null);
  return known.length === 0 ? null : Math.min(...known);
};

const changed = (rows: Rows, state: Events.UnitState, cause: string | null) =>
  state === rows.state && cause === rows.cause ? null : { state, cause };

export const healthAnswer = (health: string | null): ProbeAnswer =>
  health === null
    ? { ok: false, detail: "The image has no HEALTHCHECK." }
    : { ok: health === "healthy", detail: `The image's HEALTHCHECK reports ${health}.` };

/** How often a run whose readiness wait ran out is still checked. */
const LATE_PROBE_MS = 30_000;

/** Checks a run that is not ready yet, and gives its slot back once its wait ran out. */
const awaitingReady = (
  { now, rows: { readiness } }: Pass,
  run: OpenRun,
  memory: Supervision.Memory,
  lastsAt: number | null,
): Partial<Changes> => {
  const { mono, wall } = now;
  // A run from before this process started goes by the deadline its row recorded.
  // One that alloco had paused goes on with what was left as the pause began.
  const resumed = run.pausedAt !== null;
  const left = run.readyBy === null ? readiness.timeoutMs : run.readyBy - (run.pausedAt ?? wall);
  const readyBy = (resumed ? null : memory.readyBy) ?? mono + left;
  const late = mono >= readyBy;
  const every = late ? Math.max(readiness.intervalMs, LATE_PROBE_MS) : readiness.intervalMs;
  const due = memory.probedAt === null || mono - memory.probedAt >= every;
  const probedAt = due ? mono : (memory.probedAt ?? mono);
  return {
    readyLate: late && !memory.readyLate,
    resumedBy: resumed ? wall + left : null,
    slot: late ? "free" : "keep",
    action: due && readiness.kind === "probe" ? { _tag: "probe" } : NOTHING,
    wakeAt: earliest(probedAt + every, late ? null : readyBy, lastsAt),
    memory: { ...memory, readyBy, readyLate: late, probedAt },
  };
};

/**
 * What a recorded run's readiness adds to a pass. It orders starts and does not watch health: a run
 * that was ready once is never checked again.
 */
const readying = (
  pass: Pass,
  run: OpenRun,
  running: ObservedContainer,
  seen: Supervision.Memory,
): Partial<Changes> => {
  const { mono } = pass.now;
  const { readiness } = pass.rows;
  const lastsAt =
    seen.healthy || seen.runSeen === null ? null : seen.runSeen.at + POLICY.healthyRunMs;
  const healthy = lastsAt !== null && lastsAt <= mono;
  const base = { ...seen, healthy: seen.healthy || healthy };
  const lasting = { healthy, wakeAt: healthy ? null : lastsAt };
  const settled = { ...lasting, memory: { ...base, probedAt: null, probeSeq: null } };
  if (run.readyAt !== null) return settled;
  if (running.paused) return { slot: "keep", memory: base };
  if (readiness.kind === "running") return { ready: true, ...settled };
  const answer = readiness.kind === "docker" ? healthAnswer(running.health) : null;
  const probe = answer === null || answer.detail === run.probe?.detail ? null : answer;
  if (answer?.ok === true) return { ready: true, probe, ...settled };
  return { healthy, probe, ...awaitingReady(pass, run, base, lasting.wakeAt) };
};

/** A halted unit whose container alloco stops stays halted. */
const stoppingAs = ({ rows, after }: Pass, state: "stopping" | "stopped", reason: string) => {
  if (rows.state === "halted") return null;
  return rows.wanted === "running" && after.state === "halted"
    ? changed(rows, after.state, after.cause)
    : changed(rows, state, reason);
};

const driftStop = (running: ObservedContainer): Partial<Changes> => ({
  action: { _tag: "stop", containerId: running.containerId },
});

const adopt = (pass: Pass, running: ObservedContainer): Partial<Changes> => {
  const { mono, wall } = pass.now;
  const { kind, timeoutMs } = pass.rows.readiness;
  const { containerId } = running;
  const engineStartedAt = running.startedAt ?? 0n;
  const ready = kind === "running";
  const ran = Supervision.idle(Supervision.ran(pass.after.memory));
  return {
    adopt: {
      containerId,
      engineStartedAt,
      generation: pass.rows.generation + 1,
      ready,
      readyBy: ready ? null : wall + timeoutMs,
    },
    state: changed(pass.rows, "running", null),
    wakeAt: ready ? null : mono,
    memory: {
      ...Supervision.seen(ran, containerId, engineStartedAt, mono),
      readyBy: ready ? null : mono + timeoutMs,
    },
  };
};

/** Where a start stands with the units it starts after. */
const waitOf = (pass: Pass) => {
  const { blockers, dependencyWaitMs } = pass.rows;
  const { mono } = pass.now;
  const idle = Arr.some(blockers, (blocker) => blocker._tag === "idle");
  const since = idle ? (pass.after.memory.waitingSince ?? mono) : null;
  const deadlineOf = (blocker: Blocker) => {
    if (blocker._tag === "starting") return blocker.readyBy;
    return blocker._tag === "idle" && since !== null ? since + dependencyWaitMs : null;
  };
  const isLate = (blocker: Blocker) => (deadlineOf(blocker) ?? Infinity) <= mono;
  const pending = Arr.filter(blockers, (blocker) => !isLate(blocker));
  return {
    blocked: pending.length > 0,
    wakeAt: earliest(...Arr.map(pending, deadlineOf)),
    since,
    gaveUpOn: Arr.map(Arr.filter(blockers, isLate), (blocker) => blocker.unitId),
  };
};

const start = (pass: Pass): Partial<Changes> => {
  const { after, rows, now, seen } = pass;
  const { startAnyway, manual, restart } = after.memory;
  const again = isCrash(after.lastRun?.cause) && restart.streak > 0;
  const reuse = again && !rows.configPending && seen?.staleManagedBind !== true;
  const { timeoutMs } = reuse ? rows.readiness : rows.savedReadiness;
  return {
    state: changed(rows, "starting", after.state === "starting" ? after.cause : null),
    action: { _tag: "start", reuse, applies: again && !reuse && rows.configPending },
    waitedOutFor: startAnyway ? [] : waitOf(pass).gaveUpOn,
    slot: manual !== null || startAnyway ? "free" : "take",
    memory: Supervision.starting(after.memory, now.mono, timeoutMs),
  };
};

export const Reconciler = Machine.reconcile({
  id: "UnitReconciler",
  rules: [
    [
      "stopIntent",
      ({ rows, running, ...pass }: Pass) =>
        rows.intent === null || running === null
          ? null
          : {
              state: stoppingAs({ rows, running, ...pass }, "stopping", rows.intent.reason),
              action: rows.held
                ? NOTHING
                : { _tag: "stop" as const, containerId: running.containerId },
            },
    ],
    // A unit still wanted running (a restart the node died in) starts on the next pass.
    [
      "stopEnded",
      (pass) =>
        pass.rows.intent === null
          ? null
          : {
              state: stoppingAs(pass, "stopped", pass.rows.intent.reason),
              closeIntent: true,
              wakeAt: pass.rows.wanted === "running" ? pass.now.mono : null,
            },
    ],
    [
      "held",
      (pass) => {
        if (!pass.rows.held) return null;
        if (pass.running === null) return {};
        if (pass.run === null) return adopt(pass, pass.running);
        return {
          state: changed(pass.rows, "running", null),
          ...readying(pass, pass.run, pass.running, pass.after.memory),
        };
      },
    ],
    [
      "runningWhileStopped",
      (pass) =>
        pass.rows.wanted === "stopped" && pass.running !== null ? driftStop(pass.running) : null,
    ],
    [
      "stopped",
      ({ rows, after }) => {
        if (rows.wanted !== "stopped") return null;
        if (after.state === "new") return {};
        const cause = after.state === "stopped" ? after.cause : ENDED_CAUSE["planned stop"];
        return { state: changed(rows, "stopped", cause) };
      },
    ],
    [
      "halted",
      (pass) => {
        if (pass.after.state !== "halted") return null;
        return pass.running === null ? {} : driftStop(pass.running);
      },
    ],
    // By hand, or a host suspend. An operation's own pause matches `held` first.
    [
      "paused",
      ({ running }) =>
        running?.paused === true
          ? {
              slot: "keep" as const,
              action: { _tag: "unpause" as const, containerId: running.containerId },
            }
          : null,
    ],
    [
      "adopt",
      (pass) => (pass.running === null || pass.run !== null ? null : adopt(pass, pass.running)),
    ],
    [
      "steady",
      (pass) => {
        const { run, running, after, now } = pass;
        if (running === null || run === null) return null;
        const { containerId, engineStartedAt } = run;
        const seen = Supervision.seen(after.memory, containerId, engineStartedAt, now.mono);
        return {
          state: changed(pass.rows, "running", null),
          ...readying(pass, run, running, seen),
        };
      },
    ],
    [
      "backingOff",
      ({ after, now }) => {
        const { due } = after.memory.restart;
        return due !== null && due > now.mono ? { wakeAt: due } : null;
      },
    ],
    // The engine watcher wakes every unit once the engine is ready.
    [
      "recovering",
      ({ node, rows }) =>
        node.recovering ? { state: changed(rows, "waiting", RECOVERING_CAUSE) } : null,
    ],
    [
      "waitingOnDependencies",
      (pass) => {
        if (pass.after.memory.startAnyway) return null;
        const { blocked, since, wakeAt } = waitOf(pass);
        if (!blocked) return null;
        return {
          state: changed(pass.rows, "waiting", WAITING_CAUSE),
          memory: { ...pass.after.memory, waitingSince: since },
          wakeAt,
        };
      },
    ],
    // An automatic start needs one of the node's start slots; one somebody asked for does not.
    [
      "queued",
      (pass) => {
        const { memory } = pass.after;
        if (memory.manual !== null || memory.startAnyway || pass.node.slot) return null;
        return {
          state: changed(pass.rows, "waiting", QUEUED_CAUSE),
          memory: { ...memory, waitingSince: waitOf(pass).since },
          wakeAt: pass.node.slotFreeAt,
        };
      },
    ],
  ],
  otherwise: ["start", start],
});

/** The plan leaves a unit wanted running short of its start. */
export const awaitsStart = (plan: Plan) =>
  plan.row === "recovering" || plan.row === "waitingOnDependencies" || plan.row === "queued";

/** Runs one pass: closes the run that ended, if any, then the first matching rule decides. */
export const decide = (
  rows: Rows,
  seen: ObservedContainer | null,
  node: Node,
  memory: Supervision.Memory,
  now: Now,
): Plan => {
  const running = seen?.running === true ? seen : null;
  const open = rows.openRun;
  const run =
    running?.containerId === open?.containerId && running?.startedAt === open?.engineStartedAt
      ? open
      : null;
  const after =
    open === null || run !== null
      ? { close: null, state: rows.state, cause: rows.cause, lastRun: rows.lastRun, memory }
      : afterEnd(rows, open, judge(open, seen, rows.intent, now), memory, now);
  const kept = running === null ? Supervision.idle(after.memory) : after.memory;
  const { rule, value } = Reconciler.decide({
    rows,
    seen,
    node,
    now,
    after: { ...after, memory: kept },
    running,
    run,
  });
  const plan: Plan = {
    row: rule,
    close: after.close,
    adopt: null,
    state: changed(rows, after.state, after.cause),
    closeIntent: false,
    action: NOTHING,
    waitedOutFor: [],
    ready: false,
    probe: null,
    readyLate: false,
    resumedBy: null,
    healthy: false,
    slot: "free",
    wakeAt: null,
    memory: kept,
    ...value,
  };
  // A start somebody asked for is used up once the unit runs.
  return running === null ? plan : { ...plan, memory: { ...plan.memory, manual: null } };
};
