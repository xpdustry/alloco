import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";

import { ENDED_CAUSE, HALTED_CAUSE } from "./Causes.ts";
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
};

const rows = (overrides: Partial<Decisions.Rows> = {}): Decisions.Rows => ({
  unitId: UNIT,
  wanted: "running",
  state: "running",
  cause: null,
  openRun: open,
  lastRun: null,
  generation: 1,
  intent: null,
  held: false,
  dependenciesRunning: true,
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

  it("waitingOnDependencies: waits up to two minutes, then starts anyway", () => {
    const waiting = rows({ openRun: null, state: "stopped", dependenciesRunning: false });
    const first = decide(waiting, null);
    assert.strictEqual(first.row, "waitingOnDependencies");
    assert.deepStrictEqual(first.state, {
      state: "waiting",
      cause: "Waiting for its dependencies.",
    });
    assert.strictEqual(first.wakeAt, NOW.mono + Decisions.DEPENDENCY_WAIT_MS);
    const later = { wall: NOW.wall, mono: NOW.mono + Decisions.DEPENDENCY_WAIT_MS };
    assert.strictEqual(decide(waiting, null, first.memory, WATCHING, later).row, "start");
  });

  it("startAnyway: a person's start ahead of its dependencies goes, once", () => {
    const waiting = rows({ openRun: null, state: "waiting", dependenciesRunning: false });
    const asked = { ...Supervision.EMPTY, startAnyway: "person:alice", waitingSince: NOW.mono };
    const plan = decide(waiting, null, asked);
    assert.strictEqual(plan.row, "start");
    assert.isTrue(plan.startAnyway);
    assert.isNull(plan.memory.startAnyway, "for this start only");
  });

  it("start: a fresh start after a person's start, a reuse after a crash", () => {
    const fresh = decide(rows({ openRun: null, state: "starting" }), null);
    assert.deepStrictEqual(fresh.action, { _tag: "start", reuse: false, applies: false });
    assert.isNull(fresh.state);
    const crashed = decide(
      rows({
        openRun: null,
        state: "starting",
        cause: "Crashed.",
        lastRun: { exitedAt: 2_060_000, cause: "crash" },
      }),
      exited(1),
      { ...Supervision.EMPTY, streak: 1, due: NOW.mono },
    );
    assert.deepStrictEqual(crashed.action, { _tag: "start", reuse: true, applies: false });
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
    const memory = { ...Supervision.EMPTY, streak: 1, due: NOW.mono };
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
    const unchanged = decide({ ...pending, configPending: false }, exited(1), memory);
    assert.deepStrictEqual(
      unchanged.action,
      { _tag: "start", reuse: true, applies: false },
      "nothing pending: the container as it was",
    );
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
    assert.strictEqual(plan.row, "start", "and the unit starts again");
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
    assert.strictEqual(plan.row, "start");
  });

  it("unwatched: no stream across its end is an unknown end, and the unit starts again", () => {
    const plan = decide(rows(), exited(1), Supervision.EMPTY, {
      daemonStartedAt: DAEMON,
      watchedSince: STARTED + 100n * SECOND,
    });
    assert.strictEqual(plan.close?.rule, "unwatched");
    assert.strictEqual(plan.close?.cause, "unknown");
    assert.strictEqual(plan.row, "start");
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
    const plan = decide(rows(), null, destroyed);
    assert.strictEqual(plan.close?.rule, "dieMissing");
    assert.strictEqual(plan.close?.cause, "unknown");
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
      [1, 5, 14],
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
