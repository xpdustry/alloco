/**
 * Generated schedules of what happens to a server (a person's start, stop and restart; crashes and
 * OOM kills; `docker stop` and `docker restart` by hand; the daemon restarting; a change saved to
 * its configuration; a person's start anyway; its readiness check starting or ceasing to answer;
 * time passing), then the properties that must hold once things settle. Run under both
 * crash-restart policies. A failing schedule is shrunk and printed with its seed:
 * `ALLOCO_MODEL_SEED=<seed>` replays it.
 *
 * The node grants one automatic start at a time here. Each schedule ends with a rival server the
 * node starts by itself: it runs only if the schedule's server gave the one start slot back, on
 * becoming ready, on its readiness wait running out, or on its start being off (`freed`).
 */
import * as NodeProcess from "node:process";

import type { Events, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import { Projects } from "#catalog/Projects.ts";
import { Units } from "#catalog/Units.ts";
import { Variables } from "#catalog/Variables.ts";
import { Engine } from "#engine/Engine.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import { Label } from "#engine/Labels.ts";
import type { ContainerId, ContainerInspect } from "#engine/Objects.ts";
import { EventBus } from "#events/EventBus.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import * as TestStore from "#store/TestStore.ts";

import * as EngineTime from "./EngineTime.ts";
import { QUEUED_CAUSE } from "./reconciler/Causes.ts";
import type * as Supervision from "./reconciler/Supervision.ts";
import * as TestLifecycle from "./TestLifecycle.ts";
import type * as UnitProbes from "./UnitProbes.ts";
import { UnitReconciler, type UnitView } from "./UnitReconciler.ts";

/** A whole number set on the command line, `null` if unset or not one. */
export const wholeOf = (text: string | undefined) => {
  const set = text === undefined || text.trim() === "" ? Number.NaN : Number(text);
  return Number.isSafeInteger(set) ? set : null;
};

// oxlint-disable-next-line effecttsgo/process-env -- a plain Vitest file: the long run's size comes from its command line
const env = (name: string) => wholeOf(NodeProcess.env[name]);

const runs = env("ALLOCO_MODEL_RUNS");
/** Schedules per policy: a long run sets `ALLOCO_MODEL_RUNS=1000`, both policies 2000 in all. */
const RUNS = runs !== null && runs > 0 ? runs : 50;
/** Any seed a failure printed, which is as often negative as not. */
const SEED = env("ALLOCO_MODEL_SEED");
/** The long run's ceiling: a thousand schedules take a few minutes. */
const LONG = 30 * 60_000;

type Property =
  | "truthful"
  | "oneRun"
  | "converges"
  | "counted"
  | "announced"
  | "recorded"
  | "respected"
  | "ready"
  | "freed"
  | "settles";

const STEPS = [
  ["start", 4],
  ["stop", 2],
  ["restart", 2],
  ["crash", 3],
  ["oom", 1],
  ["exitClean", 1],
  ["handStop", 1],
  ["handRestart", 1],
  ["daemonRestart", 1],
  ["saveConfig", 2],
  ["startAnyway", 1],
  ["open", 2],
  ["close", 1],
  ["tick", 4],
] as const;
type Step = (typeof STEPS)[number][0];

const TICKS = ["1 second", "5 seconds", "70 seconds", "11 minutes"] as const;
/** How long a pass waits on a container signalled from outside before calling it stopped. */
const RESTART_WINDOW_S = 3;

/** Each step as often as its weight: a schedule picks steps from here. */
const POOL = Arr.flatMap(STEPS, ([step, weight]) => Arr.replicate(step, weight));

const Pick = (size: number) =>
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(size - 1));

/** Steps, each with a roll that picks how long a tick is, or what is saved. */
const STEPS_OF = Arbitrary.array(
  Arbitrary.schema(Schema.Tuple([Pick(POOL.length), Pick(TICKS.length)])).pipe(
    Arbitrary.map(([at, roll]): readonly [Step, number] => [POOL[at] ?? "tick", roll]),
  ),
  { minLength: 3, maxLength: 10 },
);

interface Schedule {
  /** It starts after a server that never runs: it waits, times out, or is told to start anyway. */
  readonly waits: boolean;
  /** It is ready once a port answers, not once it runs: `open` and `close` decide the answer. */
  readonly listens: boolean;
  readonly steps: ReadonlyArray<readonly [Step, number]>;
}

const SCHEDULE = Arbitrary.all({
  waits: Arbitrary.schema(Schema.Boolean),
  listens: Arbitrary.schema(Schema.Boolean),
  steps: STEPS_OF,
});

const PORT = 25_565;
/** The addresses whose port answers a readiness check now. */
const answering = new Set<string>();
const probe: UnitProbes.Probe = (address, check) =>
  Effect.sync(() =>
    answering.has(address)
      ? { ok: true, detail: `Port ${check.port} accepts connections.` }
      : { ok: false, detail: `Port ${check.port} refused the connection.` },
  );

const ObservedRow = Schema.Struct({
  wanted_state: Schema.String,
  observed_state: Schema.NullOr(Schema.String),
  observed_cause: Schema.NullOr(Schema.String),
  open_runs: Schema.Int,
  ready_at: Schema.NullOr(Schema.Int),
  applied_container_id: Schema.NullOr(Schema.String),
});

const recordedOf = (unitId: Ids.UnitId) =>
  Effect.flatMap(ReadDb, (readDb) =>
    readDb.read(
      Effect.all(
        {
          row: SqlClient.SqlClient.use((sql) =>
            sql`
            SELECT u.wanted_state, u.observed_state, u.observed_cause,
              (SELECT count(*) FROM run r WHERE r.unit_id = u.id AND r.exited_at IS NULL)
                AS open_runs,
              (SELECT max(r.ready_at) FROM run r WHERE r.unit_id = u.id AND r.exited_at IS NULL)
                AS ready_at,
              u.applied_container_id
            FROM unit u WHERE u.id = ${unitId}
          `.pipe(Rows.one(ObservedRow)),
          ),
          counted: Effect.map(
            BudgetUsage.holds(),
            Arr.some((hold) => hold.unitId === unitId),
          ),
        },
        { concurrency: 1 },
      ).pipe(Effect.map(({ row, counted }): Recorded => ({ ...row, counted }))),
    ),
  );

/** The server container under the unit's name, as Docker shows it now. */
const shownOf = Effect.fn("shownOf")(function* (unitId: Ids.UnitId) {
  const engine = yield* Engine;
  const [server] = yield* engine.listContainers({ [Label.unit]: unitId, [Label.kind]: "server" });
  if (server === undefined) return null;
  return yield* engine.inspectContainer(server.id);
});

/** Runs `effect` to its end, moving the clock along; `false` if it never ends. */
const ends = Effect.fn("ends")(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const fiber = yield* effect.pipe(Effect.ignore, Effect.forkChild);
  const done = Effect.sync(() => fiber.pollUnsafe() !== undefined);
  for (let i = 0; i < 40; i++) {
    if (yield* done) return true;
    yield* TestClock.adjust("5 seconds");
  }
  if (yield* done) return true;
  yield* Fiber.interrupt(fiber);
  return false;
});

/** What each step does to the unit's container, if one runs; `false` if it never ends. */
const STEP: {
  readonly [S in Step]: (moment: {
    readonly world: TestLifecycle.World;
    readonly unitId: Ids.UnitId;
    readonly running: ContainerId | null;
    readonly address: string;
    readonly roll: number;
  }) => Effect.Effect<boolean, never, Engine | FakeEngineControl | UnitReconciler | Variables>;
} = {
  start: ({ world, unitId }) =>
    Effect.flatMap(UnitReconciler, (reconciler) => ends(reconciler.start(world.admin, unitId))),
  stop: ({ world, unitId }) =>
    Effect.flatMap(UnitReconciler, (reconciler) => ends(reconciler.stop(world.admin, unitId))),
  restart: ({ world, unitId }) =>
    Effect.flatMap(UnitReconciler, (reconciler) => ends(reconciler.restart(world.admin, unitId))),
  crash: ({ running }) => exits(running, { exitCode: 1 }),
  oom: ({ running }) => exits(running, { exitCode: 137, oomKilled: true }),
  exitClean: ({ running }) => exits(running, { exitCode: 0 }),
  handStop: ({ running }) => byHand(running, (engine, id) => engine.stopContainer(id, STOP)),
  handRestart: ({ running }) =>
    byHand(running, (engine, id) =>
      Effect.andThen(Effect.ignore(engine.stopContainer(id, STOP)), engine.startContainer(id)),
    ),
  // Docker (live-restore off) stops every container as it goes down, as `docker stop` does and
  // saying so; the watcher's next tick opens the events stream again.
  daemonRestart: () =>
    Effect.flatMap(FakeEngineControl, (control) =>
      control
        .restartDaemon()
        .pipe(
          Effect.andThen(
            Effect.flatMap(UnitReconciler, (reconciler) => Effect.orDie(reconciler.boot)),
          ),
          Effect.as(true),
        ),
    ),
  // What a person saves applies on the next fresh start: a crash restart's, under `fresh`.
  saveConfig: ({ world, unitId, roll }) =>
    Effect.flatMap(Variables, (variables) =>
      ends(
        variables.edit(world.admin, { kind: "unit", id: unitId }, [
          { op: "set", key: "MODE", kind: "value", value: `mode-${roll}` },
        ]),
      ),
    ),
  // "Stop waiting": refused unless the start waits on a server it starts after.
  startAnyway: ({ world, unitId }) =>
    Effect.flatMap(UnitReconciler, (reconciler) =>
      ends(reconciler.cancelWait(world.admin, unitId)),
    ),
  open: ({ address }) => Effect.sync(() => answering.add(address).has(address)),
  close: ({ address }) => Effect.sync(() => !answering.delete(address) || true),
  tick: ({ roll }) => Effect.as(TestClock.adjust(TICKS[roll] ?? "1 second"), true),
};

const STOP = { timeoutSeconds: 1 };

const exits = (running: ContainerId | null, outcome: { exitCode: number; oomKilled?: boolean }) =>
  running === null
    ? Effect.succeed(true)
    : Effect.flatMap(FakeEngineControl, (control) =>
        Effect.as(control.exit(running, outcome), true),
      );

const byHand = <E>(
  running: ContainerId | null,
  command: (engine: Engine["Service"], id: ContainerId) => Effect.Effect<void, E>,
) =>
  running === null
    ? Effect.succeed(true)
    : Effect.flatMap(Engine, (engine) => Effect.as(Effect.ignore(command(engine, running)), true));

const act = Effect.fn("act")(function* (
  world: TestLifecycle.World,
  unit: { readonly id: Ids.UnitId; readonly bridgeIp: string },
  step: Step,
  roll: number,
) {
  const shown = yield* shownOf(unit.id);
  const running = shown !== null && shown.state.running ? shown.id : null;
  const ended = yield* STEP[step]({
    world,
    unitId: unit.id,
    running,
    address: unit.bridgeIp,
    roll,
  });
  return { ended, handStopped: step === "handStop" && running !== null };
});

/** A person's power action after a `docker stop` by hand takes over from it. */
const POWER: ReadonlySet<Step> = new Set(["start", "stop", "restart", "handRestart"]);

/**
 * Lets restarts, back-offs, drift stops, the five minutes a start waits for what it starts after
 * and its turn in the start queue play out, and the unit's pass run.
 */
const settle = Effect.fn("model.settle")(function* (unitId: Ids.UnitId) {
  const reconciler = yield* UnitReconciler;
  for (let i = 0; i < 6; i++) {
    yield* TestClock.adjust("70 seconds");
    yield* ends(reconciler.reconcile(unitId));
  }
});

type Recorded = typeof ObservedRow.Type & { readonly counted: boolean };

/** What a seed ends with: Docker's container, the view, SQLite's rows and the events sent. */
interface Ending {
  readonly shown: ContainerInspect | null;
  readonly view: UnitView | null;
  readonly recorded: Recorded;
  readonly states: ReadonlyArray<{ readonly state: string; readonly cause: string | null }>;
  /** The last power event was a `docker stop` by hand, of a running container. */
  readonly handStopped: boolean;
  /** What its readiness check answers: `always` for a server that is ready once it runs. */
  readonly port: "always" | "now" | "never" | "before";
}

const runsIn = (ending: Ending) => ending.shown !== null && ending.shown.state.running;

/** The view's run is Docker's: same container, same `StartedAt`, and running says so. */
const namesTheRun = ({ shown, view }: Ending) => {
  const run = view?.run ?? null;
  if (shown === null || !shown.state.running) return run === null && view?.state !== "running";
  const startedAt = EngineTime.nanos(shown.state.startedAt);
  return (
    run !== null &&
    view?.state === "running" &&
    run.containerId === shown.id &&
    run.engineStartedAt === startedAt
  );
};

/** Each property: why it is broken, or `null`. */
const PROPERTIES: {
  readonly [P in Exclude<Property, "settles" | "freed">]: (ending: Ending) => string | null;
} = {
  // The view names the run Docker runs, and only that.
  truthful: (ending) =>
    namesTheRun(ending)
      ? null
      : `view ${ending.view?.state}/${ending.view?.run?.containerId ?? "-"}, Docker ${ending.shown?.state.status ?? "none"}`,
  oneRun: ({ recorded, ...ending }) =>
    recorded.open_runs <= 1 && (recorded.open_runs === 1) === runsIn({ recorded, ...ending })
      ? null
      : `${recorded.open_runs} open runs, Docker running: ${runsIn({ recorded, ...ending })}`,
  converges: (ending) => {
    const { recorded } = ending;
    const wantsRun = recorded.wanted_state === "running" && recorded.observed_state !== "halted";
    return wantsRun === runsIn(ending)
      ? null
      : `wanted ${recorded.wanted_state}, ${recorded.observed_state} (${recorded.observed_cause}), Docker running: ${runsIn(ending)}`;
  },
  // The budget counts what runs, and nothing of a unit stopped and wanted stopped.
  counted: (ending) => {
    if (runsIn(ending) && !ending.recorded.counted) return "runs, uncounted by the budget";
    const idle = ending.recorded.wanted_state === "stopped" && !runsIn(ending);
    return idle && ending.recorded.counted ? "wanted stopped, stopped, still counted" : null;
  },
  // A `docker stop` by hand is a person's stop: it stays stopped, and wanted stopped.
  respected: (ending) =>
    !ending.handStopped || (!runsIn(ending) && ending.recorded.wanted_state === "stopped")
      ? null
      : `stopped by hand, then wanted ${ending.recorded.wanted_state}, Docker running: ${runsIn(ending)}`,
  // Never running with a container it did not record: what "restart needed" compares against.
  recorded: (ending) =>
    !runsIn(ending) || ending.recorded.applied_container_id === ending.shown?.id
      ? null
      : `Docker runs ${ending.shown?.id}, recorded ${ending.recorded.applied_container_id}`,
  // Ready is of the run Docker runs, as recorded: at once if running is all it takes, once its
  // port answers otherwise, and never for a port that never did.
  ready: (ending) => {
    const readyAt = ending.view?.readyAt ?? null;
    if (readyAt !== ending.recorded.ready_at)
      return `view ready at ${readyAt}, recorded ${ending.recorded.ready_at}`;
    const ready = readyAt !== null;
    if (!runsIn(ending)) return ready ? "ready, with nothing running" : null;
    const expected = { always: true, now: true, never: false, before: ready }[ending.port];
    return ready === expected ? null : `runs, port answers ${ending.port}, ready: ${ready}`;
  },
  // One event per change, in order: the last one says what SQLite says.
  announced: ({ states, recorded }) => {
    const repeated = Arr.some(
      states,
      (event, i) =>
        i > 0 && states[i - 1]?.state === event.state && states[i - 1]?.cause === event.cause,
    );
    const last = Option.getOrNull(Arr.last(states));
    const behind =
      last !== null &&
      (last.state !== recorded.observed_state || last.cause !== recorded.observed_cause);
    return !repeated && !behind
      ? null
      : `${Arr.map(states, (event) => `${event.state} (${event.cause})`).join(" > ")} vs ${recorded.observed_state}`;
  },
};

const CHECKED = [
  "truthful",
  "oneRun",
  "converges",
  "counted",
  "announced",
  "recorded",
  "respected",
  "ready",
] as const;

/** Each property's failure on this seed, if any. */
const judgeSeed = Effect.fn("judgeSeed")(function* (
  unitId: Ids.UnitId,
  states: Ending["states"],
  handStopped: boolean,
  port: Ending["port"],
) {
  const reconciler = yield* UnitReconciler;
  const shown = yield* shownOf(unitId);
  const view = yield* reconciler.view(unitId);
  const recorded = yield* recordedOf(unitId);
  const ending: Ending = {
    shown,
    view: Option.getOrNull(view),
    recorded,
    states,
    handStopped,
    port,
  };
  return Arr.flatMap(CHECKED, (property) => {
    const why = PROPERTIES[property](ending);
    return why === null ? [] : [[property, why] as const];
  });
});

/** How long a start keeps its slot while its run is not ready: the node's default wait. */
const READY_WAIT = "301 seconds";

/** A server wanted running that nobody asked to start: the node owes it a start, and a slot. */
const owedStart = Effect.fn("model.owedStart")(function* (
  world: TestLifecycle.World,
  project: Ids.ProjectId,
  name: string,
  readiness?: { readonly type: "tcp"; readonly port: number },
) {
  const unit = yield* (yield* Units).create(world.admin, project, {
    name,
    kind: "game",
    limits: { cpuMillis: 100, memoryMiB: 64, pidsLimit: 64 },
  });
  yield* TestLifecycle.desire(unit.id, null, readiness);
  yield* TestStore.write(
    SqlClient.SqlClient.use(
      (sql) => sql`UPDATE unit SET wanted_state = 'running' WHERE id = ${unit.id}`,
    ),
  );
  return unit;
});

/** One pass queues an automatic start, the grant wakes it, the next starts it. */
const takesTurn = Effect.fn("model.takesTurn")(function* (unitId: Ids.UnitId) {
  const reconciler = yield* UnitReconciler;
  for (let i = 0; i < 3; i++) {
    yield* ends(reconciler.reconcile(unitId));
    yield* TestClock.adjust("1 second");
  }
  return yield* Effect.map(reconciler.view(unitId), Option.getOrNull);
});

/**
 * Why the node's one start slot is not free once `unitId` has settled, or `null`: a rival the
 * node starts by itself gets its turn, after the wait an unready run may still hold the slot for.
 */
const rivalStarts = Effect.fn("model.rivalStarts")(function* (
  world: TestLifecycle.World,
  project: Ids.ProjectId,
  unitId: Ids.UnitId,
  name: string,
) {
  const reconciler = yield* UnitReconciler;
  const view = yield* Effect.map(reconciler.view(unitId), Option.getOrNull);
  if (view !== null && view.run !== null && view.readyAt === null) {
    yield* TestClock.adjust(READY_WAIT);
    yield* ends(reconciler.reconcile(unitId));
  }
  const rival = yield* owedStart(world, project, name);
  const after = yield* takesTurn(rival.id);
  yield* ends(TestLifecycle.stopNow(rival.id));
  return after?.run === null || after === null
    ? `a rival's automatic start is ${after?.state ?? "unseen"} (${after?.cause ?? "-"})`
    : null;
});

/**
 * The schedules end with their server stopped as often as not, which frees the slot whatever
 * readiness did. Here the first run stays up throughout: only its becoming ready can free it.
 */
const readyFreesTheSlot = TestLifecycle.world(
  (world) =>
    Effect.gen(function* () {
      answering.clear();
      yield* TestLifecycle.limitStarts(1);
      const reconciler = yield* UnitReconciler;
      const project = yield* (yield* Projects).create(world.admin, world.org, { name: "turns" });
      const first = yield* owedStart(world, project.id, "first", { type: "tcp", port: PORT });
      const up = yield* takesTurn(first.id);
      assert.isNotNull(up?.run, "the first start had the slot to itself");
      assert.isNull(up?.readyAt, "its port does not answer yet");

      const rival = yield* owedStart(world, project.id, "rival");
      const queued = yield* takesTurn(rival.id);
      assert.deepStrictEqual(
        [queued?.state, queued?.cause, queued?.run],
        ["waiting", QUEUED_CAUSE, null],
        "an unready run holds the one slot",
      );

      answering.add(first.bridgeIp);
      yield* TestClock.adjust("2 seconds");
      yield* ends(reconciler.reconcile(first.id));
      const granted = yield* takesTurn(rival.id);
      assert.isNotNull(granted?.run, "the rival got the slot");
      const still = yield* Effect.map(reconciler.view(first.id), Option.getOrNull);
      assert.strictEqual(still?.run?.runId, up?.run?.runId, "the same run, never stopped");
      assert.isNotNull(still?.readyAt);
      assert.isTrue((yield* shownOf(first.id))?.state.running, "and its container still runs");
    }),
  { readiness: probe },
);

let made = 0;

/**
 * A project's subnet holds 253 servers, never freed here, and a schedule makes up to three (`d`,
 * `s`, the rival): a long run moves on to a new project every 25 schedules.
 */
const projects = new Map<number, Ids.ProjectId>();
const PER_PROJECT = 25;

const projectFor = Effect.fn("projectFor")(function* (world: TestLifecycle.World, run: number) {
  const slot = Math.floor(run / PER_PROJECT);
  const known = projects.get(slot);
  if (known !== undefined) return known;
  const made = yield* (yield* Projects).create(world.admin, world.org, { name: `m${slot}` });
  projects.set(slot, made.id);
  return made.id;
});

const runSchedule = Effect.fn("runSchedule")(function* (
  world: TestLifecycle.World,
  schedule: Schedule,
) {
  made += 1;
  const project = yield* projectFor(world, made);
  const units = yield* Units;
  const limits = { cpuMillis: 100, memoryMiB: 64, pidsLimit: 64 };
  const after = schedule.waits
    ? [(yield* units.create(world.admin, project, { name: `d${made}`, kind: "game", limits })).id]
    : [];
  const unit = yield* units.create(world.admin, project, {
    name: `s${made}`,
    kind: "game",
    limits,
    startsAfter: after,
  });
  yield* TestLifecycle.desire(
    unit.id,
    null,
    schedule.listens ? { type: "tcp", port: PORT } : undefined,
  );
  let answered = false;
  const bus = yield* EventBus;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const events = yield* bus.subscribe({});
      const failures = new Map<Property, string>();
      let handStopped = false;
      // Seconds the clock moved since that hand stop: a pass judges it once `docker restart`'s
      // window has passed. A daemon restart before then stops the container the same way, saying
      // the same: an engine restart, which runs it again.
      let judgedAfter = 0;
      for (const [step, roll] of schedule.steps) {
        const done = yield* act(world, unit, step, roll);
        answered ||= step === "open";
        if (done.handStopped) {
          handStopped = true;
          judgedAfter = 0;
        } else if (POWER.has(step)) handStopped = false;
        else if (step === "tick") judgedAfter += Duration.toSeconds(TICKS[roll] ?? "1 second");
        else if (step === "daemonRestart" && judgedAfter < RESTART_WINDOW_S) handStopped = false;
        if (!done.ended) {
          failures.set("settles", `${step} never ended`);
          break;
        }
      }
      yield* settle(unit.id);
      const signals = yield* Queue.clear(events);
      const states = Arr.flatMap(signals, (signal) => {
        if (signal._tag !== "event") return [];
        const event: Events.CommittedEvent = signal.event;
        return event.type === "unit.state" && event.resourceId === unit.id
          ? [{ state: event.data.state, cause: event.data.cause }]
          : [];
      });
      const port = !schedule.listens
        ? "always"
        : answering.has(unit.bridgeIp)
          ? "now"
          : answered
            ? "before"
            : "never";
      const broken = yield* judgeSeed(unit.id, states, handStopped, port);
      for (const [property, why] of broken) failures.set(property, why);
      const held = yield* rivalStarts(world, project, unit.id, `r${made}`);
      if (held !== null) failures.set("freed", held);
      // Out of the next schedule's way: stopped, by alloco.
      yield* ends(TestLifecycle.stopNow(unit.id));
      answering.delete(unit.bridgeIp);
      return Array.from(failures.entries());
    }),
  );
});

/** Every schedule generated holds every property, under `policy`. */
const holds = (policy: Supervision.Policy["crashRestartWithPendingConfig"]) =>
  TestLifecycle.world(
    (world) =>
      Effect.gen(function* () {
        projects.clear();
        answering.clear();
        yield* TestLifecycle.limitStarts(1);
        const result = yield* Arbitrary.checkEffect(
          SCHEDULE,
          (schedule) =>
            Effect.flatMap(runSchedule(world, schedule), (broken) =>
              broken.length === 0
                ? Effect.succeed(true)
                : Effect.fail(Arr.map(broken, ([property, why]) => `${property}: ${why}`)),
            ),
          { runs: RUNS, ...(SEED === null ? {} : { seed: SEED }) },
        );
        assert.isUndefined(Arbitrary.formatCheckFailure(result));
      }),
    { policy: { crashRestartWithPendingConfig: policy }, readiness: probe },
  );

const CRASHES: Readonly<Record<Supervision.Policy["crashRestartWithPendingConfig"], string>> = {
  fresh: "a crash applying saved changes",
  reuse: "a crash restarting the container as made",
};

/**
 * The model under `policy`, a property test file each: with `rival`, it also checks the one start
 * slot a run gives back once ready.
 */
export const suite = (
  policy: Supervision.Policy["crashRestartWithPendingConfig"],
  rival: boolean,
) =>
  layer(TestStore.platform, { buildPerTest: true })("lifecycle/UnitReconciler model", (it) => {
    if (rival) {
      it.effect(
        "gives a rival the start slot once the first run is ready, that run staying up",
        () => readyFreesTheSlot,
      );
    }
    it.effect(
      `holds its properties over ${RUNS} schedules, ${CRASHES[policy]}`,
      () => holds(policy),
      RUNS > 50 ? LONG : 30_000,
    );
  });
