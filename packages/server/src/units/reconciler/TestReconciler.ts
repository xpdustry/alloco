import { Ids } from "@alloco/contract";

import { HALTED_CAUSE, RECOVERING_CAUSE } from "./Causes.ts";
import * as Decisions from "./Decisions.ts";
import { POLICY } from "./Restart.ts";
import * as Supervision from "./Supervision.ts";

const unitId = Ids.UnitId.make("unt_01hzzzzzzzzzzzzzzzzzzzzzzz");
const dependency = Ids.UnitId.make("unt_01hzzzzzzzzzzzzzzzzzzzzzzd");
const runId = Ids.RunId.make("run_01hzzzzzzzzzzzzzzzzzzzzzzz");
const now = 10_000;
const nanos = (ms: number) => BigInt(ms) * 1_000_000n;
const live: Decisions.ObservedContainer = {
  containerId: "c1",
  running: true,
  paused: false,
  startedAt: nanos(now - 100),
  finishedAt: null,
  exitCode: null,
  oomKilled: false,
  rebooted: false,
  health: "starting",
};

export interface State {
  readonly rows: Decisions.Rows;
  readonly seen: Decisions.ObservedContainer | null;
  readonly memory: Supervision.Memory;
  readonly at: number;
  /** The engine came back and alloco has not recorded its volumes again yet. */
  readonly recovering: boolean;
  /** Since when an operation of this process holds the run paused. */
  readonly pausedAt: number | null;
  /** When that operation resumed it. */
  readonly resumedAt: number | null;
}

type End = "crash" | "oom" | "stop" | "reboot" | "lost";

const ended = (seen: Decisions.ObservedContainer, end: End, at: number) => {
  const known = end !== "reboot" && end !== "lost";
  return {
    ...seen,
    running: false,
    paused: false,
    finishedAt: known ? nanos(at) : null,
    exitCode: { crash: 1, oom: 137, stop: 143, reboot: 255, lost: 255 }[end],
    oomKilled: end === "oom",
    rebooted: end === "reboot",
  };
};

const exited = (state: State, end: End): State => ({
  ...state,
  seen: ended(state.seen ?? live, end, state.at),
});

const blockers = {
  none: [],
  idle: [{ _tag: "idle", unitId: dependency }],
  queued: [{ _tag: "queued", unitId: dependency }],
  starting: [{ _tag: "starting", unitId: dependency, readyBy: now + 50 }],
} as const;

interface Scenario {
  readonly kind: Decisions.Readiness["kind"];
  readonly wanted: Decisions.Rows["wanted"];
  readonly held: boolean;
  readonly stop: "none" | "planned" | "late";
  readonly configPending: boolean;
  readonly blocker: keyof typeof blockers;
  readonly streak: 0 | 1 | 2;
  readonly open: "none" | "unready" | "ready";
  readonly recovering: boolean;
}

export const initial = (scenario: Scenario): State => {
  const { kind, wanted, held, stop, configPending, blocker, streak, open, recovering } = scenario;
  const readiness = { kind, intervalMs: 10, timeoutMs: 20 };
  const intent =
    stop === "none"
      ? null
      : { containerId: live.containerId, reason: "Stop", at: stop === "planned" ? now : now + 1 };
  const openRun =
    open === "none"
      ? null
      : {
          runId,
          containerId: live.containerId,
          generation: 1,
          startedAt: now - 100,
          engineStartedAt: nanos(now - 100),
          readyAt: open === "ready" ? now : null,
          readyBy: open === "ready" ? null : now + 20,
          probe: null,
        };
  const rows: Decisions.Rows = {
    unitId,
    wanted,
    held,
    intent,
    configPending,
    readiness,
    savedReadiness: configPending ? { ...readiness, timeoutMs: 40 } : readiness,
    blockers: blockers[blocker],
    dependencyWaitMs: 50,
    openRun,
    generation: 1,
    lastRun: null,
    state: intent !== null ? "stopping" : openRun === null ? "stopped" : "running",
    cause: null,
  };
  const crashes = [now - 5000, now - 2500].slice(0, streak);
  const memory = {
    ...Supervision.EMPTY,
    restart: { ...Supervision.EMPTY.restart, crashes, streak },
  };

  return { rows, seen: live, memory, at: now, recovering, pausedAt: null, resumedAt: null };
};

export type Observation =
  | Exclude<End, "stop">
  | "live"
  | "paused"
  | "suspended"
  | "missing"
  | "restarted"
  | "replaced";

export const observe = (state: State, observation: Observation): State => {
  switch (observation) {
    case "live":
      return state;
    case "paused":
      return { ...state, seen: { ...live, paused: true } };
    case "suspended":
      return { ...state, seen: { ...live, paused: true }, at: now + 50, pausedAt: now };
    case "missing":
      return { ...state, seen: null };
    case "restarted":
      return { ...state, seen: { ...live, startedAt: nanos(now + 1) }, at: now + 1 };
    case "replaced": {
      const replacement = { ...live, containerId: "c2" };
      const { rows } = state;
      return {
        ...state,
        seen: replacement,
        rows: {
          ...rows,
          intent:
            rows.intent === null ? null : { ...rows.intent, containerId: replacement.containerId },
        },
      };
    }
    case "crash":
    case "oom":
    case "reboot":
    case "lost":
      return exited(state, observation);
  }
};

const check: (condition: boolean | undefined, reason: string) => asserts condition = (
  condition,
  reason,
) => {
  if (condition !== true) throw new Error(reason);
};

const checkRun = ({ rows, seen }: State, plan: Decisions.Plan) => {
  const { close, adopt } = plan;
  const open = rows.openRun;
  const running = seen?.running === true;
  const recorded =
    running &&
    open !== null &&
    open.containerId === seen.containerId &&
    open.engineStartedAt === seen.startedAt;
  check((close !== null) === (open !== null && !recorded), "close the displaced run");
  if (close !== null) {
    check(close.runId === open?.runId, "close the right run");
    check(close.containerId === open?.containerId, "close the right container");
  }
  if (adopt !== null) {
    check(running && !recorded && (open === null || close !== null), "one open run");
    check(adopt.containerId === seen?.containerId, "adopt the observed container");
    check(adopt.engineStartedAt === seen?.startedAt, "adopt the observed run");
    check(adopt.generation === rows.generation + 1, "adoption advances the generation");
    check((plan.state?.state ?? rows.state) === "running", "adoption records a running server");
    check(adopt.ready === (rows.readiness.kind === "running"), "adoption honours readiness");
  }
  checkReadiness(rows, seen, plan, recorded);
  if (plan.state?.state === "running")
    check(recorded || adopt !== null, "running requires a recorded or adopted run");
};

const checkReadiness = (
  rows: Decisions.Rows,
  seen: State["seen"],
  plan: Decisions.Plan,
  recorded: boolean,
) => {
  const { action } = plan;
  const open = rows.openRun;
  if (plan.ready || action._tag === "probe") {
    check(recorded && open?.readyAt === null, "readiness belongs to the current unready run");
    if (plan.ready)
      check(
        rows.readiness.kind === "running" ||
          (rows.readiness.kind === "docker" && seen?.health === "healthy"),
        "only running or healthy counts as ready",
      );
    else check(rows.readiness.kind === "probe", "only a probe can request a check");
  }
};

const checkPaused = ({ rows, seen, at, memory, resumedAt }: State, plan: Decisions.Plan) => {
  if (rows.held && seen?.paused === true && plan.adopt === null && plan.close === null) {
    check(plan.action._tag === "none", "a paused run is not probed");
    check(!plan.readyLate, "a paused run is not late");
    check(plan.memory.slot.readyBy === memory.slot.readyBy, "a pause leaves the deadline alone");
  }
  if (plan.readyLate && resumedAt !== null)
    check(at >= resumedAt + 20, "a resumed run gets the rest of its wait");
};

const checkPower = ({ rows, seen }: State, plan: Decisions.Plan) => {
  const { action } = plan;
  const running = seen?.running === true;
  if (rows.held) check(action._tag === "none" || action._tag === "probe", "operation owns power");
  if (rows.intent !== null) {
    check(plan.closeIntent === !running, "close a stop after the container stops");
    if (running && !rows.held) check(action._tag === "stop", "carry out the stop intent");
  } else check(!plan.closeIntent, "no intent to close");
  if (action._tag === "unpause" || action._tag === "stop") {
    check(running && action.containerId === seen.containerId, "only act on the live container");
    if (action._tag === "unpause")
      check(seen.paused && rows.wanted === "running", "unpause a wanted paused server");
    else
      check(
        rows.intent !== null ||
          rows.wanted === "stopped" ||
          rows.state === "halted" ||
          plan.state?.state === "halted",
        "never stop a wanted healthy server",
      );
  }
};

const checkStart = ({ rows, seen, at, memory, recovering }: State, plan: Decisions.Plan) => {
  const { action, close, adopt } = plan;
  const open = rows.openRun;
  const running = seen?.running === true;
  if (action._tag !== "start") return;
  check(
    !running && rows.wanted === "running" && rows.intent === null && rows.state !== "halted",
    "only start an idle, wanted server",
  );
  check(!recovering, "never start while the engine recovers");
  check((open === null || close !== null) && adopt === null, "one open run at launch");
  check(memory.restart.due === null || memory.restart.due <= at, "wait for backoff");
  check(Supervision.holdsSlot(memory, at), "only start with a slot");
  const restart = rows.lastRun?.cause === "crash" || rows.lastRun?.cause === "after OOM";
  const reuse = restart && !rows.configPending;
  check(action.reuse === reuse, "reuse only an unchanged crash restart");
  check(
    action.applies === (rows.configPending && restart && !reuse),
    "only a restart applies pending changes",
  );
  for (const blocker of rows.blockers) {
    check(blocker._tag !== "queued", "wait for a queued dependency");
    check(
      at >=
        (blocker._tag === "starting"
          ? blocker.readyBy
          : (memory.waitingSince ?? at) + rows.dependencyWaitMs),
      "wait out a dependency's deadline",
    );
  }
};

const checkRecovering = ({ rows, memory, recovering }: State, plan: Decisions.Plan) => {
  if (plan.row !== "recovering") return;
  check(recovering, "the engine is still recovering");
  check(rows.wanted === "running", "only wanted servers wait for recovery");
  check(plan.action._tag === "none", "leave the engine alone during recovery");
  check((plan.state?.state ?? rows.state) === "waiting", "wait while recovering");
  check((plan.state?.cause ?? rows.cause) === RECOVERING_CAUSE, "report the recovery cause");
  check(plan.memory.slot._tag === "none", "a recovering engine gives no start slot");
  if (plan.close === null) {
    check(
      plan.memory.restart.crashes.length === memory.restart.crashes.length &&
        memory.restart.crashes.every((time, i) => plan.memory.restart.crashes[i] === time),
      "waiting is not a crash",
    );
    check(plan.memory.restart.due === memory.restart.due, "waiting is not a failed start");
  }
};

const checkCause = ({ rows, seen }: State, plan: Decisions.Plan) => {
  const { close } = plan;
  if (close === null) return;
  const same = seen?.containerId === close.containerId ? seen : null;
  const shown = same !== null && same.startedAt === rows.openRun?.engineStartedAt ? same : null;
  const endedAt = shown?.finishedAt ?? null;
  const byItself = endedAt !== null && rows.intent !== null && endedAt < nanos(rows.intent.at);
  if (rows.intent?.containerId === close.containerId && !byItself) {
    check(close.cause === "planned stop", "a recorded stop is planned");
  } else if (shown === null) check(close.cause === "unknown", "an absent run has unknown cause");
  else if (shown.rebooted) check(close.cause === "engine restart", "recognise engine restart");
  else if (shown.finishedAt === null)
    check(close.cause === "unknown", "without exit time the cause is unknown");
  else
    check(close.cause === (shown.oomKilled ? "after OOM" : "crash"), "distinguish OOM from crash");
};

const checkBackoff = ({ rows, memory, at }: State, plan: Decisions.Plan) => {
  const { close, action } = plan;
  const crash = close?.cause === "crash" || close?.cause === "after OOM";
  const count = close?.cause === "unknown" ? 0 : memory.restart.crashes.length + Number(crash);
  check(plan.memory.restart.crashes.length === count, "crashes in the window");
  check(plan.memory.restart.streak === count, "short run streak");
  check(count <= POLICY.haltAfter, "never exceed the halt threshold");
  if (plan.state?.state === "halted") check(count === POLICY.haltAfter, "never halt early");
  if (crash) check(plan.memory.restart.crashes.at(-1) === at, "record the latest crash time");
  if (crash && rows.wanted === "running") {
    if (count === POLICY.haltAfter) {
      check(
        plan.state?.state === "halted" && plan.state.cause === HALTED_CAUSE,
        "crash limit must halt",
      );
      check(plan.memory.restart.due === null, "no restart scheduled after halt");
    } else {
      const due = at + Math.min(POLICY.backoffMaxMs, POLICY.backoffBaseMs * 2 ** (count - 1));
      check(plan.memory.restart.due === due, "respect exponential backoff");
      if (!rows.held)
        check(
          plan.wakeAt === (rows.intent === null ? due : at),
          "finish a stop before backing off",
        );
    }
  }
  if (rows.state === "halted" && rows.wanted === "running")
    check(plan.state === null && action._tag !== "start", "a halt is stable");
};

const openRun = (
  { rows, seen, at, memory, recovering, pausedAt, resumedAt }: State,
  { action, adopt }: Decisions.Plan,
): State => {
  const fresh = action._tag === "start" && !action.reuse;
  const readiness = fresh ? rows.savedReadiness : rows.readiness;
  const generation = rows.generation + 1;
  const startedAt = adopt?.engineStartedAt ?? nanos(at);
  const ready = adopt?.ready ?? readiness.kind === "running";
  if (action._tag === "start")
    check(
      memory.slot.readyBy === at + readiness.timeoutMs,
      "give the run the correct readiness interval",
    );
  const containerId = adopt?.containerId ?? live.containerId;
  const run = {
    runId,
    generation,
    containerId,
    engineStartedAt: startedAt,
    startedAt: at,
    readyAt: ready ? at : null,
    readyBy: ready ? null : memory.slot.readyBy,
    probe: null,
  };
  const started =
    adopt === null
      ? Supervision.seen(Supervision.ran(memory, at), containerId, startedAt, at)
      : memory;
  return {
    at,
    rows: {
      ...rows,
      generation,
      openRun: run,
      readiness,
      configPending: !fresh && rows.configPending,
      state: "running",
      cause: null,
    },
    seen: adopt === null ? { ...live, startedAt } : seen,
    memory: ready ? { ...started, slot: { _tag: "none", readyBy: started.slot.readyBy } } : started,
    recovering,
    pausedAt,
    resumedAt,
  };
};

/** What `unpauseFor` does to the unit an operation paused, before it lets go of it. */
const resumed = (state: State, pausedAt: number): State => {
  const { rows, seen, memory, at } = state;
  const open = rows.openRun;
  const pausedMs = at - pausedAt;
  const readyBy = open === null || open.readyBy === null ? null : open.readyBy + pausedMs;
  return {
    ...state,
    rows: {
      ...rows,
      openRun: open === null || open.readyAt !== null ? open : { ...open, readyBy },
    },
    seen: seen === null ? null : { ...seen, paused: false },
    memory: Supervision.extended(memory, pausedMs, at),
    pausedAt: null,
    resumedAt: at,
  };
};

/** `ReconcileRows.record` keeps the intent before the engine is asked. */
const stopped = (state: State, containerId: string) => {
  const { rows } = state;
  const intent = rows.intent ?? { containerId, reason: "Stopped.", at: state.at };
  return exited(rows.openRun === null ? state : { ...state, rows: { ...rows, intent } }, "stop");
};

const grant = (state: State): State => {
  check(state.memory.slot._tag === "queued", "only queued starts get a slot");
  const memory = Supervision.granted(state.memory, state.at);
  check(memory.slot._tag === "held", "a grant holds a slot");
  return { ...state, memory };
};

const advance = (state: State, plan: Decisions.Plan): State | null => {
  const { rows, seen, at } = state;
  const { action, memory, adopt, close } = plan;
  const open = close === null ? rows.openRun : null;
  const after: Decisions.Rows = {
    ...rows,
    ...plan.state,
    intent: plan.closeIntent ? null : rows.intent,
    lastRun: close === null ? rows.lastRun : { cause: close.cause, exitedAt: close.exitedAt },
    openRun:
      open === null
        ? null
        : { ...open, readyAt: plan.ready ? at : open.readyAt, probe: plan.probe ?? open.probe },
  };
  const next = { ...state, rows: after, memory };
  if (adopt !== null || action._tag === "start") return openRun(next, plan);
  if (rows.held && state.pausedAt !== null) return resumed(next, state.pausedAt);
  if (rows.held) return { ...next, rows: { ...after, held: false } };
  if (action._tag === "stop") return stopped(next, action.containerId);
  if (action._tag === "unpause" && seen !== null)
    return { ...next, seen: { ...seen, paused: false } };
  if (plan.row === "queued") return grant(next);
  if (plan.row === "recovering") {
    check(plan.wakeAt === null, "the engine's recovery wakes every unit once it ends");
    return { ...next, recovering: false };
  }
  if (plan.row === "waitingOnDependencies" && plan.wakeAt === null) {
    check(rows.blockers[0]?._tag === "queued", "only a queued dependency waits indefinitely");
    return { ...next, rows: { ...after, blockers: [] } };
  }
  if (action._tag === "probe" && open !== null && memory.readyLate) {
    return {
      ...next,
      rows: { ...after, openRun: { ...open, readyAt: at } },
      memory: { ...memory, slot: { _tag: "none", readyBy: memory.slot.readyBy }, probedAt: null },
    };
  }
  return wake(next, plan);
};

const wake = (next: State, plan: Decisions.Plan): State | null => {
  const { rows, seen, memory, at } = next;
  const open = rows.openRun;
  if (plan.row === "steady" && open !== null && open.readyAt !== null && Decisions.isQuiet(plan)) {
    check(
      seen?.running && !seen.paused && rows.state === "running" && rows.wanted === "running",
      "steady requires a live, unpaused wanted server",
    );
    check(rows.intent === null, "steady has no pending stop");
    check(
      open.containerId === seen.containerId && open.engineStartedAt === seen.startedAt,
      "steady reports the right run",
    );
    check(memory.slot._tag === "none", "readiness releases the slot");
    return exited(next, "crash");
  }
  if (plan.ready) return next;
  if (plan.wakeAt !== null) {
    check(plan.wakeAt >= at, "a timer cannot run in the past");
    const healthy = memory.readyLate && rows.readiness.kind === "docker" && seen !== null;
    return { ...next, at: plan.wakeAt, seen: healthy ? { ...seen, health: "healthy" } : seen };
  }
  if (!Decisions.isQuiet(plan)) return next;
  check(
    seen?.running !== true && open === null && rows.intent === null,
    "stopped without a run or intent",
  );
  check(
    (rows.wanted === "stopped" && rows.state === "stopped") || rows.state === "halted",
    "only stopped or halted servers settle",
  );
  return null;
};

const decided = ({ rows, seen, memory, at, recovering }: State) =>
  Decisions.decide(rows, seen, { recovering }, memory, { mono: at, wall: at });

export const pass = (state: State) => {
  const plan = decided(state);

  checkRun(state, plan);
  checkPower(state, plan);
  checkStart(state, plan);
  checkRecovering(state, plan);
  checkPaused(state, plan);
  checkCause(state, plan);
  checkBackoff(state, plan);
  return plan;
};

export const successors = function* (
  state: State,
  plan: Decisions.Plan,
): Generator<readonly [string, State]> {
  const next = advance(state, plan);
  if (next === null) return;
  if (plan.row === "queued" && state.at === now) {
    yield ["grant start slot", next];
    yield ["slot expires before start", { ...next, at: next.memory.slot.readyBy ?? state.at }];
  } else if (plan.row === "steady" && next.seen?.running === false) {
    yield ["process crashes", next];
    yield ["out of memory", exited(next, "oom")];
  } else yield [plan.row, next];
};
