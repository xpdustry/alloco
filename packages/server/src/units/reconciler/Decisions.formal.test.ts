import { Ids } from "@alloco/contract";
import { explore } from "@alloco/contract/TestStateSpace.ts";
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import { pipe } from "effect/Function";

import { HALTED_CAUSE, RECOVERING_CAUSE } from "./Causes.ts";
import * as Decisions from "./Decisions.ts";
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

interface State {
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

const blockers: ReadonlyArray<Decisions.Rows["blockers"]> = [
  [],
  [{ _tag: "idle", unitId: dependency }],
  [{ _tag: "queued", unitId: dependency }],
  [{ _tag: "starting", unitId: dependency, readyBy: now + 50 }],
];

const initial = function* (readiness: Decisions.Readiness): Generator<State> {
  const open = {
    runId,
    containerId: live.containerId,
    generation: 1,
    startedAt: now - 100,
    engineStartedAt: nanos(now - 100),
    readyAt: null,
    readyBy: now + 20,
    probe: null,
  };
  const cases = pipe(
    Arr.Do,
    Arr.bind("wanted", () => ["stopped", "running"] as const),
    Arr.bind("held", () => [false, true]),
    Arr.bind("intent", () => [
      null,
      { containerId: live.containerId, reason: "Stop", at: now },
      // The run ended a moment before this stop was recorded.
      { containerId: live.containerId, reason: "Stop", at: now + 1 },
    ]),
    Arr.bind("configPending", () => [false, true]),
    Arr.bind("waiting", () => blockers),
    Arr.bind("streak", () => [0, 1, 2]),
    Arr.bind("openRun", () => [null, open, { ...open, readyAt: now, readyBy: null }]),
    Arr.bind("recovering", () => [false, true]),
  );
  for (const {
    wanted,
    held,
    intent,
    configPending,
    waiting,
    streak,
    openRun,
    recovering,
  } of cases) {
    const rows: Decisions.Rows = {
      unitId,
      wanted,
      held,
      intent,
      configPending,
      readiness,
      savedReadiness: configPending ? { ...readiness, timeoutMs: 40 } : readiness,
      blockers: waiting,
      dependencyWaitMs: 50,
      openRun,
      generation: 1,
      lastRun: null,
      state: intent !== null ? "stopping" : openRun === null ? "stopped" : "running",
      cause: null,
    };
    const crashes = [now - 5000, now - 2500].slice(0, streak);
    const memory = { ...Supervision.EMPTY, crashes, streak };
    const state = {
      rows,
      seen: live,
      memory,
      at: now,
      recovering,
      pausedAt: null,
      resumedAt: null,
    };
    yield state;
    // Its readiness wait would have run out during the pause.
    if (held) yield { ...state, seen: { ...live, paused: true }, at: now + 50, pausedAt: now };
    const replacement = { ...live, containerId: "c2" };
    yield {
      ...state,
      seen: replacement,
      rows: {
        ...rows,
        intent: intent === null ? null : { ...intent, containerId: replacement.containerId },
      },
    };
    yield { ...state, seen: { ...live, paused: true } };
    yield { ...state, seen: null };
    yield exited(state, "crash");
    yield exited(state, "oom");
    yield exited(state, "reboot");
    yield exited(state, "lost");
    yield { ...state, seen: { ...live, startedAt: nanos(now + 1) }, at: now + 1 };
  }
};

const checkRun = ({ rows, seen, at }: State, plan: Decisions.Plan) => {
  const { close, adopt } = plan;
  const open = rows.openRun;
  const running = seen?.running === true;
  const recorded =
    running &&
    open !== null &&
    open.containerId === seen.containerId &&
    open.engineStartedAt === seen.startedAt;
  if (plan.row === null) {
    assert.ok(Decisions.isQuiet(plan) && open !== null && !recorded);
    assert.ok(plan.wakeAt !== null && plan.wakeAt > at);
    return;
  }
  assert.strictEqual(close !== null, open !== null && !recorded, "close the displaced run");
  if (close !== null) {
    assert.strictEqual(close.runId, open?.runId);
    assert.strictEqual(close.containerId, open?.containerId);
  }
  if (adopt !== null) {
    assert.ok(running && !recorded && (open === null || close !== null), "one open run");
    assert.strictEqual(adopt.containerId, seen?.containerId);
    assert.strictEqual(adopt.engineStartedAt, seen?.startedAt);
    assert.strictEqual(adopt.generation, rows.generation + 1);
    assert.strictEqual(plan.state?.state ?? rows.state, "running");
    assert.strictEqual(adopt.ready, rows.readiness.kind === "running");
  }
  checkReadiness(rows, seen, plan, recorded);
  if (plan.state?.state === "running") assert.ok(recorded || adopt !== null);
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
    assert.ok(recorded && open?.readyAt === null, "readiness belongs to the current unready run");
    if (plan.ready)
      assert.ok(
        rows.readiness.kind === "running" ||
          (rows.readiness.kind === "docker" && seen?.health === "healthy"),
      );
    else assert.strictEqual(rows.readiness.kind, "probe");
  }
};

const checkPaused = ({ rows, seen, at, memory, resumedAt }: State, plan: Decisions.Plan) => {
  if (rows.held && seen?.paused === true && plan.adopt === null && plan.close === null) {
    assert.strictEqual(plan.action._tag, "none", "a paused run is not probed");
    assert.isFalse(plan.readyLate, "a paused run is not late");
    assert.strictEqual(
      plan.memory.slot.readyBy,
      memory.slot.readyBy,
      "a pause leaves the deadline alone",
    );
  }
  if (plan.readyLate && resumedAt !== null)
    assert.isAtLeast(at, resumedAt + 20, "a resumed run gets the rest of its wait");
};

const checkPower = ({ rows, seen }: State, plan: Decisions.Plan) => {
  const { action } = plan;
  const running = seen?.running === true;
  if (rows.held)
    assert.ok(action._tag === "none" || action._tag === "probe", "operation owns power");
  if (plan.row === null) return;
  if (rows.intent !== null) {
    assert.strictEqual(plan.closeIntent, !running);
    if (running && !rows.held) assert.strictEqual(action._tag, "stop");
  } else assert.isFalse(plan.closeIntent);
  if (action._tag === "unpause" || action._tag === "stop") {
    assert.ok(running && action.containerId === seen.containerId);
    if (action._tag === "unpause") assert.ok(seen.paused && rows.wanted === "running");
    else
      assert.ok(
        rows.intent !== null ||
          rows.wanted === "stopped" ||
          rows.state === "halted" ||
          plan.state?.state === "halted",
      );
  }
};

const checkStart = ({ rows, seen, at, memory, recovering }: State, plan: Decisions.Plan) => {
  const { action, close, adopt } = plan;
  const open = rows.openRun;
  const running = seen?.running === true;
  if (action._tag !== "start") return;
  assert.ok(
    !running && rows.wanted === "running" && rows.intent === null && rows.state !== "halted",
  );
  assert.isFalse(recovering, "never start while the engine recovers");
  assert.ok((open === null || close !== null) && adopt === null, "one open run at launch");
  assert.ok(memory.due === null || memory.due <= at);
  assert.ok(Supervision.holdsSlot(memory, at));
  const restart = rows.lastRun?.cause === "crash" || rows.lastRun?.cause === "after OOM";
  const reuse = restart && !rows.configPending;
  assert.strictEqual(action.reuse, reuse);
  assert.strictEqual(action.applies, rows.configPending && restart && !reuse);
  for (const blocker of rows.blockers) {
    assert.ok(blocker._tag !== "queued");
    assert.ok(
      at >=
        (blocker._tag === "starting"
          ? blocker.readyBy
          : (memory.waitingSince ?? at) + rows.dependencyWaitMs),
    );
  }
};

const checkRecovering = ({ rows, memory, recovering }: State, plan: Decisions.Plan) => {
  if (plan.row !== "recovering") return;
  assert.isTrue(recovering);
  assert.strictEqual(rows.wanted, "running");
  assert.strictEqual(plan.action._tag, "none");
  assert.strictEqual(plan.state?.state ?? rows.state, "waiting");
  assert.strictEqual(plan.state?.cause ?? rows.cause, RECOVERING_CAUSE);
  assert.strictEqual(plan.memory.slot._tag, "none", "a recovering engine gives no start slot");
  if (plan.close === null) {
    assert.deepStrictEqual(plan.memory.crashes, memory.crashes, "waiting is not a crash");
    assert.strictEqual(plan.memory.due, memory.due, "waiting is not a failed start");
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
    assert.strictEqual(close.cause, "planned stop");
  } else if (shown === null) assert.strictEqual(close.cause, "unknown");
  else if (shown.rebooted) assert.strictEqual(close.cause, "engine restart");
  else if (shown.finishedAt === null) assert.strictEqual(close.cause, "unknown");
  else assert.strictEqual(close.cause, shown.oomKilled ? "after OOM" : "crash");
};

const checkBackoff = ({ rows, memory, at }: State, plan: Decisions.Plan) => {
  const { close, action } = plan;
  const crash = close?.cause === "crash" || close?.cause === "after OOM";
  const count = close?.cause === "unknown" ? 0 : memory.crashes.length + Number(crash);
  assert.strictEqual(plan.memory.crashes.length, count, "crashes in the window");
  assert.strictEqual(plan.memory.streak, count, "short run streak");
  assert.ok(count <= Supervision.POLICY.haltAfter);
  if (plan.state?.state === "halted") assert.strictEqual(count, Supervision.POLICY.haltAfter);
  if (crash) assert.strictEqual(plan.memory.crashes.at(-1), at);
  if (crash && rows.wanted === "running") {
    if (count === Supervision.POLICY.haltAfter) {
      assert.deepStrictEqual(plan.state, { state: "halted", cause: HALTED_CAUSE });
      assert.isNull(plan.memory.due);
    } else {
      const due =
        at +
        Math.min(
          Supervision.POLICY.backoffMaxMs,
          Supervision.POLICY.backoffBaseMs * 2 ** (count - 1),
        );
      assert.strictEqual(plan.memory.due, due);
      if (!rows.held) assert.strictEqual(plan.wakeAt, rows.intent === null ? due : at);
    }
  }
  if (rows.state === "halted" && rows.wanted === "running")
    assert.ok(plan.state === null && action._tag !== "start");
};

const openRun = (
  { rows, seen, at, memory, recovering, pausedAt, resumedAt }: State,
  { action, adopt }: Decisions.Plan,
): State[] => {
  const fresh = action._tag === "start" && !action.reuse;
  const readiness = fresh ? rows.savedReadiness : rows.readiness;
  const generation = rows.generation + 1;
  const startedAt = adopt?.engineStartedAt ?? nanos(at);
  const ready = adopt?.ready ?? readiness.kind === "running";
  if (action._tag === "start") assert.strictEqual(memory.slot.readyBy, at + readiness.timeoutMs);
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
    adopt === null ? Supervision.seen(Supervision.ran(memory), containerId, startedAt, at) : memory;
  return [
    {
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
      memory: ready
        ? { ...started, slot: { _tag: "none", readyBy: started.slot.readyBy } }
        : started,
      recovering,
      pausedAt,
      resumedAt,
    },
  ];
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
    memory: Supervision.extended(memory, pausedMs),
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

const grant = (state: State): State[] => {
  assert.strictEqual(state.memory.slot._tag, "queued");
  const memory = Supervision.granted(state.memory, state.at);
  assert.strictEqual(memory.slot._tag, "held");
  const awake = { ...state, memory };
  return state.at === now && memory.slot._tag === "held"
    ? [awake, { ...awake, at: memory.slot.readyBy }]
    : [awake];
};

const advance = (state: State, plan: Decisions.Plan): State[] => {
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
  if (rows.held && state.pausedAt !== null) return [resumed(next, state.pausedAt)];
  if (rows.held) return [{ ...next, rows: { ...after, held: false } }];
  if (action._tag === "stop") return [stopped(next, action.containerId)];
  if (action._tag === "unpause" && seen !== null)
    return [{ ...next, seen: { ...seen, paused: false } }];
  if (plan.row === "queued") return grant(next);
  if (plan.row === "recovering") {
    assert.isNull(plan.wakeAt, "the engine's recovery wakes every unit once it ends");
    return [{ ...next, recovering: false }];
  }
  if (plan.row === "waitingOnDependencies" && plan.wakeAt === null) {
    assert.strictEqual(rows.blockers[0]?._tag, "queued");
    return [{ ...next, rows: { ...after, blockers: [] } }];
  }
  if (action._tag === "probe" && open !== null && memory.readyLate) {
    return [
      {
        ...next,
        rows: { ...after, openRun: { ...open, readyAt: at } },
        memory: { ...memory, slot: { _tag: "none", readyBy: memory.slot.readyBy }, probedAt: null },
      },
    ];
  }
  return wake(next, plan);
};

const wake = (next: State, plan: Decisions.Plan): State[] => {
  const { rows, seen, memory, at } = next;
  const open = rows.openRun;
  if (plan.row === "steady" && open !== null && open.readyAt !== null && Decisions.isQuiet(plan)) {
    assert.ok(
      seen?.running && !seen.paused && rows.state === "running" && rows.wanted === "running",
    );
    assert.isNull(rows.intent);
    assert.ok(open.containerId === seen.containerId && open.engineStartedAt === seen.startedAt);
    assert.strictEqual(memory.slot._tag, "none");
    return [exited(next, "crash"), exited(next, "oom")];
  }
  if (plan.ready) return [next];
  if (plan.wakeAt !== null) {
    assert.ok(plan.wakeAt >= at);
    const healthy = memory.readyLate && rows.readiness.kind === "docker" && seen !== null;
    return [{ ...next, at: plan.wakeAt, seen: healthy ? { ...seen, health: "healthy" } : seen }];
  }
  if (!Decisions.isQuiet(plan)) return [next];
  assert.ok(
    seen?.running !== true && open === null && rows.intent === null,
    "stopped without a run or intent",
  );
  assert.ok((rows.wanted === "stopped" && rows.state === "stopped") || rows.state === "halted");
  return [];
};

const decided = ({ rows, seen, memory, at, recovering }: State) =>
  Decisions.decide(rows, seen, { recovering }, memory, { mono: at, wall: at });

const describe = (state: State) => {
  const { rows, seen, memory, at, recovering, pausedAt } = state;
  const plan = decided(state);
  return `${at} ${rows.readiness.kind} recovering=${recovering} pausedAt=${pausedAt ?? "-"} pending=${rows.configPending} blocker=${rows.blockers[0]?._tag} ${rows.wanted}/${rows.state} held=${rows.held} intent=${rows.intent?.containerId ?? "-"} seen=${seen?.containerId ?? "-"}:${seen === null ? "missing" : seen.paused ? "paused" : seen.running ? "running" : seen.exitCode} open=${rows.openRun?.containerId ?? "-"} crashes=${memory.streak} -> ${plan.row}/${plan.action._tag}`;
};

const reached = new Set<Decisions.Row | null>();

const next = (state: State) => {
  const plan = decided(state);
  reached.add(plan.row);
  checkRun(state, plan);
  checkPower(state, plan);
  checkStart(state, plan);
  checkRecovering(state, plan);
  checkPaused(state, plan);
  checkCause(state, plan);
  checkBackoff(state, plan);
  return advance(state, plan);
};

it("exhausts reconciler passes through release, readiness, crash backoff and halt", () => {
  let states = 0;
  for (const kind of ["running", "docker", "probe"] as const) {
    states += explore({
      initial: initial({ kind, intervalMs: 10, timeoutMs: 20 }),
      next,
      describe,
      maxDepth: 48,
      acyclic: true,
    });
  }
  assert.isAtLeast(states, 40_000);
  assert.includeMembers([...reached], ["recovering", "start"]);
});

/** When a run's `die` comes: `[]` for never, which leaves the light pass to find its end. */
const DELIVERIES = { "at once": [0], late: [6000], never: [], twice: [0, 9000] } as const;
type Delivery = keyof typeof DELIVERIES;

const LIGHT_PASS_MS = 30_000;

type Rule = (
  rows: Decisions.Rows,
  seen: Decisions.ObservedContainer,
  at: number,
  memory: Supervision.Memory,
  died: { readonly at: number; readonly told: boolean },
) => Decisions.Plan | null;

const byContainer: Rule = (rows, seen, at, memory) =>
  Decisions.decide(rows, seen, { recovering: false }, memory, { mono: at, wall: at });

/** The rule this one replaced: an end nobody told of within five seconds is unknown. */
const byEvent: Rule = (rows, seen, at, memory, died) => {
  if (died.told) return byContainer(rows, seen, at, memory, died);
  return at - died.at < 5000
    ? null
    : byContainer(rows, { ...seen, finishedAt: null }, at, memory, died);
};

interface Life {
  readonly at: number;
  readonly rows: Decisions.Rows;
  readonly memory: Supervision.Memory;
  readonly wakes: ReadonlyArray<number>;
  readonly causes: ReadonlyArray<string>;
}

const recorded = (
  { rows, memory: before, causes }: Life,
  plan: Decisions.Plan | null,
  at: number,
  wakes: ReadonlyArray<number>,
): Life => {
  if (plan === null) return { at, rows, memory: before, wakes, causes };
  const { close, memory, row, state, wakeAt } = plan;
  const next = {
    at,
    rows: {
      ...rows,
      ...state,
      lastRun: close ?? rows.lastRun,
      openRun: close === null ? rows.openRun : null,
    },
    causes: close === null ? causes : [...causes, close.cause],
  };
  if (row === "queued") {
    return { ...next, memory: Supervision.granted(memory, at), wakes: [...wakes, at + 1] };
  }
  return { ...next, memory, wakes: wakeAt === null ? wakes : [...wakes, wakeAt] };
};

/** Runs the unit once, for a second, then passes until its next start or its halt. */
const ran = (rule: Rule, life: Life, end: "crash" | "oom", delivery: Delivery): Life => {
  const startedAt = nanos(life.at);
  const generation = life.rows.generation + 1;
  const run = { runId, containerId: live.containerId, generation, engineStartedAt: startedAt };
  const openRun = { ...run, startedAt: life.at, readyAt: life.at, readyBy: null, probe: null };
  const diedAt = life.at + 1000;
  const seen = ended({ ...live, startedAt }, end, diedAt);
  const dies = DELIVERIES[delivery].map((delay) => diedAt + delay);
  let next: Life = {
    ...life,
    rows: { ...life.rows, generation, openRun, state: "running", cause: null },
    wakes: [...life.wakes, ...dies, diedAt + LIGHT_PASS_MS, diedAt + 2 * LIGHT_PASS_MS],
  };
  while (next.rows.state !== "halted") {
    const at = Math.max(diedAt, Math.min(...next.wakes));
    const wakes = next.wakes.filter((wake) => wake > at);
    const told = next.rows.openRun === null || dies.some((die) => die <= at);
    const plan = rule(next.rows, seen, at, next.memory, { at: diedAt, told });
    next = recorded(next, plan, at, plan === null ? [...wakes, at + 1000] : wakes);
    if (plan?.action._tag === "start") return { ...next, memory: Supervision.ran(next.memory) };
  }
  return next;
};

/** What three runs that end as `ends` say leave the unit with. */
const lived = (rule: Rule, ends: ReadonlyArray<readonly ["crash" | "oom", Delivery]>) => {
  const readiness = { kind: "running", intervalMs: 10, timeoutMs: 20 } as const;
  const born: Life = {
    at: now,
    rows: {
      unitId,
      wanted: "running",
      held: false,
      intent: null,
      configPending: false,
      readiness,
      savedReadiness: readiness,
      blockers: [],
      dependencyWaitMs: 50,
      openRun: null,
      generation: 0,
      lastRun: null,
      state: "starting",
      cause: null,
    },
    memory: Supervision.EMPTY,
    wakes: [],
    causes: [],
  };
  const { causes, rows } = Arr.reduce(ends, born, (life, [end, delivery]) =>
    ran(rule, life, end, delivery),
  );
  return { causes, state: rows.state };
};

const CAUSES = { crash: "crash", oom: "after OOM" } as const;

const lifetimes = Arr.flatMap(["crash", "oom"] as const, (end) =>
  Arr.map(["at once", "late", "never", "twice"] as const, (delivery) => [end, delivery] as const),
);

const survives = (rule: Rule) =>
  Arr.every(lifetimes, (first) =>
    Arr.every(lifetimes, (second) =>
      Arr.every(lifetimes, (third) => {
        const ends = [first, second, third];
        const { causes, state } = lived(rule, ends);
        return (
          state === "halted" &&
          Arr.join(causes, ",") ===
            Arr.join(
              Arr.map(ends, ([end]) => CAUSES[end]),
              ",",
            )
        );
      }),
    ),
  );

it("counts three crashes and halts, whether a die comes at once, late, never or twice", () => {
  assert.isTrue(survives(byContainer));
  assert.isFalse(survives(byEvent), "the model tells a rule that waits for the event");
});
