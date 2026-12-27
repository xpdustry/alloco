/**
 * One reconciler pass over one unit, as a pure function. Input: the unit's SQLite rows, the
 * current state of its container, and the in-memory supervision state. Output: what to
 * record, at most one engine action, and when to run the next pass.
 *
 * The inspected container is the source of truth for what is running. A run is one start of a container,
 * identified by its start time. Engine events decide nothing, as containerd can send them late,
 * twice or never: they only wake a pass.
 */
import type { Events, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";

import {
  ENDED_CAUSE,
  HALTED_CAUSE,
  QUEUED_CAUSE,
  RECOVERING_CAUSE,
  WAITING_CAUSE,
} from "./Causes.ts";
import { free, released, StartSlot } from "./StartSlot.ts";
import * as Supervision from "./Supervision.ts";

/** Why a run ended. Only `crash` and `after OOM` count toward a halt. */
export type RunCause =
  | "crash"
  | "after OOM"
  | "planned stop"
  | "manual stop"
  | "engine restart"
  | "unknown";

const isCounted = (cause: RunCause) => cause === "crash" || cause === "after OOM";

/** The run SQLite currently has open (not yet exited). */
export interface OpenRun {
  readonly runId: Ids.RunId;
  readonly containerId: string;
  readonly generation: number;
  /** When the container started, in nanoseconds. */
  readonly engineStartedAt: bigint;
  /** Epoch milliseconds. */
  readonly startedAt: number;
  /** When the run passed its readiness check, in epoch milliseconds; `null` until it does. */
  readonly readyAt: number | null;
  /** The readiness check's last recorded answer. */
  readonly probe: ProbeAnswer | null;
  /**
   * When its readiness wait runs out, in epoch milliseconds, as recorded when it opened; `null`
   * for a run that was ready as it opened.
   */
  readonly readyBy: number | null;
}

export interface ProbeAnswer {
  readonly ok: boolean;
  readonly detail: string;
}

/**
 * How the unit's runs show they are ready: `running` as soon as the container runs, `docker` once
 * the image's `HEALTHCHECK` reports healthy, `probe` once a check the reconciler
 * runs after the pass answers.
 */
export interface Readiness {
  readonly kind: "running" | "docker" | "probe";
  readonly intervalMs: number;
  /**
   * How long after its start gets its turn a run may take to become ready. It sets a start's
   * deadline once, as it gets its turn: a later change does not move it.
   */
  readonly timeoutMs: number;
}

/** A unit this one starts after that is not ready, and what its wait is timed by. */
export type Blocker =
  /** Its start has its turn: it is given up on at `readyBy` (monotonic ms). */
  | { readonly _tag: "starting"; readonly unitId: Ids.UnitId; readonly readyBy: number }
  /**
   * It waits for its own dependencies or for a start slot, or an operation holds it paused: no
   * clock runs meanwhile.
   */
  | { readonly _tag: "queued"; readonly unitId: Ids.UnitId }
  /** It is not starting at all, so this unit's own wait is timed. */
  | { readonly _tag: "idle"; readonly unitId: Ids.UnitId };

/** The unit's latest closed run. */
export interface ClosedRun {
  readonly exitedAt: number;
  readonly cause: RunCause | null;
}

/** The unit's SQLite state, read by a pass in one transaction. */
export interface Rows {
  readonly unitId: Ids.UnitId;
  readonly wanted: "running" | "stopped";
  readonly state: Events.UnitState;
  readonly cause: string | null;
  readonly openRun: OpenRun | null;
  readonly lastRun: ClosedRun | null;
  /** The highest run generation the unit has reached. */
  readonly generation: number;
  /** A stop of the open run that alloco recorded, `at` epoch milliseconds, but has not finished yet. */
  readonly intent: {
    readonly containerId: string;
    readonly reason: string;
    readonly at: number;
  } | null;
  /** An operation holds the unit, so only that operation may start, stop or unpause it. */
  readonly held: boolean;
  /** How the applied process's runs are checked: what a running or a reused container runs. */
  readonly readiness: Readiness;
  /**
   * How the saved process's runs are checked: what a start that creates the container runs.
   * `readiness` itself while nothing saved waits to be applied.
   */
  readonly savedReadiness: Readiness;
  /** The units this one starts after that are not ready; empty once all are. */
  readonly blockers: ReadonlyArray<Blocker>;
  /** How long a start waits on a dependency that is not starting. */
  readonly dependencyWaitMs: number;
  /** The saved configuration differs from the container's, so a restart is needed to apply it. */
  readonly configPending: boolean;
}

/** The container that currently has the unit's name. */
export interface ObservedContainer {
  readonly staleManagedBind?: boolean;
  readonly containerId: string;
  /** `true` for a paused container too. */
  readonly running: boolean;
  readonly paused: boolean;
  /** In nanoseconds; `null` before the first start or end. */
  readonly startedAt: bigint | null;
  /** `null` while it runs, and when the engine no longer knows how it ended. */
  readonly finishedAt: bigint | null;
  readonly exitCode: number | null;
  readonly oomKilled: boolean;
  /** The host rebooted since it started. */
  readonly rebooted: boolean;
  /** `null` for an image without a `HEALTHCHECK`. */
  readonly health: string | null;
}

export interface Engine {
  /**
   * The engine is not ready: alloco has not finished recording its volumes again since it came
   * back, so a volume it lacks may not be lost.
   */
  readonly recovering: boolean;
}

export interface Now {
  /** Epoch milliseconds. */
  readonly wall: number;
  /** Monotonic milliseconds. */
  readonly mono: number;
}

/** The rules `judge` tries, in order. Each closed run records the rule that named its cause. */
export type Rule = "planned" | "oom" | "crash" | "engineRestart" | "lost";

/** A run that has ended and must be closed in SQLite. */
export interface Closing {
  readonly runId: Ids.RunId;
  readonly containerId: string;
  /** Epoch milliseconds. */
  readonly exitedAt: number;
  readonly exitCode: number | null;
  /** The kernel killed a process of this run for memory, whatever ended the run. */
  readonly oomKilled: boolean;
  readonly cause: RunCause;
  readonly rule: Rule;
}

/** A running container that SQLite has no open run for, to record as a new run. */
export interface Adopting {
  readonly containerId: string;
  readonly engineStartedAt: bigint;
  readonly generation: number;
  /** The run is ready as adopted: its readiness asks only that it runs. */
  readonly ready: boolean;
  /** When its readiness wait runs out, in epoch milliseconds; `null` for a ready one. */
  readonly readyBy: number | null;
}

export type Action =
  | { readonly _tag: "none" }
  /** A normal stop: a game saves first, then SIGTERM, then SIGKILL after the grace period. */
  | { readonly _tag: "stop"; readonly containerId: string }
  /**
   * `reuse`: a crash restart that reuses the existing container. Otherwise the start creates the
   * container from the desired spec.
   * `applies`: a crash restart that recreates the container to apply pending saved changes.
   */
  | { readonly _tag: "start"; readonly reuse: boolean; readonly applies: boolean }
  | { readonly _tag: "unpause"; readonly containerId: string }
  /** Checks whether the unready run answers yet: no engine call, and nothing recorded by the pass. */
  | { readonly _tag: "probe" };

/** The decision table's rows, in the order a pass tries them. The first match wins. */
const ROWS = [
  "stopIntent",
  "stopEnded",
  "held",
  "runningWhileStopped",
  "stopped",
  "halted",
  "paused",
  "adopt",
  "steady",
  "backingOff",
  "recovering",
  "waitingOnDependencies",
  "queued",
  "start",
] as const;
export type Row = (typeof ROWS)[number];

export interface Plan {
  readonly row: Row;
  readonly close: Closing | null;
  readonly adopt: Adopting | null;
  /** The state to record; `null` if it matches what is already recorded. */
  readonly state: { readonly state: Events.UnitState; readonly cause: string | null } | null;
  readonly closeIntent: boolean;
  /** This stop is the first in a drift episode (a container alloco did not start). */
  readonly drift: boolean;
  readonly action: Action;
  /** A person asked to start this unit without waiting for its dependencies. */
  readonly startAnyway: boolean;
  /** The dependencies this start stopped waiting for: none was ready in time. */
  readonly waitedOutFor: ReadonlyArray<Ids.UnitId>;
  /** The run passed its readiness check as this pass saw it. */
  readonly ready: boolean;
  /** A readiness answer the pass read itself, to keep. */
  readonly probe: ProbeAnswer | null;
  /** The run's readiness wait ran out on this pass. */
  readonly readyLate: boolean;
  /** The run has now lasted `healthyRunMs`. */
  readonly healthy: boolean;
  /** When to run the next pass (monotonic ms), unless an event or a change wakes it sooner. */
  readonly wakeAt: number | null;
  readonly memory: Supervision.Memory;
}

/**
 * A plan that records nothing and takes no engine action, so the pass writes and logs nothing. A
 * probe is neither: what it finds is recorded after it answers.
 */
export const isQuiet = (plan: Plan) =>
  plan.close === null &&
  plan.adopt === null &&
  plan.state === null &&
  !plan.closeIntent &&
  !plan.ready &&
  plan.probe === null &&
  !plan.readyLate &&
  plan.waitedOutFor.length === 0 &&
  (plan.action._tag === "none" || plan.action._tag === "probe");

/** How often an unready run is checked again once its readiness wait ran out. */
const LATE_PROBE_MS = 30_000;

const millisOf = (nanos: bigint) => Number(nanos / 1_000_000n);

type Verdict = Pick<Closing, "rule" | "cause" | "exitedAt" | "exitCode" | "oomKilled">;

/**
 * Decides why a run ended, once its container no longer runs it. containerd keeps an ended task
 * until the container's next start, so how it ended is there to read whenever a pass comes. It is
 * lost when the host or containerd restarts, or when someone else deletes the task or the container.
 *
 * A run that ended before its stop was recorded ended by itself. Both times are this host's wall
 * clock. If it steps back during a stop by more than the stop has taken, the stop reads as a crash.
 * If it steps back between a crash and the stop, the crash reads as planned.
 */
const judge = (
  run: OpenRun,
  seen: ObservedContainer | null,
  intent: Rows["intent"],
  now: Now,
): Verdict => {
  const same = seen?.containerId === run.containerId ? seen : null;
  const ended = same?.startedAt === run.engineStartedAt ? same : null;
  const finishedAt = ended?.finishedAt ?? null;
  // Started again since: this run had ended by then.
  const endedBy = finishedAt ?? (ended === null ? (same?.startedAt ?? null) : null);
  const verdict = (rule: Rule, cause: RunCause): Verdict => ({
    rule,
    cause,
    exitedAt: Math.max(run.startedAt, endedBy === null ? now.wall : millisOf(endedBy)),
    exitCode: finishedAt === null ? null : (ended?.exitCode ?? null),
    oomKilled: ended?.oomKilled ?? false,
  });
  const byItself = finishedAt !== null && intent !== null && millisOf(finishedAt) < intent.at;
  if (intent?.containerId === run.containerId && !byItself) {
    return verdict("planned", "planned stop");
  }
  if (ended === null) return verdict("lost", "unknown");
  if (ended.rebooted) return verdict("engineRestart", "engine restart");
  if (finishedAt === null) return verdict("lost", "unknown");
  return ended.oomKilled ? verdict("oom", "after OOM") : verdict("crash", "crash");
};

interface After {
  readonly close: Closing | null;
  readonly state: Events.UnitState;
  readonly cause: string | null;
  readonly lastRun: ClosedRun | null;
  readonly memory: Supervision.Memory;
}

/**
 * Closes an ended run. Counted crashes back off or halt the unit; any other end leaves it stopped.
 */
const afterEnd = (
  rows: Rows,
  run: OpenRun,
  verdict: Verdict,
  memory: Supervision.Memory,
  now: Now,
): After => {
  const close: Closing = { runId: run.runId, containerId: run.containerId, ...verdict };
  const lastRun = { exitedAt: verdict.exitedAt, cause: verdict.cause };
  if (!isCounted(verdict.cause)) {
    const planned = verdict.cause === "planned stop" && rows.intent !== null;
    return {
      close,
      lastRun,
      state: "stopped",
      cause: planned ? rows.intent.reason : ENDED_CAUSE[verdict.cause],
      memory: Supervision.quietlyEnded(Supervision.judged(memory), verdict.cause === "unknown"),
    };
  }
  const lasted = { containerId: run.containerId, startedAt: run.engineStartedAt };
  const crash = Supervision.crashed(
    memory,
    { ...lasted, lastedMs: verdict.exitedAt - run.startedAt },
    now.mono,
  );
  const restarts = rows.wanted === "running" && !rows.held;
  return {
    close,
    lastRun,
    state: crash.halts ? "halted" : restarts ? "starting" : "stopped",
    cause: crash.halts ? HALTED_CAUSE : ENDED_CAUSE[verdict.cause],
    memory: Supervision.judged(crash.memory),
  };
};

interface Pass {
  readonly rows: Rows;
  readonly seen: ObservedContainer | null;
  readonly engine: Engine;
  readonly now: Now;
  readonly after: After;
  /** The running (or paused) container with the unit's name; `null` if none. */
  readonly running: ObservedContainer | null;
  /** The running container is the run SQLite has open. */
  readonly recorded: boolean;
}

const NOTHING = { _tag: "none" } as const;

const plan = (pass: Pass, row: Row, fields: Partial<Plan> = {}): Plan => ({
  row,
  close: pass.after.close,
  adopt: null,
  state: changed(pass.rows, pass.after.state, pass.after.cause),
  closeIntent: false,
  drift: false,
  action: NOTHING,
  startAnyway: false,
  waitedOutFor: [],
  ready: false,
  probe: null,
  readyLate: false,
  healthy: false,
  wakeAt: null,
  memory: pass.after.memory,
  ...fields,
});

const earliest = (...times: ReadonlyArray<number | null>) =>
  Arr.reduce<number | null, number | null>(times, null, (soonest, at) =>
    at === null ? soonest : soonest === null ? at : Math.min(soonest, at),
  );

const UNHEALTHY = "The image has no HEALTHCHECK.";

const healthAnswer = (health: string | null): ProbeAnswer =>
  health === null
    ? { ok: false, detail: UNHEALTHY }
    : { ok: health === "healthy", detail: `The image's HEALTHCHECK reports ${health}.` };

const sameAnswer = (a: ProbeAnswer | null, b: ProbeAnswer) =>
  a !== null && a.ok === b.ok && a.detail === b.detail;

/** A healthy run ends its unit's crash-loop alert: once, `healthyRunMs` after it was first seen. */
const thriving = (pass: Pass, memory: Supervision.Memory) => {
  if (memory.healthy || memory.runSeen === null) return { healthy: false, memory, at: null };
  const at = memory.runSeen.at + Supervision.POLICY.healthyRunMs;
  return at <= pass.now.mono
    ? { healthy: true, memory: { ...memory, healthy: true }, at: null }
    : { healthy: false, memory, at };
};

/**
 * What a pass over a running, recorded run adds for its readiness: the run counted ready, a check
 * to run, or the next time to look. An unready run keeps its start slot until its wait runs out.
 * Readiness is a latch on the run: one that was ready is never checked again, whatever its check
 * would answer now. It orders starts; it does not watch health.
 */
const readying = (
  pass: Pass,
  run: OpenRun,
  running: ObservedContainer,
  seen: Supervision.Memory,
): Partial<Plan> => {
  const lasting = thriving(pass, seen);
  const memory = lasting.memory;
  const settled = {
    ...memory,
    slot: released(memory.slot, pass.now.mono),
    probedAt: null,
    probeSeq: null,
  } as const;
  if (run.readyAt !== null) {
    return { memory: settled, healthy: lasting.healthy, wakeAt: lasting.at };
  }
  // Its wait goes on once `whilePaused` has moved the deadline by how long the pause took.
  if (running.paused) return { memory };
  const { readiness } = pass.rows;
  const { mono } = pass.now;
  if (readiness.kind === "running") {
    return { ready: true, memory: settled, healthy: lasting.healthy, wakeAt: lasting.at };
  }
  const answer = readiness.kind === "docker" ? healthAnswer(running.health) : null;
  const probe = answer === null || sameAnswer(run.probe, answer) ? null : answer;
  if (answer?.ok === true) {
    return { ready: true, probe, memory: settled, healthy: lasting.healthy, wakeAt: lasting.at };
  }
  const readyBy = memory.slot.readyBy ?? recoveredReadyBy(pass, run);
  const late = mono >= readyBy;
  const every = late ? Math.max(readiness.intervalMs, LATE_PROBE_MS) : readiness.intervalMs;
  const due = memory.probedAt === null || mono - memory.probedAt >= every;
  const probedAt = due ? mono : (memory.probedAt ?? mono);
  return {
    probe,
    readyLate: late && !memory.readyLate,
    healthy: lasting.healthy,
    action: due && readiness.kind === "probe" ? { _tag: "probe" } : NOTHING,
    wakeAt: earliest(probedAt + every, late ? null : readyBy, lasting.at),
    memory: {
      ...memory,
      slot: !late && memory.slot._tag === "held" ? memory.slot : free(readyBy),
      readyLate: late,
      probedAt,
    },
  };
};

/**
 * The deadline of a run this process has no memory of: the one its row recorded, on this
 * process's monotonic clock. A row without one waits from now.
 */
const recoveredReadyBy = (pass: Pass, run: OpenRun) =>
  pass.now.mono +
  (run.readyBy === null ? pass.rows.readiness.timeoutMs : run.readyBy - pass.now.wall);

const changed = (rows: Rows, state: Events.UnitState, cause: string | null) =>
  state === rows.state && cause === rows.cause ? null : { state, cause };

/**
 * A halted unit whose container alloco stops stays halted. One wanted running whose last crash came
 * just before the stop halts too.
 */
const stoppingAs = ({ rows, after }: Pass, state: "stopping" | "stopped", reason: string) => {
  if (rows.state === "halted") return null;
  return rows.wanted === "running" && after.state === "halted"
    ? changed(rows, after.state, after.cause)
    : changed(rows, state, reason);
};

/**
 * Stops a container alloco did not start, rate-limited so an outside restart loop cannot make
 * alloco spin.
 */
const driftStop = (pass: Pass, row: Row, running: ObservedContainer): Plan => {
  const pacing = Supervision.drifting(pass.after.memory, pass.now.mono);
  if (pacing.stopAt > pass.now.mono) return plan(pass, row, { wakeAt: pacing.stopAt });
  return plan(pass, row, {
    action: { _tag: "stop", containerId: running.containerId },
    drift: pacing.first,
    memory: pacing.memory,
  });
};

const adopt = (pass: Pass, row: Row, running: ObservedContainer): Plan => {
  const startedAt = running.startedAt ?? 0n;
  const { kind, timeoutMs } = pass.rows.readiness;
  const ready = kind === "running";
  const memory = Supervision.seen(
    Supervision.ran(pass.after.memory),
    running.containerId,
    startedAt,
    pass.now.mono,
  );
  return plan(pass, row, {
    adopt: {
      containerId: running.containerId,
      engineStartedAt: startedAt,
      generation: pass.rows.generation + 1,
      ready,
      readyBy: ready ? null : pass.now.wall + timeoutMs,
    },
    state: changed(pass.rows, "running", null),
    // A container found running takes no start slot; an unready one is checked by the next pass.
    wakeAt: ready ? null : pass.now.mono,
    memory: { ...Supervision.idle(memory), slot: free(ready ? null : pass.now.mono + timeoutMs) },
  });
};

interface Wait {
  /** A dependency may still become ready in time. */
  readonly blocked: boolean;
  /** When the next dependency is given up on; `null` if none is timed. */
  readonly wakeAt: number | null;
  /** Since when this unit's own wait is timed; `null` while no dependency is idle. */
  readonly since: number | null;
  readonly gaveUpOn: ReadonlyArray<Ids.UnitId>;
}

/**
 * Where a start stands with the units it starts after. A dependency that has its turn is timed
 * from that moment, one that is not starting from when this unit began to wait, and one that is
 * itself queued is not timed at all.
 */
const waitOf = (pass: Pass): Wait => {
  const { blockers, dependencyWaitMs } = pass.rows;
  const { mono } = pass.now;
  const idle = Arr.some(blockers, (blocker) => blocker._tag === "idle");
  const since = idle ? (pass.after.memory.waitingSince ?? mono) : null;
  const deadlineOf = (blocker: Blocker) => {
    if (blocker._tag === "starting") return blocker.readyBy;
    return blocker._tag === "idle" && since !== null ? since + dependencyWaitMs : null;
  };
  const pending = Arr.filter(blockers, (blocker) => {
    const deadline = deadlineOf(blocker);
    return deadline === null || mono < deadline;
  });
  return {
    blocked: pending.length > 0,
    wakeAt: earliest(...Arr.map(pending, deadlineOf)),
    since,
    gaveUpOn: Arr.map(
      Arr.filter(blockers, (blocker) => !pending.includes(blocker)),
      (blocker) => blocker.unitId,
    ),
  };
};

/**
 * The decision table, tried in `ROWS` order: the first row that returns a plan wins, else `start`.
 */
const TABLE: { readonly [R in Exclude<Row, "start">]: (pass: Pass) => Plan | null } = {
  stopIntent: (pass) =>
    pass.rows.intent === null || pass.running === null
      ? null
      : plan(pass, "stopIntent", {
          state: stoppingAs(pass, "stopping", pass.rows.intent.reason),
          action: pass.rows.held
            ? NOTHING
            : { _tag: "stop", containerId: pass.running.containerId },
        }),
  // A unit still wanted running (a restart the node died in) starts on the next pass, not the
  // next sweep.
  stopEnded: (pass) =>
    pass.rows.intent === null
      ? null
      : plan(pass, "stopEnded", {
          state: stoppingAs(pass, "stopped", pass.rows.intent.reason),
          closeIntent: true,
          wakeAt: pass.rows.wanted === "running" ? pass.now.mono : null,
        }),
  held: (pass) => {
    if (!pass.rows.held) return null;
    if (pass.running === null) {
      return plan(pass, "held", { memory: Supervision.idle(pass.after.memory) });
    }
    if (!pass.recorded || pass.rows.openRun === null) return adopt(pass, "held", pass.running);
    return plan(pass, "held", {
      state: changed(pass.rows, "running", null),
      ...readying(pass, pass.rows.openRun, pass.running, pass.after.memory),
    });
  },
  runningWhileStopped: (pass) =>
    pass.rows.wanted === "stopped" && pass.running !== null
      ? driftStop(pass, "runningWhileStopped", pass.running)
      : null,
  stopped: (pass) => {
    if (pass.rows.wanted !== "stopped") return null;
    // Never started, so there is no end to record.
    if (pass.after.state === "new") return plan(pass, "stopped");
    const cause = pass.after.state === "stopped" ? pass.after.cause : ENDED_CAUSE["planned stop"];
    return plan(pass, "stopped", { state: changed(pass.rows, "stopped", cause) });
  },
  halted: (pass) => {
    if (pass.after.state !== "halted") return null;
    return pass.running === null ? plan(pass, "halted") : driftStop(pass, "halted", pass.running);
  },
  // Paused outside an operation (by hand, or a host suspend that left the cgroup frozen):
  // unpause it. alloco's own pauses happen under an operation and match `held` first.
  paused: (pass) =>
    pass.running?.paused === true
      ? plan(pass, "paused", {
          action: { _tag: "unpause", containerId: pass.running.containerId },
        })
      : null,
  // Wanted running, and the running container is not the recorded run: adopt it as the next run.
  adopt: (pass) =>
    pass.running === null || pass.recorded ? null : adopt(pass, "adopt", pass.running),
  steady: (pass) => {
    const run = pass.rows.openRun;
    if (pass.running === null || run === null) return null;
    const seen = Supervision.seen(
      pass.after.memory,
      run.containerId,
      run.engineStartedAt,
      pass.now.mono,
    );
    return plan(pass, "steady", {
      state: changed(pass.rows, "running", null),
      ...readying(pass, run, pass.running, seen),
    });
  },
  backingOff: (pass) => {
    const due = pass.after.memory.due;
    return due !== null && due > pass.now.mono ? plan(pass, "backingOff", { wakeAt: due }) : null;
  },
  // The engine watcher wakes every unit once the engine is ready.
  recovering: (pass) =>
    pass.engine.recovering
      ? plan(pass, "recovering", { state: changed(pass.rows, "waiting", RECOVERING_CAUSE) })
      : null,
  waitingOnDependencies: (pass) => {
    if (pass.after.memory.startAnyway !== null) return null;
    const wait = waitOf(pass);
    if (!wait.blocked) return null;
    return plan(pass, "waitingOnDependencies", {
      state: changed(pass.rows, "waiting", WAITING_CAUSE),
      memory: { ...pass.after.memory, waitingSince: wait.since },
      wakeAt: wait.wakeAt,
    });
  },
  // An automatic start waits for one of the node's start slots; one that somebody asked for does
  // not. The reconciler grants slots, then wakes the unit.
  queued: (pass) => {
    const memory = pass.after.memory;
    const asked = memory.manual || memory.startAnyway !== null;
    if (asked || Supervision.holdsSlot(memory, pass.now.mono)) return null;
    return plan(pass, "queued", {
      state: changed(pass.rows, "waiting", QUEUED_CAUSE),
      memory: {
        ...memory,
        waitingSince: waitOf(pass).since,
        slot: StartSlot.transition(memory.slot, {
          _tag: "Queue",
          at: pass.now.mono,
          withinMs: startWaitMs(pass),
        }),
      },
    });
  },
};

/**
 * How the next start gets its container. A crash restart reuses the existing one, unless its
 * configuration changed. Every other start creates the container
 * from the desired spec.
 */
const restartOf = (pass: Pass) => {
  const { after } = pass;
  const crashed = after.lastRun?.cause === "crash" || after.lastRun?.cause === "after OOM";
  const again = crashed && after.memory.streak > 0;
  // A container bound to the old managed directory must be recreated even on a crash.
  const reuse = again && !pass.rows.configPending && pass.seen?.staleManagedBind !== true;
  return { reuse, applies: again && !reuse && pass.rows.configPending };
};

/**
 * How long the next start's run may take to become ready: by the process its container runs, the
 * applied one for a container reused and the saved one for a container created.
 */
const startWaitMs = (pass: Pass) =>
  (restartOf(pass).reuse ? pass.rows.readiness : pass.rows.savedReadiness).timeoutMs;

const start = (pass: Pass): Plan => {
  const { after } = pass;
  return plan(pass, "start", {
    state: changed(pass.rows, "starting", after.state === "starting" ? after.cause : null),
    action: { _tag: "start", ...restartOf(pass) },
    startAnyway: pass.rows.blockers.length > 0 && after.memory.startAnyway !== null,
    waitedOutFor: after.memory.startAnyway === null ? waitOf(pass).gaveUpOn : [],
    memory: {
      ...Supervision.slotted(after.memory, pass.now.mono, startWaitMs(pass)),
      due: null,
      waitingSince: null,
      startAnyway: null,
    },
  });
};

/** The rows under which a unit has a start under way or a run: the others drop both. */
const STARTED: ReadonlySet<Row> = new Set(["held", "paused", "adopt", "steady", "start"]);

/** The states of a unit that counts against its organisation's budget without having to ask. */
const isAdmitted = (state: Events.UnitState) => state === "running" || state === "stopping";

/**
 * Normalises what a row leaves of a start in the memory. A unit with neither a start under way
 * nor a run holds no slot and runs no readiness clock; one waiting to start keeps its place in
 * the queue and remembers whether it ran before, which every other row forgets.
 */
const settled = (decided: Plan, rows: Rows): Plan => {
  if (STARTED.has(decided.row)) return decided;
  const waits = awaitsStart(decided);
  const idle = Supervision.idle(decided.memory);
  const slot = decided.row === "queued" ? decided.memory.slot : idle.slot;
  const admitted = waits && (idle.admitted || isAdmitted(rows.state));
  const memory =
    idle.slot === slot && idle.admitted === admitted ? idle : { ...idle, slot, admitted };
  return memory === decided.memory ? decided : { ...decided, memory };
};

/**
 * A start somebody asked for is used up by a pass that finds the unit running: there is nothing
 * left for it to start, and the unit's next automatic start queues like any other.
 */
const asked = (decided: Plan, pass: Pass): Plan =>
  pass.running !== null && decided.memory.manual
    ? { ...decided, memory: { ...decided.memory, manual: false } }
    : decided;

/**
 * Whether the plan leaves a unit wanted running short of its start: it waits for the engine to
 * recover, for the units it starts after or for a start slot.
 */
export const awaitsStart = (plan: Plan) =>
  plan.row === "recovering" || plan.row === "waitingOnDependencies" || plan.row === "queued";

const rowNumber = (row: Row) => ROWS.indexOf(row) + 1;

export const described = (plan: Plan) => {
  const action = plan.action;
  const startedAs =
    action._tag !== "start"
      ? null
      : action.reuse
        ? "reuse"
        : action.applies
          ? "applying saved changes"
          : "fresh";
  const waitedOut = plan.waitedOutFor.length > 0 ? "waitTimedOut" : null;
  const rule = plan.startAnyway ? "startAnyway" : waitedOut;
  return {
    row: `${rowNumber(plan.row)} ${plan.row}`,
    rule: plan.close?.rule ?? rule,
    action: startedAs === null ? action._tag : `start:${startedAs}`,
  };
};

const unchanged = (rows: Rows, memory: Supervision.Memory): After => ({
  close: null,
  state: rows.state,
  cause: rows.cause,
  lastRun: rows.lastRun,
  memory,
});

/** Runs one pass: closes the run that ended, if any, then the first matching table row decides. */
export const decide = (
  rows: Rows,
  seen: ObservedContainer | null,
  engine: Engine,
  memory: Supervision.Memory,
  now: Now,
): Plan => {
  const running = seen?.running === true ? seen : null;
  const open = rows.openRun;
  const recorded =
    open !== null &&
    running !== null &&
    running.containerId === open.containerId &&
    running.startedAt === open.engineStartedAt;
  let after = unchanged(rows, memory);
  if (open !== null && !recorded) {
    after = afterEnd(rows, open, judge(open, seen, rows.intent, now), memory, now);
  }
  const pass: Pass = { rows, seen, engine, now, after, running, recorded };
  for (const row of ROWS) {
    const decided = row === "start" ? start(pass) : TABLE[row](pass);
    if (decided !== null) return settled(asked(decided, pass), rows);
  }
  return start(pass);
};
