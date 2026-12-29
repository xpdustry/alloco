import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";

import { HALTED_CAUSE, RECOVERING_CAUSE } from "./Causes.ts";
import * as Decisions from "./Decisions.ts";
import { POLICY } from "./Restart.ts";
import * as StartSlots from "./StartSlots.ts";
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
  /** The node has a start slot for it. */
  readonly slot: boolean;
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
          pausedAt: null,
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

  return { rows, seen: live, memory, at: now, recovering, slot: false };
};

export type Observation =
  | Exclude<End, "stop">
  | "live"
  | "paused"
  | "missing"
  | "restarted"
  | "replaced";

export const observe = (state: State, observation: Observation): State => {
  switch (observation) {
    case "live":
      return state;
    case "paused": {
      const { rows, at } = state;
      const { openRun } = rows;
      // Only an operation's own pause stops the clock of a readiness wait.
      const stopsClock = rows.held && openRun !== null && openRun.readyAt === null;
      return {
        ...state,
        seen: { ...live, paused: true },
        rows: stopsClock ? { ...rows, openRun: { ...openRun, pausedAt: at - 5 } } : rows,
      };
    }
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

const checkPaused = ({ rows, seen, memory, at }: State, plan: Decisions.Plan) => {
  if (rows.held && seen?.paused === true && plan.adopt === null && plan.close === null) {
    check(plan.action._tag === "none", "a paused run is not probed");
    check(!plan.readyLate, "a paused run is not late");
    check(plan.memory.readyBy === memory.readyBy, "a pause leaves the deadline alone");
    check(plan.resumedBy === null, "a pause goes on");
  }
  if (plan.resumedBy !== null) {
    const { readyBy = null, pausedAt = null } = rows.openRun ?? {};
    check(seen?.paused === false && pausedAt !== null, "only a run that was paused resumes");
    check(plan.resumedBy === at + (readyBy ?? 0) - pausedAt, "a pause takes no readiness time");
    check(plan.memory.readyBy === plan.resumedBy && !plan.readyLate, "goes by the new deadline");
  }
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

const checkStart = ({ rows, seen, at, memory, recovering, slot }: State, plan: Decisions.Plan) => {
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
  check(slot && plan.slot === "take", "only start with a slot");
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
  check(plan.slot === "free", "a recovering engine gives no start slot");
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
  { rows, seen, at, memory, recovering, slot }: State,
  { action, adopt }: Decisions.Plan,
): State => {
  const fresh = action._tag === "start" && !action.reuse;
  const readiness = fresh ? rows.savedReadiness : rows.readiness;
  const generation = rows.generation + 1;
  const startedAt = adopt?.engineStartedAt ?? nanos(at);
  const ready = adopt?.ready ?? readiness.kind === "running";
  if (action._tag === "start")
    check(
      memory.readyBy === at + readiness.timeoutMs,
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
    readyBy: ready ? null : memory.readyBy,
    pausedAt: null,
    probe: null,
  };
  const started =
    adopt === null ? Supervision.seen(Supervision.ran(memory), containerId, startedAt, at) : memory;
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
    memory: started,
    recovering,
    slot,
  };
};

/** `ReconcileRows.record` keeps the intent before the engine is asked. */
const stopped = (state: State, containerId: string) => {
  const { rows } = state;
  const intent = rows.intent ?? { containerId, reason: "Stopped.", at: state.at };
  return exited(rows.openRun === null ? state : { ...state, rows: { ...rows, intent } }, "stop");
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
        : {
            ...open,
            ...(plan.resumedBy === null ? {} : { readyBy: plan.resumedBy, pausedAt: null }),
            readyAt: plan.ready ? at : open.readyAt,
            probe: plan.probe ?? open.probe,
          },
  };
  const next = { ...state, rows: after, memory };
  if (adopt !== null || action._tag === "start") return openRun(next, plan);
  if (rows.held) return { ...next, rows: { ...after, held: false } };
  if (action._tag === "stop") return stopped(next, action.containerId);
  if (action._tag === "unpause" && seen !== null)
    return { ...next, seen: { ...seen, paused: false } };
  if (plan.row === "queued") return { ...next, slot: true };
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
      memory: { ...memory, probedAt: null },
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
    check(plan.slot === "free", "readiness releases the slot");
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

const decided = ({ rows, seen, memory, at, recovering, slot }: State) =>
  Decisions.decide(rows, seen, { recovering, slot, slotFreeAt: null }, memory, {
    mono: at,
    wall: at,
  });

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
    yield ["a start slot frees", next];
  } else if (plan.row === "steady" && next.seen?.running === false) {
    yield ["process crashes", next];
    yield ["out of memory", exited(next, "oom")];
  } else yield [plan.row, next];
};

/** What becomes of a server's passes, from its first or once it is queued. */
export type Trouble =
  | "none"
  | "hangs"
  | "fails"
  | "held"
  | "refused"
  | "hangs later"
  | "held later";

interface Contender {
  readonly trouble: Trouble;
  readonly phase: "idle" | "queued" | "hung" | "started" | "ready";
  readonly woken: boolean;
  readonly timer: number | null;
  readonly taken: number | null;
  readonly waiting: number | null;
}

/** Servers that contend for the node's start slots, the one that goes first first. */
export interface Contention {
  readonly at: number;
  readonly limit: number;
  /** Since when a slot is free that a healthy queued server could take. */
  readonly unusedSince: number | null;
  readonly units: ReadonlyArray<Contender>;
}

const contenderIds = Arr.map(["a", "b", "c"], (letter) =>
  Ids.UnitId.make(`unt_01hzzzzzzzzzzzzzzzzzzzzzz${letter}`),
);
const ranks = new Map(
  Arr.map(contenderIds, (id, i) => [id, { name: `${i}`, dependents: contenderIds.length - i }]),
);
/** A model state has no infinite numbers. */
const FOREVER = Number.MAX_SAFE_INTEGER;

export const contention = (
  troubles: ReadonlyArray<Trouble>,
  limit: number,
  gathered: boolean,
): Contention => {
  const slots = StartSlots.make();
  const wanted = Arr.map(contenderIds, (id) => ({ unitId: id, wanted: "running" }) as const);
  if (gathered) slots.gather(wanted, now);
  return {
    at: now,
    limit,
    unusedSince: null,
    units: Arr.map(troubles, (trouble, i) => {
      const waiting = slots.waiting.get(contenderIds[i] ?? unitId) ?? null;
      return {
        trouble,
        phase: "idle",
        woken: true,
        timer: null,
        taken: null,
        waiting: waiting === Infinity ? FOREVER : waiting,
      };
    }),
  };
};

type Slots = ReturnType<typeof StartSlots.make>;

const slotsOf = ({ units }: Contention): Slots => {
  const slots = StartSlots.make();
  for (const [i, { taken, waiting }] of units.entries()) {
    const id = contenderIds[i] ?? unitId;
    if (taken !== null) slots.taken.set(id, taken);
    if (waiting !== null) slots.waiting.set(id, waiting === FOREVER ? Infinity : waiting);
  }
  return slots;
};

/** What the unit's pass comes to, and whether it wakes those queued. */
const passing = (slots: Slots, id: Ids.UnitId, unit: Contender, state: Contention) => {
  const { at, limit, units } = state;
  const { trouble } = unit;
  const later = unit.phase === "queued";
  const idle = { ...unit, phase: "idle", woken: false, timer: null } as const;
  if (trouble === "hangs" || (trouble === "hangs later" && later)) {
    return { unit: { ...idle, phase: "hung" } as const, wakes: false };
  }
  if (trouble === "fails") return { unit: idle, wakes: slots.waiting.delete(id) };
  const { rows } = initial({
    kind: "probe",
    wanted: "running",
    held: trouble === "held" || (trouble === "held later" && later),
    stop: "none",
    configPending: false,
    blocker: "none",
    streak: 0,
    open: "none",
    recovering: false,
  });
  const savedReadiness = { ...rows.savedReadiness, timeoutMs: 300_000 };
  const plan = Decisions.decide(
    { ...rows, savedReadiness },
    null,
    { recovering: false, ...slots.look(id, ranks, limit, at) },
    Supervision.EMPTY,
    { mono: at, wall: at },
  );
  const free = limit - slots.taken.size;
  const { takes, left } = slots.settle(id, plan);
  const better = Arr.takeWhile(units, (other) => other !== unit);
  check(!takes || Arr.filter(better, isHealthyQueued).length < free, "no start out of turn");
  if (plan.row === "queued") {
    return { unit: { ...idle, phase: "queued", timer: plan.wakeAt } as const, wakes: left };
  }
  if (!takes) return { unit: idle, wakes: left };
  if (trouble === "refused") return { unit: idle, wakes: slots.taken.delete(id) };
  return { unit: { ...idle, phase: "started" } as const, wakes: left };
};

/** The unit's pass, or its run becoming ready, as `UnitReconciler` goes about them. */
const contend = (state: Contention, turn: number, event: "pass" | "ready"): Contention => {
  const { at, limit } = state;
  const slots = slotsOf(state);
  const wakesFor = (unit: Contender, id: Ids.UnitId): { unit: Contender; wakes: boolean } => {
    if (event === "pass") return passing(slots, id, unit, state);
    slots.taken.delete(id);
    return { unit: { ...unit, phase: "ready" }, wakes: true };
  };
  const acted = Arr.map(state.units, (unit, i) =>
    i === turn ? wakesFor(unit, contenderIds[i] ?? unitId) : { unit, wakes: false },
  );
  const wakes = Arr.some(acted, (each) => each.wakes);
  const units = Arr.map(acted, ({ unit }, i): Contender => {
    const id = contenderIds[i] ?? unitId;
    const waiting = slots.waiting.get(id) ?? null;
    return {
      ...unit,
      woken: unit.woken || (wakes && waiting !== null && unit.phase !== "hung"),
      taken: slots.taken.get(id) ?? null,
      waiting: waiting === Infinity ? FOREVER : waiting,
    };
  });
  check(slots.taken.size <= limit, "never more starts than slots");
  const unused = slots.taken.size < limit && Arr.some(units, isHealthyQueued);
  return { at, limit, unusedSince: unused ? (state.unusedSince ?? at) : null, units };
};

const isHealthyQueued = ({ trouble, phase }: Contender) => trouble === "none" && phase === "queued";
const hangs = ({ trouble }: Contender) => trouble === "hangs" || trouble === "hangs later";

/** Every pass that is due, in any order, and every start becoming ready. Time passes only then. */
export const contentionSteps = function* (
  state: Contention,
): Generator<readonly [string, Contention]> {
  const { at, units, unusedSince } = state;
  for (const { trouble, waiting } of units) {
    const keptMs = trouble === "hangs" ? (waiting ?? now) - now : 0;
    check(keptMs <= StartSlots.KEPT_MS, "a first pass is awaited only so long");
  }
  let due = false;
  for (const [i, unit] of units.entries()) {
    if (unit.woken) {
      due = true;
      yield [`pass ${i}`, contend(state, i, "pass")];
    } else if (unit.phase === "started") yield [`ready ${i}`, contend(state, i, "ready")];
  }
  if (due) return;
  const unusedMs = unusedSince === null ? 0 : at - unusedSince;
  const mayKeep = StartSlots.KEPT_MS * Arr.filter(units, hangs).length;
  const timers = Arr.flatMap(units, ({ timer }) => (timer === null ? [] : [timer]));
  const next = Math.min(...timers);
  if (unusedSince !== null) {
    check(
      unusedMs < mayKeep && next - unusedSince <= mayKeep,
      "no free slot stays unused while a server could take it",
    );
  }
  if (timers.length > 0) {
    check(next > at, "time goes on");
    const woken = Arr.map(units, (unit) =>
      unit.timer === next ? { ...unit, woken: true, timer: null } : unit,
    );
    yield ["time passes", { ...state, at: next, units: woken }];
  } else if (Arr.every(units, ({ phase }) => phase !== "started")) {
    for (const { trouble, phase } of units) {
      check(trouble !== "none" || phase === "ready", "every healthy server starts");
    }
  }
};
