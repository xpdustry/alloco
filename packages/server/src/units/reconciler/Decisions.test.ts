import { Ids } from "@alloco/contract";
import { assert, it } from "@effect/vitest";

import { HALTED_CAUSE, QUEUED_CAUSE, RECOVERING_CAUSE, WAITING_CAUSE } from "./Causes.ts";
import * as Decisions from "./Decisions.ts";
import * as Supervision from "./Supervision.ts";

const SECOND = 1_000_000_000n;
const STARTED = 2000n * SECOND;
const ENDED = 2060n * SECOND;
const NOW: Decisions.Now = { wall: 3_000_000, mono: 10_000_000 };
const WAIT_MS = 300_000;
const DATABASE = Ids.UnitId.make("unt_01hzzzzzzzzzzzzzzzzzzzzzzd");

const open: Decisions.OpenRun = {
  runId: Ids.RunId.make("run_01hzzzzzzzzzzzzzzzzzzzzzzz"),
  containerId: "c1",
  generation: 1,
  engineStartedAt: STARTED,
  startedAt: 2_000_000,
  readyAt: 2_000_000,
  probe: null,
  readyBy: null,
  pausedAt: null,
};
const RUNNING: Decisions.Readiness = { kind: "running", intervalMs: 0, timeoutMs: WAIT_MS };
const PROBED: Decisions.Readiness = { kind: "probe", intervalMs: 2000, timeoutMs: WAIT_MS };
const HEALTH: Decisions.Readiness = { kind: "docker", intervalMs: 5000, timeoutMs: WAIT_MS };

const base: Decisions.Rows = {
  unitId: Ids.UnitId.make("unt_01hzzzzzzzzzzzzzzzzzzzzzzz"),
  wanted: "running",
  state: "running",
  cause: null,
  openRun: open,
  lastRun: null,
  generation: 1,
  intent: null,
  held: false,
  readiness: RUNNING,
  savedReadiness: RUNNING,
  blockers: [],
  dependencyWaitMs: WAIT_MS,
  configPending: false,
};
const off = { state: "stopped", openRun: null } as const;
const crashed = { ...off, lastRun: { exitedAt: 0, cause: "crash" } } as const;
const stop = (at: bigint) => ({
  containerId: "c1",
  reason: "Stopped.",
  at: Number(at / 1_000_000n),
});
const waitsFor = (blocker: Decisions.Blocker) => ({ ...off, blockers: [blocker] });

const live: Decisions.ObservedContainer = {
  containerId: "c1",
  running: true,
  paused: false,
  startedAt: STARTED,
  finishedAt: null,
  exitCode: null,
  oomKilled: false,
  rebooted: false,
  health: null,
};
const exited = { ...live, running: false, finishedAt: ENDED, exitCode: 1 };
const idle = { recovering: false, slot: true, slotFreeAt: null };
const full = { recovering: false, slot: false, slotFreeAt: NOW.mono + 5000 };

const crashes = (...ago: ReadonlyArray<number>) => ({
  restart: {
    ...Supervision.EMPTY.restart,
    crashes: ago.map((ms) => NOW.mono - ms),
    streak: ago.length,
  },
});

type Expected = Partial<
  Pick<Decisions.Plan, "row" | "ready" | "readyLate" | "resumedBy" | "slot">
> & {
  readonly state?: string;
  readonly ended?: Decisions.RunCause;
  readonly action?: string;
  readonly reuse?: boolean;
  /** In milliseconds from now. */
  readonly wakeIn?: number | null;
};
type Case = readonly [
  name: string,
  rows: Partial<Decisions.Rows>,
  seen: Decisions.ObservedContainer | null,
  expected: Expected,
  memory?: Partial<Supervision.Memory>,
  node?: Decisions.Node,
];

const cases: ReadonlyArray<Case> = [
  // How a run ended, and what follows.
  ["a crash backs off", {}, exited, { ended: "crash", state: "starting: Crashed.", wakeIn: 1000 }],
  ["a clean exit is a crash too", {}, { ...exited, exitCode: 0 }, { ended: "crash", wakeIn: 1000 }],
  ["out of memory", {}, { ...exited, oomKilled: true }, { ended: "after OOM", wakeIn: 1000 }],
  ["a second crash waits longer", {}, exited, { wakeIn: 2000 }, crashes(60_000)],
  [
    "a third crash in ten minutes halts",
    {},
    exited,
    { state: `halted: ${HALTED_CAUSE}`, action: "none", wakeIn: null },
    crashes(120_000, 60_000),
  ],
  ["an old crash does not count", {}, exited, { wakeIn: 4000 }, crashes(700_000, 60_000)],
  [
    "a crash after a long run starts over",
    {},
    exited,
    { wakeIn: 1000 },
    {
      ...crashes(700_000, 650_000),
      runSeen: { containerId: "c1", startedAt: STARTED, at: NOW.mono - 600_000 },
    },
  ],
  [
    "a recorded stop",
    { wanted: "stopped", intent: stop(ENDED) },
    exited,
    { row: "stopEnded", ended: "planned stop", state: "stopped: Stopped." },
  ],
  [
    "a halted server's container that alloco stops",
    { state: "halted", cause: HALTED_CAUSE, intent: stop(ENDED) },
    live,
    { row: "stopIntent", action: "stop", state: `halted: ${HALTED_CAUSE}` },
  ],
  [
    "a crash just before the stop was recorded",
    { wanted: "stopped", intent: stop(ENDED + SECOND) },
    exited,
    { ended: "crash", state: "stopped: Stopped." },
  ],
  [
    "a reboot is no crash",
    {},
    { ...exited, finishedAt: null, rebooted: true },
    { ended: "engine restart", row: "start", reuse: false },
  ],
  [
    "a crash of a container with a managed file in an old folder",
    crashed,
    { ...exited, staleManagedBind: true },
    { row: "start", reuse: false },
    crashes(60_000),
  ],
  ["a container that is gone", {}, null, { ended: "unknown", row: "start" }],
  [
    "a container started again by hand",
    {},
    { ...live, startedAt: ENDED },
    { ended: "unknown", row: "adopt" },
  ],
  // Whose word counts.
  ["a stop is carried out", { intent: stop(ENDED) }, live, { row: "stopIntent", action: "stop" }],
  ["held by an operation", { ...off, held: true }, live, { row: "held", action: "none" }],
  ["held and crashed", { held: true }, exited, { state: "stopped: Crashed.", action: "none" }],
  ["wanted stopped", { ...off, wanted: "stopped" }, live, { action: "stop" }],
  ["halted, started by hand", { ...off, state: "halted" }, live, { action: "stop" }],
  ["halted", { ...off, state: "halted" }, null, { action: "none" }],
  ["paused by hand", {}, { ...live, paused: true }, { action: "unpause" }],
  ["never started", { ...off, state: "new", wanted: "stopped" }, null, { state: "new" }],
  // What a start waits for.
  ["a start", off, null, { row: "start", reuse: false, slot: "take" }],
  ["a crash restart keeps its container", crashed, exited, { reuse: true }, crashes(5000)],
  [
    "a crash restart takes saved changes",
    { ...crashed, configPending: true },
    exited,
    { row: "start", reuse: false },
    crashes(5000),
  ],
  [
    "the engine recovers",
    off,
    null,
    { state: `waiting: ${RECOVERING_CAUSE}` },
    {},
    { ...idle, recovering: true },
  ],
  [
    "a dependency that is off",
    waitsFor({ _tag: "idle", unitId: DATABASE }),
    null,
    { state: `waiting: ${WAITING_CAUSE}`, wakeIn: WAIT_MS },
  ],
  [
    "a dependency that starts",
    waitsFor({ _tag: "starting", unitId: DATABASE, readyBy: NOW.mono + 50 }),
    null,
    { wakeIn: 50 },
  ],
  [
    "a dependency that waits itself",
    waitsFor({ _tag: "queued", unitId: DATABASE }),
    null,
    { row: "waitingOnDependencies", wakeIn: null },
  ],
  [
    "a dependency given up on",
    waitsFor({ _tag: "idle", unitId: DATABASE }),
    null,
    { row: "start" },
    { waitingSince: NOW.mono - WAIT_MS },
  ],
  [
    "told to start anyway",
    waitsFor({ _tag: "queued", unitId: DATABASE }),
    null,
    { row: "start", slot: "free" },
    { startAnyway: true },
  ],
  ["no slot is free", off, null, { state: `waiting: ${QUEUED_CAUSE}`, wakeIn: 5000 }, {}, full],
  ["a person's start needs none", off, null, { slot: "free" }, { manual: "person:me" }, full],
  // Readiness.
  ["ready once it runs", { openRun: { ...open, readyAt: null } }, live, { ready: true }],
  [
    "asked while it is not ready",
    { openRun: { ...open, readyAt: null }, readiness: PROBED },
    live,
    { action: "probe", slot: "keep", wakeIn: 2000 },
    { readyBy: NOW.mono + WAIT_MS },
  ],
  [
    "late",
    { openRun: { ...open, readyAt: null }, readiness: PROBED },
    live,
    { readyLate: true, slot: "free", wakeIn: 30_000 },
    { readyBy: NOW.mono },
  ],
  [
    "late, as an earlier pass told already",
    { openRun: { ...open, readyAt: null }, readiness: PROBED },
    live,
    { readyLate: false, slot: "free" },
    { readyBy: NOW.mono, readyLate: true },
  ],
  [
    "a deadline its row recorded",
    { openRun: { ...open, readyAt: null, readyBy: NOW.wall + 700 }, readiness: PROBED },
    live,
    { readyLate: false, wakeIn: 700 },
  ],
  [
    "paused with 700 ms left, and running again since",
    {
      openRun: {
        ...open,
        readyAt: null,
        readyBy: NOW.wall - 4300,
        pausedAt: NOW.wall - 5000,
      },
      readiness: PROBED,
    },
    live,
    { readyLate: false, slot: "keep", resumedBy: NOW.wall + 700, wakeIn: 700 },
    { readyBy: NOW.mono - 4300 },
  ],
  [
    "its image reports healthy",
    { openRun: { ...open, readyAt: null }, readiness: HEALTH },
    { ...live, health: "healthy" },
    { ready: true },
  ],
  [
    "its image reports nothing",
    { openRun: { ...open, readyAt: null }, readiness: HEALTH },
    live,
    { ready: false },
  ],
];

it.each(cases.map((kase) => ({ name: kase[0], kase })))("$name", ({ kase }) => {
  const [, changes, seen, expected, memory = {}, node = idle] = kase;
  const rows = { ...base, ...changes };
  const plan = Decisions.decide(rows, seen, node, { ...Supervision.EMPTY, ...memory }, NOW);
  const { state, cause } = plan.state ?? rows;
  const { action, close, wakeAt } = plan;
  const actual: Record<string, unknown> = {
    ...plan,
    state: cause === null ? state : `${state}: ${cause}`,
    ended: close?.cause,
    action: action._tag,
    reuse: action._tag === "start" ? action.reuse : undefined,
    wakeIn: wakeAt === null ? null : wakeAt - NOW.mono,
  };
  assert.deepInclude(actual, expected);
});

it("ends no run before it started, though the clock was set back", () => {
  const seen = { ...exited, finishedAt: STARTED - SECOND };
  const plan = Decisions.decide(base, seen, idle, Supervision.EMPTY, NOW);
  assert.strictEqual(plan.close?.exitedAt, open.startedAt);
});

it("uses up a person's start once the server runs", () => {
  const memory = { ...Supervision.EMPTY, manual: "person:me" };
  const running = Decisions.decide(base, live, idle, memory, NOW);
  assert.isNull(running.memory.manual);
  const waiting = Decisions.decide({ ...base, ...off }, null, idle, memory, NOW);
  assert.strictEqual(waiting.memory.manual, "person:me");
});
