import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";

import { ENDED_CAUSE, HALTED_CAUSE, QUEUED_CAUSE, WAITING_CAUSE } from "./Causes.ts";
import * as Decisions from "./Decisions.ts";
import * as Supervision from "./Supervision.ts";

const UNIT = Ids.UnitId.make("unt_01hzzzzzzzzzzzzzzzzzzzzzzz");
const RUN = Ids.RunId.make("run_01hzzzzzzzzzzzzzzzzzzzzzzz");
const CONTAINER = "c-applied";
const SECOND = 1_000_000_000n;
/** Docker's clock, in nanoseconds: the daemon started at 1000 s, the run at 2000 s. */
const DAEMON = 1000n * SECOND;
const STARTED = 2000n * SECOND;
const NOW: Decisions.Now = { wall: 3_000_000, mono: 50_000 };
const WATCHING: Decisions.Engine = { daemonStartedAt: DAEMON, watchedSince: DAEMON + SECOND };

const open: Decisions.OpenRun = {
  runId: RUN,
  containerId: CONTAINER,
  generation: 1,
  engineStartedAt: STARTED,
  startedAt: 2_000_000,
  readyAt: 2_000_000,
  probe: null,
  readyBy: null,
};

const READY_WAIT_MS = 300_000;
/** A run whose start got its turn at `NOW`. */
const unready: Decisions.OpenRun = { ...open, readyAt: null, readyBy: NOW.wall + READY_WAIT_MS };
const RUNNING: Decisions.Readiness = { kind: "running", intervalMs: 0, timeoutMs: READY_WAIT_MS };
const PROBED: Decisions.Readiness = { kind: "probe", intervalMs: 2000, timeoutMs: READY_WAIT_MS };
const HEALTH: Decisions.Readiness = { kind: "docker", intervalMs: 5000, timeoutMs: READY_WAIT_MS };
const DATABASE = Ids.UnitId.make("unt_01hzzzzzzzzzzzzzzzzzzzzzzd");
const CACHE = Ids.UnitId.make("unt_01hzzzzzzzzzzzzzzzzzzzzzzc");
/** A start somebody asked for, and an automatic one the node gave a start slot. */
const ASKED: Supervision.Memory = { ...Supervision.EMPTY, manual: true };
const GRANTED: Supervision.Memory = {
  ...Supervision.EMPTY,
  slot: "held",
  readyBy: NOW.mono + READY_WAIT_MS,
};
const at = (mono: number): Decisions.Now => ({ wall: NOW.wall, mono });

/** Rows of a unit whose saved process is the applied one, unless `savedReadiness` says otherwise. */
const rows = (overrides: Partial<Decisions.Rows> = {}): Decisions.Rows => ({
  savedReadiness: overrides.readiness ?? RUNNING,
  unitId: UNIT,
  wanted: "running",
  state: "running",
  cause: null,
  openRun: open,
  lastRun: null,
  generation: 1,
  intent: null,
  held: false,
  readiness: RUNNING,
  blockers: [],
  dependencyWaitMs: READY_WAIT_MS,
  configPending: false,
  ...overrides,
});

const runningSeen = (
  overrides: Partial<Decisions.ObservedContainer> = {},
): Decisions.ObservedContainer => ({
  containerId: CONTAINER,
  running: true,
  paused: false,
  startedAt: STARTED,
  finishedAt: null,
  exitCode: null,
  oomKilled: false,
  health: null,
  ...overrides,
});

const exited = (exitCode: number, overrides: Partial<Decisions.ObservedContainer> = {}) =>
  runningSeen({ running: false, finishedAt: STARTED + 60n * SECOND, exitCode, ...overrides });

const event = (
  action: Supervision.Evidence["action"],
  at: bigint,
  overrides: Partial<Supervision.Evidence> = {},
): Supervision.Evidence => ({
  containerId: CONTAINER,
  action,
  at,
  exitCode: null,
  terminating: action === "stop",
  ...overrides,
});

const withEvents = (...events: ReadonlyArray<Supervision.Evidence>): Supervision.Memory => ({
  ...Supervision.EMPTY,
  events,
});

const die = (exitCode: number, at = STARTED + 60n * SECOND) => event("die", at, { exitCode });

const decide = (
  r: Decisions.Rows,
  seen: Decisions.ObservedContainer | null,
  memory: Supervision.Memory = Supervision.EMPTY,
  engine: Decisions.Engine = WATCHING,
  now: Decisions.Now = NOW,
) => Decisions.decide(r, seen, engine, memory, now);

describe("lifecycle/reconciler/Decisions table", () => {
  it("stopIntent: a recorded stop whose container runs is stopped gracefully", () => {
    const plan = decide(
      rows({ intent: { containerId: CONTAINER, reason: "Stopped." } }),
      runningSeen(),
    );
    assert.strictEqual(plan.row, "stopIntent");
    assert.deepStrictEqual(plan.action, { _tag: "stop", containerId: CONTAINER });
    assert.deepStrictEqual(plan.state, { state: "stopping", cause: "Stopped." });
  });

  it("stopEnded: a recorded stop seen through closes its run as planned", () => {
    const plan = decide(
      rows({ wanted: "stopped", intent: { containerId: CONTAINER, reason: "Deleted." } }),
      exited(143),
    );
    assert.strictEqual(plan.row, "stopEnded");
    assert.strictEqual(plan.close?.cause, "planned stop");
    assert.strictEqual(plan.close?.rule, "planned");
    assert.isTrue(plan.closeIntent);
    assert.deepStrictEqual(plan.state, { state: "stopped", cause: "Deleted." });
    assert.isNull(plan.wakeAt);
  });

  it("stopEnded: a restart the node died in starts on the next pass", () => {
    const plan = decide(
      rows({ intent: { containerId: CONTAINER, reason: "Restarting." } }),
      exited(143),
    );
    assert.strictEqual(plan.row, "stopEnded");
    assert.isTrue(plan.closeIntent);
    assert.strictEqual(plan.wakeAt, NOW.mono);
  });

  it("held: adopts what the operation started, and takes no action", () => {
    const plan = decide(
      rows({ held: true, openRun: null, state: "stopped" }),
      runningSeen({ startedAt: STARTED + SECOND }),
    );
    assert.strictEqual(plan.row, "held");
    assert.strictEqual(plan.adopt?.generation, 2);
    assert.deepStrictEqual(plan.action, { _tag: "none" });
  });

  it("held: a paused writer stays paused", () => {
    const plan = decide(rows({ held: true }), runningSeen({ paused: true }));
    assert.strictEqual(plan.row, "held");
    assert.deepStrictEqual(plan.action, { _tag: "none" });
    assert.isTrue(Decisions.isQuiet(plan));
  });

  it("held: a crash is recorded, stopped, no restart scheduled", () => {
    const plan = decide(rows({ held: true }), exited(1), withEvents(die(1)));
    assert.strictEqual(plan.close?.cause, "crash");
    assert.deepStrictEqual(plan.state, { state: "stopped", cause: "Crashed." });
    assert.deepStrictEqual(plan.action, { _tag: "none" });
  });

  it("runningWhileStopped: a run wanted stopped is stopped", () => {
    const plan = decide(
      rows({ wanted: "stopped", openRun: null, state: "stopped" }),
      runningSeen(),
    );
    assert.strictEqual(plan.row, "runningWhileStopped");
    assert.deepStrictEqual(plan.action, { _tag: "stop", containerId: CONTAINER });
    assert.isTrue(plan.drift);
  });

  it("stopped: nothing runs and nothing is wanted: stopped", () => {
    const plan = decide(rows({ wanted: "stopped", openRun: null, state: "waiting" }), null);
    assert.strictEqual(plan.row, "stopped");
    assert.deepStrictEqual(plan.state, { state: "stopped", cause: "Stopped." });
  });

  it("stopped: a unit already recorded stopped is a quiet pass", () => {
    const plan = decide(
      rows({ wanted: "stopped", openRun: null, state: "stopped", cause: "Stopped." }),
      exited(0),
    );
    assert.isTrue(Decisions.isQuiet(plan));
  });

  it("halted: stays halted, quietly; a run started by hand is stopped", () => {
    const halted = rows({ openRun: null, state: "halted", cause: HALTED_CAUSE });
    const idle = decide(halted, exited(1));
    assert.strictEqual(idle.row, "halted");
    assert.isTrue(Decisions.isQuiet(idle));
    const started = decide(halted, runningSeen({ startedAt: STARTED + SECOND }));
    assert.strictEqual(started.row, "halted");
    assert.strictEqual(started.action._tag, "stop");
    const paused = decide(halted, runningSeen({ startedAt: STARTED + SECOND, paused: true }));
    assert.strictEqual(paused.action._tag, "stop", "and paused, it is stopped, never unpaused");
  });

  it("restartedOutside: `docker restart` by hand is adopted and keeps running", () => {
    const restartedAt = STARTED + 61n * SECOND;
    const memory = withEvents(
      event("kill", STARTED + 59n * SECOND, { terminating: true }),
      die(143),
      event("start", restartedAt),
    );
    const plan = decide(rows(), runningSeen({ startedAt: restartedAt }), memory);
    assert.strictEqual(plan.close?.cause, "manual stop");
    assert.strictEqual(plan.row, "restartedOutside");
    assert.strictEqual(plan.adopt?.engineStartedAt, restartedAt);
    assert.deepStrictEqual(plan.action, { _tag: "none" });
    assert.isNull(plan.wanted);
    assert.isNull(plan.state, "running it was, running it is");
  });

  it("restartedOutside: a pass in a restart's gap waits for the start, then adopts", () => {
    const memory = withEvents(
      event("kill", STARTED + 59n * SECOND, { terminating: true }),
      die(143),
    );
    const gap = decide(rows(), exited(143), memory);
    assert.isNull(gap.row, "the first half of a restart is no stop yet");
    assert.isNull(gap.close);
    assert.strictEqual(gap.wakeAt, NOW.mono + 1000);
    const restartedAt = STARTED + 61n * SECOND;
    const after = decide(
      rows(),
      runningSeen({ startedAt: restartedAt }),
      Supervision.noted(gap.memory, event("start", restartedAt)),
      WATCHING,
      { wall: NOW.wall, mono: NOW.mono + 500 },
    );
    assert.strictEqual(after.row, "restartedOutside");
  });

  it("restartedOutside: alloco down through the restart adopts the run it finds", () => {
    const plan = decide(
      rows(),
      runningSeen({ startedAt: STARTED + 61n * SECOND }),
      Supervision.EMPTY,
      {
        daemonStartedAt: DAEMON,
        watchedSince: STARTED + 100n * SECOND,
      },
    );
    assert.strictEqual(plan.close?.cause, "unknown");
    assert.strictEqual(plan.row, "adopt");
    assert.isNull(plan.wanted);
  });

  it("stoppedOutside: `docker stop` by hand ends stopped, wanted stopped, freed", () => {
    const memory = withEvents(
      event("kill", STARTED + 59n * SECOND, { terminating: true }),
      die(143),
    );
    const gap = decide(rows(), exited(143), memory);
    const settled = decide(rows(), exited(143), gap.memory, WATCHING, {
      wall: NOW.wall,
      mono: NOW.mono + 3000,
    });
    assert.strictEqual(settled.row, "stoppedOutside");
    assert.strictEqual(settled.close?.cause, "manual stop");
    assert.strictEqual(settled.wanted, "stopped");
    assert.deepStrictEqual(settled.state, {
      state: "stopped",
      cause: ENDED_CAUSE["manual stop"],
    });
  });

  it("stoppedOutside: a container removed with its run needs no settling", () => {
    const memory = withEvents(
      event("kill", STARTED + 59n * SECOND, { terminating: true }),
      die(137),
    );
    const plan = decide(rows(), null, memory);
    assert.strictEqual(plan.row, "stoppedOutside");
  });

  it("stopped: a server never started stays new, saying nothing", () => {
    const plan = decide(rows({ wanted: "stopped", state: "new", openRun: null }), null);
    assert.strictEqual(plan.row, "stopped");
    assert.isNull(plan.state);
    assert.isTrue(Decisions.isQuiet(plan));
  });

  it("paused: a container paused outside an operation is unpaused", () => {
    const plan = decide(rows(), runningSeen({ paused: true }));
    assert.strictEqual(plan.row, "paused");
    assert.deepStrictEqual(plan.action, { _tag: "unpause", containerId: CONTAINER });
  });

  it("adopt: a run alloco started is recorded at the next generation", () => {
    const plan = decide(rows({ openRun: null, state: "starting", generation: 4 }), runningSeen());
    assert.strictEqual(plan.row, "adopt");
    assert.deepStrictEqual(plan.adopt, {
      containerId: CONTAINER,
      engineStartedAt: STARTED,
      generation: 5,
      ready: true,
      readyBy: null,
    });
    assert.deepStrictEqual(plan.state, { state: "running", cause: null });
  });

  it("adopt: a run started by hand while it is wanted running is its next run", () => {
    const plan = decide(
      rows({ openRun: null, state: "stopped", cause: "Crashed.", generation: 2 }),
      runningSeen(),
    );
    assert.strictEqual(plan.row, "adopt");
    assert.strictEqual(plan.adopt?.generation, 3);
    assert.deepStrictEqual(plan.action, { _tag: "none" });
  });

  it("steady: the recorded run runs: a quiet pass", () => {
    const plan = decide(rows(), runningSeen());
    assert.strictEqual(plan.row, "steady");
    assert.isTrue(Decisions.isQuiet(plan));
  });

  it("steady: an unconfirmed state is confirmed running", () => {
    const plan = decide(rows({ state: "starting" }), runningSeen());
    assert.deepStrictEqual(plan.state, { state: "running", cause: null });
  });

  it("backingOff: waits for its due time", () => {
    const memory = { ...Supervision.EMPTY, due: NOW.mono + 4000 };
    const plan = decide(
      rows({ openRun: null, state: "starting", cause: "Crashed." }),
      null,
      memory,
    );
    assert.strictEqual(plan.row, "backingOff");
    assert.strictEqual(plan.wakeAt, NOW.mono + 4000);
    assert.isTrue(Decisions.isQuiet(plan));
  });

  it("waitingOnDependencies: a dependency that is not starting is waited for five minutes", () => {
    const waiting = rows({
      openRun: null,
      state: "stopped",
      blockers: [{ _tag: "idle", unitId: DATABASE }],
    });
    const first = decide(waiting, null, ASKED);
    assert.strictEqual(first.row, "waitingOnDependencies");
    assert.deepStrictEqual(first.state, { state: "waiting", cause: WAITING_CAUSE });
    assert.strictEqual(first.wakeAt, NOW.mono + READY_WAIT_MS);
    assert.strictEqual(first.memory.slot, "none", "a unit waiting on others holds no start slot");
    const later = decide(waiting, null, first.memory, WATCHING, at(NOW.mono + READY_WAIT_MS));
    assert.strictEqual(later.row, "start");
    assert.deepStrictEqual(later.waitedOutFor, [DATABASE], "and says whom it gave up on");
    assert.isFalse(later.startAnyway);
  });

  it("startAnyway: a person's start ahead of its dependencies goes, once", () => {
    const waiting = rows({
      openRun: null,
      state: "waiting",
      blockers: [{ _tag: "idle", unitId: DATABASE }],
    });
    const asked = { ...Supervision.EMPTY, startAnyway: "person:alice", waitingSince: NOW.mono };
    const plan = decide(waiting, null, asked);
    assert.strictEqual(plan.row, "start");
    assert.isTrue(plan.startAnyway);
    assert.deepStrictEqual(plan.waitedOutFor, [], "nobody timed out: somebody decided");
    assert.isNull(plan.memory.startAnyway, "for this start only");
  });

  it("start: a fresh start after a person's start, a reuse after a crash", () => {
    const fresh = decide(
      rows({ openRun: null, state: "starting", lastRun: { exitedAt: 2_060_000, cause: "crash" } }),
      null,
      ASKED,
    );
    assert.deepStrictEqual(fresh.action, { _tag: "start", reuse: false, applies: false });
    assert.strictEqual(
      fresh.memory.readyBy,
      NOW.mono + READY_WAIT_MS,
      "its readiness wait is timed from here",
    );
    assert.isNull(fresh.state);
    const crashed = decide(
      rows({
        openRun: null,
        state: "starting",
        cause: "Crashed.",
        lastRun: { exitedAt: 2_060_000, cause: "crash" },
      }),
      exited(1),
      { ...GRANTED, streak: 1, due: NOW.mono },
    );
    assert.deepStrictEqual(crashed.action, { _tag: "start", reuse: true, applies: false });
    assert.strictEqual(crashed.memory.slot, "held", "its slot is kept until the run is ready");
    assert.isNull(crashed.state, "a crash restart keeps saying why");
  });

  it("start: a crash restart with its configuration changed since, as the policy says", () => {
    const pending = rows({
      openRun: null,
      state: "starting",
      cause: "Crashed.",
      lastRun: { exitedAt: 2_060_000, cause: "crash" },
      configPending: true,
    });
    const memory = { ...GRANTED, streak: 1, due: NOW.mono };
    const applied = decide(pending, exited(1), memory);
    assert.deepStrictEqual(
      applied.action,
      { _tag: "start", reuse: false, applies: true },
      "fresh, applying the saved changes, by default",
    );
    const reused = Decisions.decide(pending, exited(1), WATCHING, memory, NOW, {
      ...Supervision.POLICY,
      crashRestartWithPendingConfig: "reuse",
    });
    assert.deepStrictEqual(reused.action, { _tag: "start", reuse: true, applies: false });
    const migrated = decide(
      { ...pending, configPending: false },
      { ...exited(1), staleManagedBind: true },
      memory,
    );
    assert.deepStrictEqual(migrated.action, { _tag: "start", reuse: false, applies: false });
    const unchanged = decide({ ...pending, configPending: false }, exited(1), memory);
    assert.deepStrictEqual(
      unchanged.action,
      { _tag: "start", reuse: true, applies: false },
      "nothing pending: the container as it was",
    );
  });

  it("start: a start is given the wait of the process it starts, not of the one applied", () => {
    const LONGER = 10 * READY_WAIT_MS;
    const edited = rows({
      openRun: null,
      state: "stopped",
      readiness: PROBED,
      savedReadiness: { ...PROBED, timeoutMs: LONGER },
      configPending: true,
    });
    const queued = decide(edited, null);
    assert.strictEqual(queued.row, "queued");
    assert.strictEqual(queued.memory.readyWithinMs, LONGER);
    const asked = decide(edited, null, ASKED);
    assert.strictEqual(asked.action?._tag, "start");
    assert.strictEqual(asked.memory.readyBy, NOW.mono + LONGER);

    const crashed = {
      ...edited,
      state: "starting" as const,
      cause: "Crashed.",
      lastRun: { exitedAt: 2_060_000, cause: "crash" as const },
    };
    const memory = { ...ASKED, streak: 1, due: NOW.mono };
    const fresh = decide(crashed, exited(1), memory);
    assert.deepStrictEqual(fresh.action, { _tag: "start", reuse: false, applies: true });
    assert.strictEqual(fresh.memory.readyBy, NOW.mono + LONGER);
    const reused = Decisions.decide(crashed, exited(1), WATCHING, memory, NOW, {
      ...Supervision.POLICY,
      crashRestartWithPendingConfig: "reuse",
    });
    assert.deepStrictEqual(reused.action, { _tag: "start", reuse: true, applies: false });
    assert.strictEqual(
      reused.memory.readyBy,
      NOW.mono + READY_WAIT_MS,
      "the container as it was keeps the wait it was made with",
    );
  });
});

describe("lifecycle/reconciler/Decisions start queue", () => {
  const stopped = rows({ openRun: null, state: "stopped" });

  it("queued: an automatic start waits for a slot, and records why", () => {
    const plan = decide(stopped, null);
    assert.strictEqual(plan.row, "queued");
    assert.deepStrictEqual(plan.state, { state: "waiting", cause: QUEUED_CAUSE });
    assert.deepStrictEqual(plan.action, { _tag: "none" });
    assert.strictEqual(plan.memory.slot, "queued");
    assert.strictEqual(plan.memory.readyWithinMs, READY_WAIT_MS, "what its grant will give it");
    assert.isNull(plan.memory.readyBy, "no clock runs while it is queued");
    assert.isNull(plan.wakeAt, "the grant wakes it");
    const again = decide({ ...stopped, state: "waiting", cause: QUEUED_CAUSE }, null, plan.memory);
    assert.isTrue(Decisions.isQuiet(again), "queued passes write nothing");
  });

  it("queued: a granted slot starts the unit and stays its own", () => {
    const granted = Supervision.granted(decide(stopped, null).memory, NOW.mono - 1000);
    const plan = decide(stopped, null, granted);
    assert.strictEqual(plan.row, "start");
    assert.strictEqual(plan.memory.slot, "held");
    assert.strictEqual(
      plan.memory.readyBy,
      NOW.mono - 1000 + READY_WAIT_MS,
      "its deadline is the one its grant set, not moved by the pass that starts it",
    );
  });

  it("queued: a slot past its deadline is no longer the unit's, which queues again", () => {
    const overdue = { ...GRANTED, readyBy: NOW.mono };
    const plan = decide({ ...stopped, state: "waiting", cause: QUEUED_CAUSE }, null, overdue);
    assert.strictEqual(plan.row, "queued");
    assert.strictEqual(plan.memory.slot, "queued");
    assert.isNull(plan.memory.readyBy);
  });

  it("queued: a start somebody asked for jumps the queue and holds no slot", () => {
    const plan = decide(stopped, null, { ...ASKED, slot: "queued" });
    assert.strictEqual(plan.row, "start");
    assert.strictEqual(plan.memory.slot, "none");
  });

  it("queued: a start asked of a unit that runs is used up, so its crash restart queues", () => {
    const asked = Supervision.admitted(Supervision.EMPTY);
    const steady = decide(rows(), runningSeen(), asked);
    assert.strictEqual(steady.row, "steady");
    assert.isFalse(steady.memory.manual, "nothing was left to start");
    const crashed = decide(rows(), exited(1), {
      ...steady.memory,
      events: [die(1)],
    });
    assert.strictEqual(crashed.row, "backingOff");
    const due = crashed.memory.due ?? 0;
    const restart = decide(
      rows({ openRun: null, state: "starting", lastRun: { exitedAt: 2_060_000, cause: "crash" } }),
      null,
      crashed.memory,
      WATCHING,
      at(due),
    );
    assert.strictEqual(restart.row, "queued");
  });

  it("queued: a start asked of a unit held by an operation is used up once it runs", () => {
    const plan = decide(rows({ held: true }), runningSeen(), ASKED);
    assert.strictEqual(plan.row, "held");
    assert.isFalse(plan.memory.manual);
    const waiting = decide(rows({ held: true, openRun: null }), null, ASKED);
    assert.isTrue(waiting.memory.manual, "it has not started yet");
  });

  it("queued: start anyway jumps the queue too", () => {
    const asked = { ...Supervision.EMPTY, slot: "queued" as const, startAnyway: "person:alice" };
    const plan = decide({ ...stopped, state: "waiting", cause: QUEUED_CAUSE }, null, asked);
    assert.strictEqual(plan.row, "start");
    assert.isFalse(plan.startAnyway, "it waited for a slot, not for a dependency");
  });

  it("queued: a unit waiting on others gives its place back", () => {
    const blocked = { ...stopped, blockers: [{ _tag: "queued" as const, unitId: DATABASE }] };
    const plan = decide(blocked, null, GRANTED);
    assert.strictEqual(plan.row, "waitingOnDependencies");
    assert.strictEqual(plan.memory.slot, "none");
    assert.isNull(plan.wakeAt, "a queued dependency runs no clock");
  });

  it("a stop takes the unit out of the queue and frees its slot", () => {
    for (const slot of ["queued", "held"] as const) {
      const plan = decide(rows({ openRun: null, wanted: "stopped", state: "stopped" }), null, {
        ...Supervision.EMPTY,
        slot,
        readyWithinMs: slot === "queued" ? READY_WAIT_MS : null,
        readyBy: slot === "held" ? NOW.mono + READY_WAIT_MS : null,
      });
      assert.strictEqual(plan.row, "stopped");
      assert.strictEqual(plan.memory.slot, "none");
      assert.isNull(plan.memory.readyWithinMs);
      assert.isNull(plan.memory.readyBy);
    }
  });

  it("queued: what ran keeps its place in the budget while it waits, a start from stopped asks", () => {
    // Recorded running, its run closed, nothing runs: the node came back from a reboot.
    const rebooted = decide(rows({ openRun: null, state: "running" }), null);
    assert.strictEqual(rebooted.row, "queued");
    assert.isTrue(rebooted.memory.admitted, "a lowered budget never evicts what ran");
    const waited = decide(rows({ openRun: null, state: "waiting" }), null, rebooted.memory);
    assert.isTrue(waited.memory.admitted, "and it stays so while queued");
    const granted = decide(
      rows({ openRun: null, state: "waiting" }),
      null,
      Supervision.granted(waited.memory, NOW.mono),
    );
    assert.strictEqual(granted.row, "start");
    assert.isTrue(granted.memory.admitted, "the start does not ask again");

    assert.isFalse(decide(stopped, null).memory.admitted, "the pass admits it as it queues");
    const blocked = { ...stopped, blockers: [{ _tag: "queued" as const, unitId: DATABASE }] };
    const kept = decide(blocked, null, { ...Supervision.EMPTY, admitted: true });
    assert.strictEqual(kept.row, "waitingOnDependencies");
    assert.isTrue(kept.memory.admitted);
    const off = decide(rows({ openRun: null, wanted: "stopped", state: "waiting" }), null, {
      ...Supervision.EMPTY,
      admitted: true,
    });
    assert.isFalse(off.memory.admitted, "a start that is off holds nothing");
  });

  it("adopt: a container found running takes no slot", () => {
    const plan = decide(rows({ openRun: null, state: "starting" }), runningSeen(), {
      ...Supervision.EMPTY,
      slot: "queued",
    });
    assert.strictEqual(plan.row, "adopt");
    assert.strictEqual(plan.memory.slot, "none");
  });

  it("a crash gives the slot back before the restart queues", () => {
    const crashed = decide(rows(), exited(1), { ...GRANTED, events: [die(1)] });
    assert.strictEqual(crashed.row, "backingOff");
    assert.strictEqual(crashed.memory.slot, "none");
    assert.isNull(crashed.memory.readyBy);
  });
});

describe("lifecycle/reconciler/Decisions dependencies", () => {
  const blocked = (...blockers: ReadonlyArray<Decisions.Blocker>) =>
    rows({ openRun: null, state: "stopped", blockers });

  it("a dependency that has its turn is given until its own readiness wait ends", () => {
    const readyBy = NOW.mono + 40_000;
    const waiting = blocked({ _tag: "starting", unitId: DATABASE, readyBy });
    const first = decide(waiting, null, ASKED);
    assert.strictEqual(first.row, "waitingOnDependencies");
    assert.strictEqual(first.wakeAt, readyBy);
    assert.isNull(first.memory.waitingSince, "the dependent's own clock does not run");
    const before = decide(waiting, null, first.memory, WATCHING, at(readyBy - 1));
    assert.strictEqual(before.row, "waitingOnDependencies");
    const after = decide(waiting, null, first.memory, WATCHING, at(readyBy));
    assert.strictEqual(after.row, "start");
    assert.deepStrictEqual(after.waitedOutFor, [DATABASE]);
  });

  it("no clock runs while the dependency is queued, however long", () => {
    const waiting = blocked({ _tag: "queued", unitId: DATABASE });
    const first = decide(waiting, null, ASKED);
    const muchLater = decide(waiting, null, first.memory, WATCHING, at(NOW.mono + 86_400_000));
    assert.strictEqual(muchLater.row, "waitingOnDependencies");
    assert.isNull(muchLater.wakeAt);
    assert.isTrue(
      Decisions.isQuiet(
        decide(
          { ...waiting, state: "waiting", cause: WAITING_CAUSE },
          null,
          first.memory,
          WATCHING,
          at(NOW.mono + 86_400_000),
        ),
      ),
    );
  });

  it("the clock starts when the dependency gets its slot, not when the dependent began to wait", () => {
    const queued = blocked({ _tag: "queued", unitId: DATABASE });
    const first = decide(queued, null, ASKED);
    const slotted = NOW.mono + 2 * READY_WAIT_MS;
    const starting = blocked({
      _tag: "starting",
      unitId: DATABASE,
      readyBy: slotted + READY_WAIT_MS,
    });
    const plan = decide(starting, null, first.memory, WATCHING, at(slotted + 1000));
    assert.strictEqual(plan.row, "waitingOnDependencies");
    assert.strictEqual(plan.wakeAt, slotted + READY_WAIT_MS);
  });

  it("waits for the slowest, and names only those that were late", () => {
    const waiting = blocked(
      { _tag: "starting", unitId: DATABASE, readyBy: NOW.mono + 10_000 },
      { _tag: "starting", unitId: CACHE, readyBy: NOW.mono + 30_000 },
    );
    const first = decide(waiting, null, ASKED);
    assert.strictEqual(first.wakeAt, NOW.mono + 10_000);
    const between = decide(waiting, null, first.memory, WATCHING, at(NOW.mono + 10_000));
    assert.strictEqual(between.row, "waitingOnDependencies");
    assert.strictEqual(between.wakeAt, NOW.mono + 30_000);
    // The database became ready meanwhile: only the cache is still a blocker.
    const late = blocked({ _tag: "starting", unitId: CACHE, readyBy: NOW.mono + 30_000 });
    const plan = decide(late, null, between.memory, WATCHING, at(NOW.mono + 30_000));
    assert.strictEqual(plan.row, "start");
    assert.deepStrictEqual(plan.waitedOutFor, [CACHE]);
  });

  it("an automatic start that waited out its dependencies still queues for a slot", () => {
    const waiting = blocked({ _tag: "starting", unitId: DATABASE, readyBy: NOW.mono });
    const queued = decide(waiting, null);
    assert.strictEqual(queued.row, "queued");
    assert.deepStrictEqual(queued.waitedOutFor, [], "nothing is said until it starts");
    const started = decide(waiting, null, Supervision.granted(queued.memory, NOW.mono));
    assert.strictEqual(started.row, "start");
    assert.deepStrictEqual(started.waitedOutFor, [DATABASE]);
  });

  it("a running unit is left alone whatever its dependencies do", () => {
    const plan = decide(rows({ blockers: [{ _tag: "idle", unitId: DATABASE }] }), runningSeen());
    assert.strictEqual(plan.row, "steady");
    assert.isTrue(Decisions.isQuiet(plan));
  });
});

describe("lifecycle/reconciler/Decisions readiness", () => {
  const started = GRANTED;
  const probed = rows({ openRun: unready, readiness: PROBED });

  it("running: a recorded run without a readiness check is ready as it is seen", () => {
    const plan = decide(rows({ openRun: unready }), runningSeen(), started);
    assert.isTrue(plan.ready);
    assert.strictEqual(plan.memory.slot, "none", "and its start slot is free");
    assert.isFalse(Decisions.isQuiet(plan), "the pass records it");
  });

  it("probe: an unready run is probed at its interval and keeps its slot", () => {
    const first = decide(probed, runningSeen(), started);
    assert.deepStrictEqual(first.action, { _tag: "probe" });
    assert.isFalse(first.ready);
    assert.strictEqual(first.memory.slot, "held");
    assert.strictEqual(first.wakeAt, NOW.mono + 2000);
    assert.isTrue(Decisions.isQuiet(first), "a probing pass writes nothing itself");
    const early = decide(probed, runningSeen(), first.memory, WATCHING, at(NOW.mono + 500));
    assert.deepStrictEqual(early.action, { _tag: "none" }, "an event in between does not probe");
    assert.strictEqual(early.wakeAt, NOW.mono + 2000);
    const due = decide(probed, runningSeen(), early.memory, WATCHING, at(NOW.mono + 2000));
    assert.deepStrictEqual(due.action, { _tag: "probe" });
  });

  it("probe: the wait running out frees the slot, says so once, and keeps probing slowly", () => {
    const deadline = NOW.mono + READY_WAIT_MS;
    const before = decide(probed, runningSeen(), started, WATCHING, at(deadline - 1));
    assert.isFalse(before.readyLate);
    assert.strictEqual(before.memory.slot, "held");
    assert.strictEqual(before.wakeAt, deadline - 1 + 2000 > deadline ? deadline : null);
    const late = decide(probed, runningSeen(), before.memory, WATCHING, at(deadline));
    assert.isTrue(late.readyLate);
    assert.strictEqual(late.memory.slot, "none");
    assert.isFalse(Decisions.isQuiet(late), "History is told");
    const after = decide(probed, runningSeen(), late.memory, WATCHING, at(deadline + 30_000));
    assert.isFalse(after.readyLate, "once");
    assert.deepStrictEqual(after.action, { _tag: "probe" }, "it may still become ready");
    assert.strictEqual(after.wakeAt, deadline + 60_000);
  });

  it("probe: a ready run is not probed again", () => {
    const plan = decide(rows({ readiness: PROBED }), runningSeen(), started);
    assert.deepStrictEqual(plan.action, { _tag: "none" });
    assert.isFalse(plan.ready);
    assert.strictEqual(plan.memory.slot, "none");
  });

  it("docker: ready once the image's HEALTHCHECK reports healthy", () => {
    const checked = rows({ openRun: unready, readiness: HEALTH });
    const starting = decide(checked, runningSeen({ health: "starting" }), started);
    assert.isFalse(starting.ready);
    assert.deepStrictEqual(starting.action, { _tag: "none" }, "docker inspect is the check");
    assert.deepStrictEqual(starting.probe, {
      ok: false,
      detail: "The image's HEALTHCHECK reports starting.",
    });
    assert.strictEqual(starting.wakeAt, NOW.mono + 5000);
    const same = decide(
      rows({ openRun: { ...unready, probe: starting.probe }, readiness: HEALTH }),
      runningSeen({ health: "starting" }),
      starting.memory,
      WATCHING,
      at(NOW.mono + 5000),
    );
    assert.isNull(same.probe, "the same answer is not recorded twice");
    assert.isTrue(Decisions.isQuiet(same));
    const healthy = decide(checked, runningSeen({ health: "healthy" }), starting.memory);
    assert.isTrue(healthy.ready);
    assert.strictEqual(healthy.memory.slot, "none");
  });

  it("docker: an image without a HEALTHCHECK never becomes ready, and says why", () => {
    const plan = decide(rows({ openRun: unready, readiness: HEALTH }), runningSeen(), started);
    assert.isFalse(plan.ready);
    assert.deepStrictEqual(plan.probe, { ok: false, detail: "The image has no HEALTHCHECK." });
  });

  it("adopt: an adopted run is ready only if running is all its readiness asks", () => {
    const adopted = decide(
      rows({ openRun: null, state: "starting", readiness: PROBED }),
      runningSeen(),
    );
    assert.strictEqual(adopted.adopt?.ready, false);
    assert.strictEqual(adopted.wakeAt, NOW.mono, "the next pass checks it");
    assert.strictEqual(adopted.memory.readyBy, NOW.mono + READY_WAIT_MS);
    assert.strictEqual(adopted.adopt?.readyBy, NOW.wall + READY_WAIT_MS, "kept on its run row");
    assert.strictEqual(adopted.memory.slot, "none");
  });

  it("probe: the deadline a start was given does not move when its wait is changed", () => {
    const longer = { ...probed, readiness: { ...PROBED, timeoutMs: 10 * READY_WAIT_MS } };
    const late = decide(longer, runningSeen(), started, WATCHING, at(NOW.mono + READY_WAIT_MS));
    assert.isTrue(late.readyLate);
    assert.strictEqual(late.memory.slot, "none");
  });

  it("probe: a run this process has no memory of keeps the deadline its row recorded", () => {
    const left = 30_000;
    const recorded = rows({
      openRun: { ...unready, readyBy: NOW.wall + left },
      readiness: PROBED,
    });
    const first = decide(recorded, runningSeen(), Supervision.EMPTY);
    assert.strictEqual(first.memory.readyBy, NOW.mono + left, "on this process's clock");
    assert.isFalse(first.readyLate);
    const late = decide(recorded, runningSeen(), first.memory, WATCHING, {
      wall: NOW.wall + left,
      mono: NOW.mono + left,
    });
    assert.isTrue(late.readyLate, "not a whole wait more");
  });

  it("a restart resets readiness: the new run is judged from its own start", () => {
    const crashed = decide(probed, exited(1), { ...started, events: [die(1)], probedAt: 5 });
    assert.isNull(crashed.memory.readyBy);
    assert.isNull(crashed.memory.probedAt);
    assert.isFalse(crashed.memory.readyLate);
  });

  it("healthy: a run that lasted says so once", () => {
    const seen = { containerId: CONTAINER, startedAt: STARTED, at: NOW.mono };
    const memory = { ...Supervision.EMPTY, runSeen: seen };
    const young = decide(rows(), runningSeen(), memory);
    assert.isFalse(young.healthy);
    assert.strictEqual(young.wakeAt, NOW.mono + Supervision.POLICY.healthyRunMs);
    const lasted = at(NOW.mono + Supervision.POLICY.healthyRunMs);
    const old = decide(rows(), runningSeen(), young.memory, WATCHING, lasted);
    assert.isTrue(old.healthy);
    const again = decide(rows(), runningSeen(), old.memory, WATCHING, lasted);
    assert.isFalse(again.healthy);
    assert.isNull(again.wakeAt);
  });
});

describe("lifecycle/reconciler/Decisions judge", () => {
  it("engineRestart: a run that began before the daemon did and ended as it went down", () => {
    const old = { ...open, engineStartedAt: DAEMON - 100n * SECOND };
    const plan = decide(
      rows({ openRun: old }),
      exited(137, { startedAt: old.engineStartedAt, finishedAt: DAEMON - SECOND }),
    );
    assert.strictEqual(plan.close?.rule, "engineRestart");
    assert.strictEqual(plan.row, "queued", "and the unit queues to start again");
  });

  it("engineRestart: an end heard as a stop, the daemon starting right after, is the engine's", () => {
    // Docker 29 publishes `kill`, `stop` and `die` for every container it stops going down.
    const old = { ...open, engineStartedAt: DAEMON - 100n * SECOND };
    const finished = DAEMON - SECOND;
    const seen = exited(143, { startedAt: old.engineStartedAt, finishedAt: finished });
    const heard = withEvents(
      event("kill", finished - SECOND, { terminating: true }),
      event("die", finished, { exitCode: 143 }),
    );
    const memory = { ...heard, exitSeenAt: NOW.mono };
    const later = { wall: NOW.wall, mono: NOW.mono + 3000 };
    const plan = decide(rows({ openRun: old }), seen, memory, WATCHING, later);
    assert.strictEqual(plan.close?.rule, "engineRestart");
    assert.strictEqual(plan.row, "queued");
  });

  it("engineRestart: a run that ended up to 30 s after the daemon's recorded start is the engine's", () => {
    const old = { ...open, engineStartedAt: DAEMON - 100n * SECOND };
    const endedAt = (finishedAt: bigint) =>
      decide(
        rows({ openRun: old }),
        exited(137, { startedAt: old.engineStartedAt, finishedAt }),
        withEvents(event("die", finishedAt, { exitCode: 137 })),
      ).close?.rule;
    assert.strictEqual(endedAt(DAEMON + 20n * SECOND), "engineRestart");
    assert.notStrictEqual(endedAt(DAEMON + 31n * SECOND), "engineRestart");
  });

  it("engineRestart: a run whose container went with the daemon, nothing left to inspect", () => {
    const old = { ...open, engineStartedAt: DAEMON - 100n * SECOND };
    const plan = decide(rows({ openRun: old }), null);
    assert.strictEqual(plan.close?.rule, "engineRestart");
    assert.strictEqual(plan.row, "queued");
  });

  it("unwatched: no stream across its end is an unknown end, and the unit starts again", () => {
    const plan = decide(rows(), exited(1), Supervision.EMPTY, {
      daemonStartedAt: DAEMON,
      watchedSince: STARTED + 100n * SECOND,
    });
    assert.strictEqual(plan.close?.rule, "unwatched");
    assert.strictEqual(plan.close?.cause, "unknown");
    assert.strictEqual(plan.row, "queued");
  });

  it("dieMissing: waits for the die a second at a time, then names the end unknown", () => {
    const waiting = decide(rows(), exited(1));
    assert.isNull(waiting.row);
    assert.isNull(waiting.close);
    assert.strictEqual(waiting.wakeAt, NOW.mono + 1000);
    const later = { wall: NOW.wall, mono: NOW.mono + 5000 };
    const gaveUp = decide(rows(), exited(1), waiting.memory, WATCHING, later);
    assert.strictEqual(gaveUp.close?.rule, "dieMissing");
  });

  it("waits up to 30 s for a broken events stream to come back before judging an end", () => {
    const down = { daemonStartedAt: DAEMON, watchedSince: null };
    const waiting = decide(rows(), exited(1), Supervision.EMPTY, down);
    assert.isNull(waiting.close);
    const later = { wall: NOW.wall, mono: NOW.mono + 30_000 };
    const judged = decide(rows(), exited(1), waiting.memory, down, later);
    assert.strictEqual(judged.close?.rule, "unwatched");
  });

  it("dieMissing: past its destroy, no die is coming: the end is unknown at once", () => {
    const destroyed = withEvents(event("destroy", STARTED + 10n * SECOND));
    const plan = decide(rows(), null, { ...destroyed, crashes: [1, 2], streak: 2 });
    assert.strictEqual(plan.close?.rule, "dieMissing");
    assert.strictEqual(plan.close?.cause, "unknown");
    // Not a crash, and the crashes before it no longer count towards a halt.
    assert.deepStrictEqual([plan.memory.crashes, plan.memory.streak], [[], 0]);
  });

  it("signalled: a terminating signal between start and die is a manual stop", () => {
    const memory = withEvents(
      event("kill", STARTED + 10n * SECOND, { terminating: true }),
      die(143),
    );
    const settled = { ...memory, exitSeenAt: NOW.mono - 3000 };
    const plan = decide(rows(), exited(143), settled);
    assert.strictEqual(plan.close?.cause, "manual stop");
  });

  it("signalled: a die left by the container's previous run is not this run's", () => {
    const memory = withEvents(
      die(1, STARTED - SECOND),
      event("kill", STARTED + 10n * SECOND, { terminating: true }),
      die(143),
    );
    const settled = { ...memory, exitSeenAt: NOW.mono - 3000 };
    assert.strictEqual(decide(rows(), exited(143), settled).close?.cause, "manual stop");
  });

  it("signalled: a signal before the run began, or that asks something, is not", () => {
    const memory = withEvents(
      event("kill", STARTED - SECOND, { terminating: true }),
      event("kill", STARTED + SECOND, { terminating: false }),
      die(1),
    );
    assert.strictEqual(decide(rows(), exited(1), memory).close?.cause, "crash");
  });

  it("oom: OOMKilled, or 137 with an oom event or a cgroup count past its baseline", () => {
    const killed = decide(rows(), exited(137, { oomKilled: true }), withEvents(die(137)));
    assert.strictEqual(killed.close?.cause, "after OOM");
    const evented = decide(
      rows(),
      exited(137),
      withEvents(event("oom", STARTED + 59n * SECOND), die(137)),
    );
    assert.strictEqual(evented.close?.cause, "after OOM");
    const sampled = Supervision.oomSampled(
      Supervision.oomSampled(withEvents(die(137)), {
        containerId: CONTAINER,
        generation: 1,
        oomKill: 2,
      }),
      { containerId: CONTAINER, generation: 1, oomKill: 3 },
    );
    assert.strictEqual(decide(rows(), exited(137), sampled).close?.cause, "after OOM");
    const child = decide(
      rows(),
      exited(1),
      withEvents(event("oom", STARTED + 59n * SECOND), die(1)),
    );
    assert.strictEqual(child.close?.cause, "crash", "a child's OOM, then an exit of its own");
  });

  it("oom: a SIGKILL nobody asked Docker for, the whole run heard, is the kernel's", () => {
    // Docker 29.7 says nothing of 1 kernel OOM kill in 10: no `oom` event, `OOMKilled` false.
    const unsaid = decide(rows(), exited(137), withEvents(die(137)));
    assert.strictEqual(unsaid.close?.cause, "after OOM");
    const joined = { daemonStartedAt: DAEMON, watchedSince: STARTED + SECOND };
    const partly = decide(rows(), exited(137), withEvents(die(137)), joined);
    assert.strictEqual(
      partly.close?.cause,
      "crash",
      "a signal before the stream opened is unheard",
    );
    const signalled = withEvents(
      event("kill", STARTED + 59n * SECOND, { terminating: true }),
      die(137),
    );
    const settled = { wall: NOW.wall, mono: NOW.mono + 3000 };
    const asked = decide(
      rows(),
      exited(137),
      { ...signalled, exitSeenAt: NOW.mono },
      WATCHING,
      settled,
    );
    assert.strictEqual(asked.close?.rule, "signalled", "a `docker kill` is a person's");
  });

  it("crash: a self-exit restarts after a back-off; the third in ten minutes halts", () => {
    const first = decide(rows(), exited(1), withEvents(die(1)));
    assert.strictEqual(first.close?.cause, "crash");
    assert.deepStrictEqual(first.state, { state: "starting", cause: "Crashed." });
    assert.strictEqual(first.memory.due, NOW.mono + 1000);
    assert.strictEqual(first.row, "backingOff");
    const second = decide(rows(), exited(1), withEvents(die(1)), WATCHING, {
      wall: NOW.wall,
      mono: NOW.mono + 2000,
    });
    const memory = { ...second.memory, crashes: [NOW.mono, NOW.mono + 1000] };
    const third = decide(rows(), exited(1), { ...memory, events: [die(1)] }, WATCHING, {
      wall: NOW.wall,
      mono: NOW.mono + 3000,
    });
    assert.deepStrictEqual(third.state, { state: "halted", cause: HALTED_CAUSE });
    assert.strictEqual(third.row, "halted");
  });

  it("a container gone with its run: judged on its die alone", () => {
    const memory = withEvents(die(1));
    const plan = decide(rows(), null, memory);
    assert.strictEqual(plan.close?.cause, "crash");
    assert.strictEqual(plan.close?.exitCode, 1);
  });
});

describe("lifecycle/reconciler/Supervision", () => {
  it("numbers the table's rows as the design does", () => {
    assert.deepStrictEqual(
      [
        Decisions.rowNumber("stopIntent"),
        Decisions.rowNumber("stoppedOutside"),
        Decisions.rowNumber("start"),
      ],
      [1, 5, 15],
    );
  });

  it("describes a plan as its unit.reconcile line names it", () => {
    const crashed = decide(rows(), exited(1), withEvents(die(1)));
    assert.deepStrictEqual(Decisions.described(crashed), {
      row: "12 backingOff",
      rule: "crash",
      action: "none",
    });
    const stop = decide(
      rows({ intent: { containerId: CONTAINER, reason: "Stopped." } }),
      runningSeen(),
    );
    assert.deepStrictEqual(Decisions.described(stop), {
      row: "1 stopIntent",
      rule: null,
      action: "stop",
    });
  });

  it("keeps the events a judgement reads: terminating signals, dies with their codes", () => {
    const of = (action: string, attributes: Record<string, string> = {}) =>
      Supervision.evidenceOf({ containerId: CONTAINER, action, timeNano: STARTED, attributes });
    assert.isNull(of("exec_start"));
    assert.isTrue(of("kill", { signal: "SIGTERM" })?.terminating);
    assert.isTrue(of("kill", { signal: "9" })?.terminating);
    // Ctrl-C and Ctrl-\ by name or number: `docker kill -s INT` stops a server as surely as TERM.
    for (const signal of ["SIGINT", "INT", "2", "SIGQUIT", "QUIT", "3"]) {
      assert.isTrue(of("kill", { signal })?.terminating, signal);
    }
    assert.isTrue(of("kill")?.terminating, "a signal Docker does not name ends the process");
    assert.isFalse(of("kill", { signal: "SIGUSR1" })?.terminating);
    assert.isTrue(of("stop")?.terminating);
    assert.strictEqual(of("die", { exitCode: "137" })?.exitCode, 137);
    assert.isNull(of("die", { exitCode: "" })?.exitCode ?? null);
  });

  it("forgets a judged run's events, keeping later runs' and other containers'", () => {
    let memory = Supervision.EMPTY;
    for (const evidence of [
      die(1),
      event("start", STARTED + 61n * SECOND),
      event("die", STARTED + 62n * SECOND, { containerId: "other" }),
    ]) {
      memory = Supervision.noted(memory, evidence);
    }
    const judged = Supervision.judged(memory, CONTAINER, STARTED + 60n * SECOND);
    assert.deepStrictEqual(
      judged.events.map((kept) => [kept.containerId, kept.action]),
      [
        [CONTAINER, "start"],
        ["other", "die"],
      ],
    );
  });

  it("starts what alloco counted over on a person's start", () => {
    const counted = { ...Supervision.EMPTY, crashes: [1, 2], streak: 2, due: 9, retries: 3 };
    const admitted = Supervision.admitted(counted);
    assert.deepStrictEqual(
      [admitted.crashes, admitted.streak, admitted.due, admitted.retries],
      [[], 0, null, 0],
    );
  });

  it("gives back the slot of an automatic start that a person's start takes over", () => {
    const deadline = { readyBy: 9000, readyWithinMs: null };
    for (const slot of ["queued", "held"] as const) {
      const admitted = Supervision.admitted({ ...Supervision.EMPTY, slot, ...deadline });
      assert.strictEqual(admitted.slot, "none");
      assert.isFalse(Supervision.holdsSlot(admitted, 0));
      assert.strictEqual(admitted.readyBy, 9000, "a run already up keeps its deadline");
    }
  });

  it("paces drift stops of one episode: at once, then 1 s, 2 s, doubling", () => {
    const first = Supervision.drifting(Supervision.EMPTY, 0);
    assert.isTrue(first.first);
    assert.strictEqual(first.stopAt, 0);
    const early = Supervision.drifting(first.memory, 500);
    assert.strictEqual(early.stopAt, 1000);
    assert.strictEqual(early.memory, first.memory, "waiting changes nothing");
    const second = Supervision.drifting(first.memory, 1000);
    assert.isFalse(second.first);
    const third = Supervision.drifting(second.memory, 1500);
    assert.strictEqual(third.stopAt, 3000);
  });

  it("starts the crash streak over after a healthy run", () => {
    const crash = Supervision.crashed(
      { ...Supervision.EMPTY, crashes: [0, 1], streak: 2 },
      { containerId: CONTAINER, startedAt: STARTED, lastedMs: 11 * 60_000 },
      20 * 60_000,
    );
    assert.isFalse(crash.halts);
    assert.strictEqual(crash.memory.streak, 1);
    assert.lengthOf(crash.memory.crashes, 1);
  });

  it("counts only the crashes of the last ten minutes towards a halt", () => {
    const crash = Supervision.crashed(
      { ...Supervision.EMPTY, crashes: [0, 6 * 60_000], streak: 2 },
      { containerId: CONTAINER, startedAt: STARTED, lastedMs: 4 * 60_000 },
      11 * 60_000,
    );
    assert.isFalse(crash.halts);
    assert.deepStrictEqual(crash.memory.crashes, [6 * 60_000, 11 * 60_000]);
  });

  it("retries a failed start 30 s, then doubling to 30 min", () => {
    let memory = Supervision.EMPTY;
    const waits: Array<number> = [];
    for (let i = 0; i < 8; i++) {
      memory = Supervision.startFailed(memory, 0);
      waits.push(memory.due ?? -1);
    }
    assert.deepStrictEqual(
      waits,
      [30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000],
    );
  });
});
