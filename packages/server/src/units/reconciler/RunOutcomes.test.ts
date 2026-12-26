import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";

import { ENDED_CAUSE, HALTED_CAUSE, QUEUED_CAUSE } from "./Causes.ts";
import * as Decisions from "./Decisions.ts";
import * as Supervision from "./Supervision.ts";

const UNIT = Ids.UnitId.make("unt_01hzzzzzzzzzzzzzzzzzzzzzzz");
const RUN = Ids.RunId.make("run_01hzzzzzzzzzzzzzzzzzzzzzzz");
const CONTAINER = "c-applied";
/** A container with the unit's name, created outside alloco after its own was removed. */
const RECREATED = "c-recreated";

const SECOND = 1_000_000_000n;
/** The engine's clock, in nanoseconds. */
const DAEMON = 1000n * SECOND;
const STARTED = 2000n * SECOND;
const ENDED = STARTED + 60n * SECOND;
/** A daemon restart during the run that the run survived (live restore). */
const LIVE_RESTORED = STARTED + 20n * SECOND;
/** A daemon restart, or a node reboot, that took the run down: it ended just before. */
const RESTARTED = ENDED + 2n * SECOND;
/** A later run of the same container. */
const RESTARTED_RUN = ENDED + SECOND;

/** Wall clock 3000 s, so the run started 1000 s ago; monotonic clock far from zero. */
const NOW: Decisions.Now = { wall: 3_000_000, mono: 10_000_000 };
const MINUTE_MS = 60_000;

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

const RUNNING_READINESS: Decisions.Readiness = {
  kind: "running",
  intervalMs: 0,
  timeoutMs: 300_000,
};

const baseRows: Decisions.Rows = {
  unitId: UNIT,
  wanted: "running",
  state: "running",
  cause: null,
  openRun: open,
  lastRun: null,
  generation: 1,
  intent: null,
  held: false,
  readiness: RUNNING_READINESS,
  savedReadiness: RUNNING_READINESS,
  blockers: [],
  dependencyWaitMs: 300_000,
  configPending: false,
};

/** What the events stream covered, as `Engine.watchedSince` says it. */
const stream = {
  whole: { bootedAt: DAEMON, watchedSince: DAEMON + SECOND, recovering: false },
  midRun: { bootedAt: DAEMON, watchedSince: STARTED + 30n * SECOND, recovering: false },
  afterEnd: { bootedAt: DAEMON, watchedSince: ENDED + 40n * SECOND, recovering: false },
  down: { bootedAt: DAEMON, watchedSince: null, recovering: false },
} satisfies Record<string, Decisions.Engine>;

/** containerd restarted at `at`, and the stream opened again with it. */
const restartedAt = (at: bigint): Decisions.Engine => ({
  bootedAt: at,
  watchedSince: at,
  recovering: false,
});

/** An engine event, `at` seconds after the run started, parsed as the watcher parses it. */
const event = (
  action: Supervision.Evidence["action"],
  at: number,
  attributes: Record<string, string> = {},
  containerId = CONTAINER,
): Supervision.Evidence => {
  const evidence = Supervision.evidenceOf({
    containerId,
    action,
    timeNano: STARTED + BigInt(Math.round(at * 1000)) * 1_000_000n,
    attributes,
  });
  if (evidence === null) throw new Error(`not evidence: ${action}`);
  return evidence;
};
const die = (exitCode: number, at = 60) => event("die", at, { exitCode: String(exitCode) });
const kill = (signal: string, at = 59) => event("kill", at, { signal });
/** A stop by hand: SIGTERM, then the `die`, then `stop`. */
const stoppedByHand = [kill("SIGTERM"), die(143), event("stop", 60.01)];
/** A kill by hand: SIGKILL, then the `die`. */
const killedByHand = [kill("SIGKILL"), die(137)];

const running = (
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

/** An inspection of the run, exited at 2060 s with `exitCode`. */
const exited = (exitCode: number, overrides: Partial<Decisions.ObservedContainer> = {}) =>
  running({ running: false, finishedAt: ENDED, exitCode, ...overrides });

/** Two counted crashes in the last two minutes. */
const STREAK_OF_2 = { crashes: [NOW.mono - 2 * MINUTE_MS, NOW.mono - MINUTE_MS], streak: 2 };

interface Given {
  /** What SQLite holds for the unit, over a running unit wanted running with its run open. */
  readonly rows?: Partial<Decisions.Rows>;
  /** What an inspection shows of the container with the unit's name; `null` if none. */
  readonly inspect: Decisions.ObservedContainer | null;
  /** What the events stream delivered for the unit. */
  readonly events?: ReadonlyArray<Supervision.Evidence>;
  readonly engine: Decisions.Engine;
  /** How long ago an earlier pass first saw the run ended and waited; none on a first pass. */
  readonly waitedMs?: number;
  /** The rest of the supervision memory: crash streak, memory-kill samples, the run first seen. */
  readonly memory?: Partial<Supervision.Memory>;
}

/**
 * What a pass decides, in words, five fields separated by ` | `:
 * - how the run's end is recorded: its cause by the rule that named it, its exit code, and how
 *   long after the run's start it ended (`not judged yet` while the pass waits for evidence);
 * - whether the server stays wanted running or becomes wanted stopped;
 * - the state and cause the server shows (`(unchanged)` if the pass records none);
 * - the crash streak: counted crashes in a row, those within the halt window, the back-off;
 * - the row of the decision table that decides, the engine action, a run adopted, the intent
 *   closed, and when the next pass runs.
 */
type Outcome = string;

/** Today's judging mode, the only one: the engine's events, the stream's coverage, an inspection. */
type Mode = "evidence";
const MODES: ReadonlyArray<Mode> = ["evidence"];

interface Situation {
  readonly name: string;
  readonly given: Given;
  readonly expect: Readonly<Record<Mode, Outcome>>;
}

const seconds = (ms: number) => `${ms / 1000} s`;

const outcomeOf = (rows: Decisions.Rows, plan: Decisions.Plan): Outcome => {
  const { close, memory } = plan;
  const end =
    plan.row === null
      ? "not judged yet"
      : close === null
        ? "nothing ended"
        : `${close.cause} by ${close.rule}, exit ${close.exitCode ?? "unknown"}, after ${seconds(close.exitedAt - (rows.openRun?.startedAt ?? 0))}`;
  const shown = plan.state ?? { state: rows.state, cause: rows.cause };
  const reports = `${shown.state}${shown.cause === null ? "" : `: ${shown.cause}`}${plan.state === null ? " (unchanged)" : ""}`;
  const backoff = memory.due === null ? "" : `, back off ${seconds(memory.due - NOW.mono)}`;
  const streak = `${memory.streak} in a row, ${memory.crashes.length} in the window${backoff}`;
  const { action } = Decisions.described(plan);
  const next = [
    plan.row ?? "wait",
    plan.drift ? `${action} (drift)` : action,
    ...(plan.adopt === null ? [] : [`adopt generation ${plan.adopt.generation}`]),
    ...(plan.closeIntent ? ["close intent"] : []),
    ...(plan.wakeAt === null ? [] : [`wake in ${seconds(plan.wakeAt - NOW.mono)}`]),
  ].join(", ");
  return [end, `wanted ${plan.wanted ?? rows.wanted}`, reports, streak, next].join(" | ");
};

const JUDGES: Readonly<Record<Mode, (given: Given) => Outcome>> = {
  evidence: (given) => {
    const rows = { ...baseRows, ...given.rows };
    const memory: Supervision.Memory = {
      ...Supervision.EMPTY,
      events: given.events ?? [],
      exitSeenAt: given.waitedMs === undefined ? null : NOW.mono - given.waitedMs,
      ...given.memory,
    };
    return outcomeOf(rows, Decisions.decide(rows, given.inspect, given.engine, memory, NOW));
  },
};

const TABLE: ReadonlyArray<Situation> = [
  // How the run ended, the whole run heard.
  // Not marked: a server wanted running that exits on its own is restarted, whatever its code, even
  // after a `stop` typed in its own console.
  {
    name: "exits 0",
    given: { inspect: exited(0), events: [die(0)], engine: stream.whole },
    expect: {
      evidence:
        "crash by crash, exit 0, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "exits 1",
    given: { inspect: exited(1), events: [die(1)], engine: stream.whole },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "ended by SIGSEGV (139)",
    given: { inspect: exited(139), events: [die(139)], engine: stream.whole },
    expect: {
      evidence:
        "crash by crash, exit 139, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "ended by SIGABRT (134)",
    given: { inspect: exited(134), events: [die(134)], engine: stream.whole },
    expect: {
      evidence:
        "crash by crash, exit 134, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "a stop outside alloco, first pass after it",
    given: { inspect: exited(143), events: stoppedByHand, engine: stream.whole },
    expect: {
      evidence:
        "not judged yet | wanted running | running (unchanged) | 0 in a row, 0 in the window | wait, none, wake in 1 s",
    },
  },
  {
    name: "a stop outside alloco, 2.999 s later",
    given: { inspect: exited(143), events: stoppedByHand, engine: stream.whole, waitedMs: 2999 },
    expect: {
      evidence:
        "not judged yet | wanted running | running (unchanged) | 0 in a row, 0 in the window | wait, none, wake in 1 s",
    },
  },
  {
    name: "a stop outside alloco, 3 s later",
    given: { inspect: exited(143), events: stoppedByHand, engine: stream.whole, waitedMs: 3000 },
    expect: {
      evidence:
        "manual stop by signalled, exit 143, after 60 s | wanted stopped | stopped: Stopped outside alloco. | 0 in a row, 0 in the window | stoppedOutside, none",
    },
  },
  {
    name: "a kill outside alloco, first pass after it",
    given: { inspect: exited(137), events: killedByHand, engine: stream.whole },
    expect: {
      evidence:
        "not judged yet | wanted running | running (unchanged) | 0 in a row, 0 in the window | wait, none, wake in 1 s",
    },
  },
  // Only a `kill` or `stop` event between the run's start and its `die` shows that a person stopped it.
  {
    name: "a kill outside alloco, 3 s later",
    given: { inspect: exited(137), events: killedByHand, engine: stream.whole, waitedMs: 3000 },
    expect: {
      evidence:
        "manual stop by signalled, exit 137, after 60 s | wanted stopped | stopped: Stopped outside alloco. | 0 in a row, 0 in the window | stoppedOutside, none",
    },
  },
  {
    name: "a kill with SIGINT outside alloco, 3 s later",
    given: {
      inspect: exited(130),
      events: [kill("SIGINT"), die(130)],
      engine: stream.whole,
      waitedMs: 3000,
    },
    expect: {
      evidence:
        "manual stop by signalled, exit 130, after 60 s | wanted stopped | stopped: Stopped outside alloco. | 0 in a row, 0 in the window | stoppedOutside, none",
    },
  },
  {
    name: "a kill with SIGUSR1, then exits 1 on its own",
    given: { inspect: exited(1), events: [kill("SIGUSR1"), die(1)], engine: stream.whole },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  // A SIGTERM sent on the host (`kill <pid>`), not through the engine: the engine emits no `kill`, so
  // only the `die` with 143 is left, and that is a crash, restarted. alloco would need a `kill`
  // or `stop` event between the run's start and its `die` to see a person's stop.
  {
    name: "SIGTERM from the host, outside the engine",
    given: { inspect: exited(143), events: [die(143)], engine: stream.whole },
    expect: {
      evidence:
        "crash by crash, exit 143, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "exit 137 and nothing else, the whole run heard",
    given: { inspect: exited(137), events: [die(137)], engine: stream.whole },
    expect: {
      evidence:
        "crash by crash, exit 137, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  // The same with the stream opened mid-run: now 137 is a crash, restarted, whichever of the
  // three it was.
  {
    name: "exit 137 and nothing else, the stream opened mid-run",
    given: { inspect: exited(137), events: [die(137)], engine: stream.midRun },
    expect: {
      evidence:
        "crash by crash, exit 137, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "exit 137 and nothing else, the stream opened exactly at the run's start",
    given: {
      inspect: exited(137),
      events: [die(137)],
      engine: { bootedAt: DAEMON, watchedSince: STARTED, recovering: false },
    },
    expect: {
      evidence:
        "crash by crash, exit 137, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "a stop alloco asked for, its container exited",
    given: {
      rows: {
        wanted: "stopped",
        state: "stopping",
        cause: "Stopped.",
        intent: { containerId: CONTAINER, reason: "Stopped." },
      },
      inspect: exited(143),
      events: stoppedByHand,
      engine: stream.whole,
    },
    expect: {
      evidence:
        "planned stop by planned, exit 143, after 60 s | wanted stopped | stopped: Stopped. | 0 in a row, 0 in the window | stopEnded, none, close intent",
    },
  },
  {
    name: "a restart alloco asked for, its container exited",
    given: {
      rows: {
        state: "stopping",
        cause: "Restarting.",
        intent: { containerId: CONTAINER, reason: "Restarting." },
      },
      inspect: exited(143),
      events: stoppedByHand,
      engine: stream.whole,
    },
    expect: {
      evidence:
        "planned stop by planned, exit 143, after 60 s | wanted running | stopped: Restarting. | 0 in a row, 0 in the window | stopEnded, none, close intent, wake in 0 s",
    },
  },
  {
    name: "a stop alloco asked for, its container still running",
    given: {
      rows: { wanted: "stopped", intent: { containerId: CONTAINER, reason: "Stopped." } },
      inspect: running(),
      engine: stream.whole,
    },
    expect: {
      evidence:
        "nothing ended | wanted stopped | stopping: Stopped. | 0 in a row, 0 in the window | stopIntent, stop",
    },
  },
  {
    name: "a stop alloco asked for, the stream down and no events",
    given: {
      rows: {
        wanted: "stopped",
        state: "stopping",
        cause: "Stopped.",
        intent: { containerId: CONTAINER, reason: "Stopped." },
      },
      inspect: exited(143),
      engine: stream.down,
    },
    expect: {
      evidence:
        "planned stop by planned, exit 143, after 60 s | wanted stopped | stopped: Stopped. | 0 in a row, 0 in the window | stopEnded, none, close intent",
    },
  },
  {
    name: "a stop alloco asked for, its container removed",
    given: {
      rows: {
        wanted: "stopped",
        state: "stopping",
        cause: "Deleted.",
        intent: { containerId: CONTAINER, reason: "Deleted." },
      },
      inspect: null,
      engine: stream.whole,
    },
    expect: {
      evidence:
        "planned stop by planned, exit unknown, after 1000 s | wanted stopped | stopped: Deleted. | 0 in a row, 0 in the window | stopEnded, none, close intent",
    },
  },
  {
    name: "a stop alloco asked for, while the daemon restarted and the kernel killed it for memory",
    given: {
      rows: {
        wanted: "stopped",
        state: "stopping",
        cause: "Stopped.",
        intent: { containerId: CONTAINER, reason: "Stopped." },
      },
      inspect: exited(137, { oomKilled: true }),
      events: [kill("SIGTERM"), event("oom", 59.5), die(137)],
      engine: restartedAt(RESTARTED),
    },
    expect: {
      evidence:
        "planned stop by planned, exit 137, after 60 s | wanted stopped | stopped: Stopped. | 0 in a row, 0 in the window | stopEnded, none, close intent",
    },
  },

  // The engine restarting, and the node rebooting.
  {
    name: "daemon restart took the run down, its stop heard before the stream dropped",
    given: { inspect: exited(143), events: stoppedByHand, engine: restartedAt(RESTARTED) },
    expect: {
      evidence:
        "engine restart by engineRestart, exit 143, after 60 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  {
    name: "daemon restart took the run down, nothing heard",
    given: { inspect: exited(143), engine: restartedAt(RESTARTED) },
    expect: {
      evidence:
        "engine restart by engineRestart, exit 143, after 60 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  {
    name: "daemon restart took the run down and its container with it",
    given: { inspect: null, engine: restartedAt(RESTARTED) },
    expect: {
      evidence:
        "engine restart by engineRestart, exit unknown, after 1000 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  {
    name: "daemon restart: the run ended exactly 30 s after the daemon started",
    given: {
      inspect: exited(1, { finishedAt: LIVE_RESTORED + 30n * SECOND }),
      events: [event("die", 50, { exitCode: "1" })],
      engine: restartedAt(LIVE_RESTORED),
    },
    expect: {
      evidence:
        "engine restart by engineRestart, exit 1, after 50 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  {
    name: "daemon restart: the run ended 30 s and 1 ns after the daemon started",
    given: {
      inspect: exited(1, { finishedAt: LIVE_RESTORED + 30n * SECOND + 1n }),
      events: [event("die", 50, { exitCode: "1" })],
      engine: restartedAt(LIVE_RESTORED),
    },
    expect: {
      evidence:
        "crash by crash, exit 1, after 50 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "daemon restart, the stream not back yet, first pass",
    given: { inspect: exited(143), events: stoppedByHand, engine: stream.down },
    expect: {
      evidence:
        "not judged yet | wanted running | running (unchanged) | 0 in a row, 0 in the window | wait, none, wake in 1 s",
    },
  },
  // The daemon went down with the run and the stream stayed down 30 s: the daemon's own start
  // time is not known yet, so the `kill`/`die` it sent going down reads as a person's stop and
  // the server is left stopped. It needs the stream back (and the daemon's new start time) within
  // 30 s to call it an engine restart.
  {
    name: "daemon restart, the stream still down 30 s later",
    given: { inspect: exited(143), events: stoppedByHand, engine: stream.down, waitedMs: 30_000 },
    expect: {
      evidence:
        "manual stop by signalled, exit 143, after 60 s | wanted stopped | stopped: Stopped outside alloco. | 0 in a row, 0 in the window | stoppedOutside, none",
    },
  },
  {
    name: "daemon restart the run survived (live restore), still running",
    given: { inspect: running(), engine: restartedAt(LIVE_RESTORED) },
    expect: {
      evidence:
        "nothing ended | wanted running | running (unchanged) | 0 in a row, 0 in the window | steady, none, wake in 600 s",
    },
  },
  {
    name: "node reboot, containers stopped cleanly on the way down",
    given: { inspect: exited(143), engine: restartedAt(RESTARTED) },
    expect: {
      evidence:
        "engine restart by engineRestart, exit 143, after 60 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  {
    name: "node reboot, power cut: the engine marks the run exited 255 as it starts",
    given: {
      inspect: exited(255, { finishedAt: RESTARTED + SECOND }),
      engine: restartedAt(RESTARTED),
    },
    expect: {
      evidence:
        "engine restart by engineRestart, exit 255, after 63 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  {
    name: "node reboot, power cut: no finish time recorded",
    given: { inspect: exited(255, { finishedAt: null }), engine: restartedAt(RESTARTED) },
    expect: {
      evidence:
        "engine restart by engineRestart, exit 255, after 1000 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  {
    name: "node reboot, power cut: the engine marks the run exited 31 s after it starts, first pass",
    given: {
      inspect: exited(255, { finishedAt: RESTARTED + 31n * SECOND }),
      engine: restartedAt(RESTARTED),
    },
    expect: {
      evidence:
        "not judged yet | wanted running | running (unchanged) | 0 in a row, 0 in the window | wait, none, wake in 1 s",
    },
  },
  // A reboot whose exit the engine records late enough is no engine restart, and with no `die`
  // it ends `unknown`: the crash streak starts over.
  {
    name: "node reboot, power cut: the engine marks the run exited 31 s after it starts, 5 s later",
    given: {
      inspect: exited(255, { finishedAt: RESTARTED + 31n * SECOND }),
      engine: restartedAt(RESTARTED),
      waitedMs: 5000,
    },
    expect: {
      evidence:
        "unknown by dieMissing, exit 255, after 93 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },

  // Out of memory.
  {
    name: "OOM: inspect says so, an oom event, exit 137",
    given: {
      inspect: exited(137, { oomKilled: true }),
      events: [event("oom", 59.5), die(137)],
      engine: stream.whole,
    },
    expect: {
      evidence:
        "after OOM by oom, exit 137, after 60 s | wanted running | starting: Exited after running out of memory. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "OOM: only inspect says so, exit 137, the stream opened mid-run",
    given: { inspect: exited(137, { oomKilled: true }), events: [die(137)], engine: stream.midRun },
    expect: {
      evidence:
        "after OOM by oom, exit 137, after 60 s | wanted running | starting: Exited after running out of memory. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "OOM: only an oom event says so, exit 137, the stream opened mid-run",
    given: {
      inspect: exited(137),
      events: [event("oom", 59.5), die(137)],
      engine: stream.midRun,
    },
    expect: {
      evidence:
        "after OOM by oom, exit 137, after 60 s | wanted running | starting: Exited after running out of memory. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "OOM: only the cgroup's oom_kill count rose, exit 137, the stream opened mid-run",
    given: {
      inspect: exited(137),
      events: [die(137)],
      engine: stream.midRun,
      memory: { oom: { containerId: CONTAINER, generation: 1, baseline: 2, latest: 3 } },
    },
    expect: {
      evidence:
        "after OOM by oom, exit 137, after 60 s | wanted running | starting: Exited after running out of memory. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "OOM: the cgroup count rose for an older generation, exit 137, the stream opened mid-run",
    given: {
      inspect: exited(137),
      events: [die(137)],
      engine: stream.midRun,
      memory: { oom: { containerId: CONTAINER, generation: 0, baseline: 2, latest: 3 } },
    },
    expect: {
      evidence:
        "crash by crash, exit 137, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "OOM: the cgroup's oom_kill count sampled but unchanged, exit 137, the stream opened mid-run",
    given: {
      inspect: exited(137),
      events: [die(137)],
      engine: stream.midRun,
      memory: { oom: { containerId: CONTAINER, generation: 1, baseline: 2, latest: 2 } },
    },
    expect: {
      evidence:
        "crash by crash, exit 137, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "OOM: an oom event before the stream's start is still kept, exit 137",
    given: {
      inspect: exited(137),
      events: [event("oom", 10), die(137)],
      engine: stream.midRun,
    },
    expect: {
      evidence:
        "after OOM by oom, exit 137, after 60 s | wanted running | starting: Exited after running out of memory. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  // inspect says OOMKilled but no `die` came: an OOM recorded as `unknown`, and the streak
  // starts over, so an OOM loop that loses its `die` events never halts.
  {
    name: "OOM: inspect says so, no die though the stream was open, 5 s later",
    given: { inspect: exited(137, { oomKilled: true }), engine: stream.whole, waitedMs: 5000 },
    expect: {
      evidence:
        "unknown by dieMissing, exit 137, after 60 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  // The same with the stream down for 30 s.
  {
    name: "OOM: inspect says so, the stream down 30 s and no die",
    given: { inspect: exited(137, { oomKilled: true }), engine: stream.down, waitedMs: 30_000 },
    expect: {
      evidence:
        "unknown by unwatched, exit 137, after 60 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  {
    name: "a child OOM-killed earlier, the main process exits 1 later",
    given: {
      inspect: exited(1),
      events: [event("oom", 30), die(1)],
      engine: stream.whole,
    },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  // The engine sets OOMKilled for any OOM kill in the container, so a child's earlier kill makes
  // the main process's own exit 1 an OOM.
  {
    name: "a child OOM-killed earlier, inspect says OOMKilled, the main process exits 1 later",
    given: {
      inspect: exited(1, { oomKilled: true }),
      events: [event("oom", 30), die(1)],
      engine: stream.whole,
    },
    expect: {
      evidence:
        "after OOM by oom, exit 1, after 60 s | wanted running | starting: Exited after running out of memory. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  // A child's OOM, then `kill -9` on the host: recorded as an OOM and restarted.
  {
    name: "a child OOM-killed earlier, then kill -9 from the host",
    given: {
      inspect: exited(137),
      events: [event("oom", 30), die(137)],
      engine: stream.midRun,
    },
    expect: {
      evidence:
        "after OOM by oom, exit 137, after 60 s | wanted running | starting: Exited after running out of memory. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "a child OOM-killed earlier, then a stop outside alloco, 3 s later",
    given: {
      inspect: exited(143),
      events: [event("oom", 30), ...stoppedByHand],
      engine: stream.whole,
      waitedMs: 3000,
    },
    expect: {
      evidence:
        "manual stop by signalled, exit 143, after 60 s | wanted stopped | stopped: Stopped outside alloco. | 0 in a row, 0 in the window | stoppedOutside, none",
    },
  },

  // What evidence arrived, for a run that exits 1.
  {
    name: "exits 1, no die though the stream was open, first pass",
    given: { inspect: exited(1), engine: stream.whole },
    expect: {
      evidence:
        "not judged yet | wanted running | running (unchanged) | 0 in a row, 0 in the window | wait, none, wake in 1 s",
    },
  },
  {
    name: "exits 1, no die though the stream was open, 4.999 s later",
    given: { inspect: exited(1), engine: stream.whole, waitedMs: 4999 },
    expect: {
      evidence:
        "not judged yet | wanted running | running (unchanged) | 0 in a row, 0 in the window | wait, none, wake in 1 s",
    },
  },
  // The stream was open at the end, but containerd dropped the exit event. `unknown` starts the
  // streak over.
  {
    name: "exits 1, no die though the stream was open, 5 s later",
    given: { inspect: exited(1), engine: stream.whole, waitedMs: 5000 },
    expect: {
      evidence:
        "unknown by dieMissing, exit 1, after 60 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  {
    name: "exits 1, its die late but within 5 s",
    given: { inspect: exited(1), events: [die(1)], engine: stream.whole, waitedMs: 4000 },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "exits 1, its die arriving after the run was judged unknown",
    given: {
      rows: {
        openRun: null,
        lastRun: { exitedAt: 2_060_000, cause: "unknown" },
        state: "waiting",
        cause: QUEUED_CAUSE,
      },
      inspect: exited(1),
      events: [die(1)],
      engine: stream.whole,
      memory: { slot: "queued", readyWithinMs: 300_000 },
    },
    expect: {
      evidence:
        "nothing ended | wanted running | waiting: Waiting for its turn to start. (unchanged) | 0 in a row, 0 in the window | queued, none",
    },
  },
  {
    name: "exits 1, the stream down, first pass",
    given: { inspect: exited(1), events: [die(1)], engine: stream.down },
    expect: {
      evidence:
        "not judged yet | wanted running | running (unchanged) | 0 in a row, 0 in the window | wait, none, wake in 1 s",
    },
  },
  {
    name: "exits 1, the stream down 29.999 s",
    given: { inspect: exited(1), events: [die(1)], engine: stream.down, waitedMs: 29_999 },
    expect: {
      evidence:
        "not judged yet | wanted running | running (unchanged) | 0 in a row, 0 in the window | wait, none, wake in 1 s",
    },
  },
  {
    name: "exits 1, its die heard, then the stream down 30 s",
    given: { inspect: exited(1), events: [die(1)], engine: stream.down, waitedMs: 30_000 },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  // No stream across the end and no `die`: `unknown`, and the streak starts over.
  {
    name: "exits 1, the stream down 30 s and no die",
    given: { inspect: exited(1), engine: stream.down, waitedMs: 30_000 },
    expect: {
      evidence:
        "unknown by unwatched, exit 1, after 60 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  // The stream dropped after the `die`: 137 with the whole run heard before is still a crash,
  // because "heard all" needs the stream open now.
  {
    name: "exit 137 and nothing else, its die heard, then the stream down 30 s",
    given: { inspect: exited(137), events: [die(137)], engine: stream.down, waitedMs: 30_000 },
    expect: {
      evidence:
        "crash by crash, exit 137, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "exits 1, the stream opened mid-run",
    given: { inspect: exited(1), events: [die(1)], engine: stream.midRun },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  // No `die` though the stream covered the end: `unknown`.
  {
    name: "exits 1, the stream opened mid-run and no die, 5 s later",
    given: { inspect: exited(1), engine: stream.midRun, waitedMs: 5000 },
    expect: {
      evidence:
        "unknown by dieMissing, exit 1, after 60 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  {
    name: "exits 1, alloco down across the end",
    given: { inspect: exited(1), engine: stream.afterEnd },
    expect: {
      evidence:
        "unknown by unwatched, exit 1, after 60 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  {
    name: "exits 1, the stream open since the run's start",
    given: {
      inspect: exited(1),
      events: [event("start", 0), die(1)],
      engine: stream.whole,
      memory: { runSeen: null },
    },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "exits 1 after a containerd restart it survived",
    given: { inspect: exited(1), events: [die(1)], engine: restartedAt(LIVE_RESTORED) },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  // The same for 137: the stream did not hear the whole run, so 137 is a crash.
  {
    name: "exit 137 after a containerd restart it survived",
    given: { inspect: exited(137), events: [die(137)], engine: restartedAt(LIVE_RESTORED) },
    expect: {
      evidence:
        "crash by crash, exit 137, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  // containerd reports the exit of a container stopped by hand, but not who stopped it.
  {
    name: "a stop outside alloco that only its exit reports",
    given: { inspect: exited(143), events: [die(143)], engine: stream.whole, waitedMs: 3000 },
    expect: {
      evidence:
        "crash by crash, exit 143, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "a kill outside alloco that only its exit reports",
    given: { inspect: exited(137), events: [die(137)], engine: stream.whole, waitedMs: 3000 },
    expect: {
      evidence:
        "crash by crash, exit 137, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  // A kill by hand before the stream opened: unheard, so a crash, restarted.
  {
    name: "a kill outside alloco before the stream opened",
    given: {
      inspect: exited(137, { finishedAt: STARTED + 20n * SECOND }),
      events: [event("die", 20, { exitCode: "137" })],
      engine: stream.midRun,
    },
    expect: {
      evidence:
        "crash by crash, exit 137, after 20 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "a stop outside alloco, alloco down across it",
    given: { inspect: exited(143), engine: stream.afterEnd },
    expect: {
      evidence:
        "unknown by unwatched, exit 143, after 60 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  {
    name: "a stop outside alloco, the stream down 30 s and nothing heard",
    given: { inspect: exited(143), engine: stream.down, waitedMs: 30_000 },
    expect: {
      evidence:
        "unknown by unwatched, exit 143, after 60 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },

  // Events of an older run of the same container.
  // The older run's `die` is rightly ignored, and this run's missing one makes it `unknown`.
  {
    name: "an older run's die only, this run's missing, 5 s later",
    given: {
      inspect: exited(1),
      events: [event("die", -100, { exitCode: "1" })],
      engine: stream.whole,
      waitedMs: 5000,
    },
    expect: {
      evidence:
        "unknown by dieMissing, exit 1, after 60 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  {
    name: "an older run's kill by hand, then this run exits 137 on its own",
    given: {
      inspect: exited(137),
      events: [
        event("kill", -101, { signal: "SIGKILL" }),
        event("die", -100, { exitCode: "137" }),
        die(137),
      ],
      engine: stream.whole,
    },
    expect: {
      evidence:
        "crash by crash, exit 137, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "an older run's stop by hand, then this run exits 1",
    given: {
      inspect: exited(1),
      events: [
        event("kill", -101, { signal: "SIGTERM" }),
        event("die", -100, { exitCode: "143" }),
        event("stop", -100),
        die(1),
      ],
      engine: stream.whole,
    },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "an older run's oom event, then this run exits 137",
    given: {
      inspect: exited(137),
      events: [event("oom", -101), event("die", -100, { exitCode: "137" }), die(137)],
      engine: stream.midRun,
    },
    expect: {
      evidence:
        "crash by crash, exit 137, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },

  // The run replaced by a newer run before a pass read it.
  {
    name: "a restart outside alloco, read once the new run runs",
    given: {
      inspect: running({ startedAt: RESTARTED_RUN }),
      events: [...stoppedByHand, event("start", 61)],
      engine: stream.whole,
    },
    expect: {
      evidence:
        "manual stop by signalled, exit 143, after 60 s | wanted running | running (unchanged) | 0 in a row, 0 in the window | restartedOutside, none, adopt generation 2",
    },
  },
  {
    name: "a restart outside alloco, read between its stop and its start",
    given: { inspect: exited(143), events: stoppedByHand, engine: stream.whole },
    expect: {
      evidence:
        "not judged yet | wanted running | running (unchanged) | 0 in a row, 0 in the window | wait, none, wake in 1 s",
    },
  },
  {
    name: "a newer run of the same container, nothing heard, first pass",
    given: { inspect: running({ startedAt: RESTARTED_RUN }), engine: stream.whole },
    expect: {
      evidence:
        "not judged yet | wanted running | running (unchanged) | 0 in a row, 0 in the window | wait, none, wake in 1 s",
    },
  },
  // A newer run of the container with no `die` for the old: `unknown`, adopted.
  {
    name: "a newer run of the same container, nothing heard, 5 s later",
    given: { inspect: running({ startedAt: RESTARTED_RUN }), engine: stream.whole, waitedMs: 5000 },
    expect: {
      evidence:
        "unknown by dieMissing, exit unknown, after 61 s | wanted running | running (unchanged) | 0 in a row, 0 in the window | adopt, none, adopt generation 2",
    },
  },
  // alloco down through it: `unknown`, adopted.
  {
    name: "a newer run of the same container, alloco down across the end",
    given: { inspect: running({ startedAt: RESTARTED_RUN }), engine: stream.afterEnd },
    expect: {
      evidence:
        "unknown by unwatched, exit unknown, after 61 s | wanted running | running (unchanged) | 0 in a row, 0 in the window | adopt, none, adopt generation 2",
    },
  },
  {
    name: "a newer run of the same container after it exited 1 (a start outside alloco)",
    given: {
      inspect: running({ startedAt: RESTARTED_RUN }),
      events: [die(1), event("start", 61)],
      engine: stream.whole,
    },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | running (unchanged) | 1 in a row, 1 in the window | adopt, none, adopt generation 2",
    },
  },
  // `kill -9` on the host, then an engine start: recorded as an OOM.
  {
    name: "a newer run of the same container after exit 137 and nothing else",
    given: {
      inspect: running({ startedAt: RESTARTED_RUN }),
      events: [die(137), event("start", 61)],
      engine: stream.whole,
    },
    expect: {
      evidence:
        "crash by crash, exit 137, after 60 s | wanted running | running (unchanged) | 1 in a row, 1 in the window | adopt, none, adopt generation 2",
    },
  },
  {
    name: "a new container with the unit's name runs, the old one's die 1 heard",
    given: {
      inspect: running({ containerId: RECREATED, startedAt: RESTARTED_RUN }),
      events: [die(1), event("destroy", 60.5)],
      engine: stream.whole,
    },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | running (unchanged) | 1 in a row, 1 in the window | adopt, none, adopt generation 2",
    },
  },
  // Recreated outside alloco with no `die` heard for the old container: `unknown`, adopted.
  {
    name: "a new container with the unit's name runs, the old one destroyed without a die",
    given: {
      inspect: running({ containerId: RECREATED, startedAt: RESTARTED_RUN }),
      events: [event("destroy", 60.5)],
      engine: stream.whole,
    },
    expect: {
      evidence:
        "unknown by dieMissing, exit unknown, after 1000 s | wanted running | running (unchanged) | 0 in a row, 0 in the window | adopt, none, adopt generation 2",
    },
  },

  // The container removed.
  {
    name: "container removed after exit 1",
    given: { inspect: null, events: [die(1), event("destroy", 61)], engine: stream.whole },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "container removed after exit 137 and nothing else",
    given: { inspect: null, events: [die(137), event("destroy", 61)], engine: stream.whole },
    expect: {
      evidence:
        "crash by crash, exit 137, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "a removal outside alloco",
    given: {
      inspect: null,
      events: [...killedByHand, event("destroy", 60.5)],
      engine: stream.whole,
    },
    expect: {
      evidence:
        "manual stop by signalled, exit 137, after 60 s | wanted stopped | stopped: Stopped outside alloco. | 0 in a row, 0 in the window | stoppedOutside, none",
    },
  },
  // A destroy with no `die`: `unknown` at once.
  {
    name: "container removed, a destroy heard but no die",
    given: { inspect: null, events: [event("destroy", 61)], engine: stream.whole },
    expect: {
      evidence:
        "unknown by dieMissing, exit unknown, after 1000 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  {
    name: "container removed, nothing heard, first pass",
    given: { inspect: null, engine: stream.whole },
    expect: {
      evidence:
        "not judged yet | wanted running | running (unchanged) | 0 in a row, 0 in the window | wait, none, wake in 1 s",
    },
  },
  {
    name: "container removed, only another container of the unit destroyed, first pass",
    given: {
      inspect: null,
      events: [event("destroy", 61, {}, RECREATED)],
      engine: stream.whole,
    },
    expect: {
      evidence:
        "not judged yet | wanted running | running (unchanged) | 0 in a row, 0 in the window | wait, none, wake in 1 s",
    },
  },
  // Removed outside alloco with nothing heard: `unknown`, restarted.
  {
    name: "container removed, nothing heard, 5 s later",
    given: { inspect: null, engine: stream.whole, waitedMs: 5000 },
    expect: {
      evidence:
        "unknown by dieMissing, exit unknown, after 1000 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  // A removal while alloco was down: with nothing left to inspect, alloco cannot tell
  // that its stream missed the end, so it waits for a `die` as if it had heard it, then names the
  // end `unknown` and restarts the server.
  {
    name: "container removed while alloco was down, 5 s later",
    given: { inspect: null, engine: stream.afterEnd, waitedMs: 5000 },
    expect: {
      evidence:
        "unknown by dieMissing, exit unknown, after 1000 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },

  // Crash streaks.
  {
    name: "second crash in a row",
    given: {
      inspect: exited(1),
      events: [die(1)],
      engine: stream.whole,
      memory: { crashes: [NOW.mono - MINUTE_MS], streak: 1 },
    },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 2 in a row, 2 in the window, back off 2 s | backingOff, none, wake in 2 s",
    },
  },
  {
    name: "third crash within 10 minutes",
    given: { inspect: exited(1), events: [die(1)], engine: stream.whole, memory: STREAK_OF_2 },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | halted: Crashed 3 times within 10 minutes: alloco stopped restarting it. | 3 in a row, 3 in the window | halted, none",
    },
  },
  {
    name: "third OOM within 10 minutes",
    given: {
      inspect: exited(137, { oomKilled: true }),
      events: [die(137)],
      engine: stream.whole,
      memory: STREAK_OF_2,
    },
    expect: {
      evidence:
        "after OOM by oom, exit 137, after 60 s | wanted running | halted: Crashed 3 times within 10 minutes: alloco stopped restarting it. | 3 in a row, 3 in the window | halted, none",
    },
  },
  {
    name: "third crash in a row, the first over 10 minutes ago",
    given: {
      inspect: exited(1),
      events: [die(1)],
      engine: stream.whole,
      memory: { crashes: [NOW.mono - 11 * MINUTE_MS, NOW.mono - MINUTE_MS], streak: 2 },
    },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 3 in a row, 2 in the window, back off 4 s | backingOff, none, wake in 4 s",
    },
  },
  {
    name: "third crash in a row, the first exactly 10 minutes ago",
    given: {
      inspect: exited(1),
      events: [die(1)],
      engine: stream.whole,
      memory: { crashes: [NOW.mono - 10 * MINUTE_MS, NOW.mono - MINUTE_MS], streak: 2 },
    },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 3 in a row, 2 in the window, back off 4 s | backingOff, none, wake in 4 s",
    },
  },
  {
    name: "eighth crash in a row, only one in the window: the back-off is capped",
    given: {
      inspect: exited(1),
      events: [die(1)],
      engine: stream.whole,
      memory: { crashes: [NOW.mono - 11 * MINUTE_MS], streak: 7 },
    },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 8 in a row, 1 in the window, back off 60 s | backingOff, none, wake in 60 s",
    },
  },
  // An `unknown` end in a streak clears it: two crashes, an unknown, two more never halt.
  {
    name: "an unknown end after two crashes",
    given: { inspect: exited(1), engine: stream.whole, waitedMs: 5000, memory: STREAK_OF_2 },
    expect: {
      evidence:
        "unknown by dieMissing, exit 1, after 60 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
    },
  },
  {
    name: "a stop outside alloco after two crashes",
    given: {
      inspect: exited(143),
      events: stoppedByHand,
      engine: stream.whole,
      waitedMs: 3000,
      memory: STREAK_OF_2,
    },
    expect: {
      evidence:
        "manual stop by signalled, exit 143, after 60 s | wanted stopped | stopped: Stopped outside alloco. | 2 in a row, 2 in the window | stoppedOutside, none",
    },
  },
  {
    name: "a daemon restart after two crashes",
    given: { inspect: exited(143), engine: restartedAt(RESTARTED), memory: STREAK_OF_2 },
    expect: {
      evidence:
        "engine restart by engineRestart, exit 143, after 60 s | wanted running | waiting: Waiting for its turn to start. | 2 in a row, 2 in the window | queued, none",
    },
  },
  {
    name: "a run seen healthy for 10 minutes, then a crash after two",
    given: {
      inspect: exited(1),
      events: [die(1)],
      engine: stream.whole,
      memory: {
        ...STREAK_OF_2,
        runSeen: { containerId: CONTAINER, startedAt: STARTED, at: NOW.mono - 10 * MINUTE_MS },
      },
    },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "a run seen for 9 minutes, then a crash after two",
    given: {
      inspect: exited(1),
      events: [die(1)],
      engine: stream.whole,
      memory: {
        ...STREAK_OF_2,
        runSeen: { containerId: CONTAINER, startedAt: STARTED, at: NOW.mono - 9 * MINUTE_MS },
      },
    },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | halted: Crashed 3 times within 10 minutes: alloco stopped restarting it. | 3 in a row, 3 in the window | halted, none",
    },
  },
  {
    name: "a run that lasted 10 minutes by its start and end times, then a crash after two",
    given: {
      rows: { openRun: { ...open, startedAt: 2_060_000 - 10 * MINUTE_MS } },
      inspect: exited(1),
      events: [die(1)],
      engine: stream.whole,
      memory: STREAK_OF_2,
    },
    expect: {
      evidence:
        "crash by crash, exit 1, after 600 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },
  {
    name: "third crash within 10 minutes, the container already started again outside alloco",
    given: {
      inspect: running({ startedAt: RESTARTED_RUN }),
      events: [die(1), event("start", 61)],
      engine: stream.whole,
      memory: STREAK_OF_2,
    },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | halted: Crashed 3 times within 10 minutes: alloco stopped restarting it. | 3 in a row, 3 in the window | halted, stop (drift)",
    },
  },
  {
    name: "a crash with saved changes pending",
    given: {
      rows: { configPending: true },
      inspect: exited(1),
      events: [die(1)],
      engine: stream.whole,
    },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
    },
  },

  // Servers not wanted running, held by an operation, or whose start never confirmed.
  {
    name: "wanted stopped (no stop recorded), exits 1",
    given: {
      rows: { wanted: "stopped" },
      inspect: exited(1),
      events: [die(1)],
      engine: stream.whole,
    },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted stopped | stopped: Crashed. | 1 in a row, 1 in the window, back off 1 s | stopped, none",
    },
  },
  {
    name: "wanted stopped (no stop recorded), a stop outside alloco",
    given: {
      rows: { wanted: "stopped" },
      inspect: exited(143),
      events: stoppedByHand,
      engine: stream.whole,
      waitedMs: 3000,
    },
    expect: {
      evidence:
        "manual stop by signalled, exit 143, after 60 s | wanted stopped | stopped: Stopped outside alloco. | 0 in a row, 0 in the window | stoppedOutside, none",
    },
  },
  {
    name: "held by an operation, exits 1",
    given: { rows: { held: true }, inspect: exited(1), events: [die(1)], engine: stream.whole },
    expect: {
      evidence:
        "crash by crash, exit 1, after 60 s | wanted running | stopped: Crashed. | 1 in a row, 1 in the window, back off 1 s | held, none",
    },
  },
  {
    name: "held by an operation, exit 137 and nothing else",
    given: { rows: { held: true }, inspect: exited(137), events: [die(137)], engine: stream.whole },
    expect: {
      evidence:
        "crash by crash, exit 137, after 60 s | wanted running | stopped: Crashed. | 1 in a row, 1 in the window, back off 1 s | held, none",
    },
  },
  // A kill while an operation holds the server is a manual stop, but the `held` row
  // comes before `stoppedOutside`: the server stays wanted running, so it starts again once the
  // operation lets go. Getting it right needs the unit not to be held when the end is judged.
  {
    name: "held by an operation, a kill outside alloco",
    given: {
      rows: { held: true },
      inspect: exited(137),
      events: killedByHand,
      engine: stream.whole,
      waitedMs: 3000,
    },
    expect: {
      evidence:
        "manual stop by signalled, exit 137, after 60 s | wanted running | stopped: Stopped outside alloco. | 0 in a row, 0 in the window | held, none",
    },
  },
  {
    name: "halted, then started outside alloco",
    given: {
      rows: { openRun: null, state: "halted", cause: HALTED_CAUSE },
      inspect: running({ startedAt: RESTARTED_RUN }),
      engine: stream.whole,
    },
    expect: {
      evidence:
        "nothing ended | wanted running | halted: Crashed 3 times within 10 minutes: alloco stopped restarting it. (unchanged) | 0 in a row, 0 in the window | halted, stop (drift)",
    },
  },
  {
    name: "paused outside alloco",
    given: { inspect: running({ paused: true }), engine: stream.whole },
    expect: {
      evidence:
        "nothing ended | wanted running | running (unchanged) | 0 in a row, 0 in the window | paused, unpause",
    },
  },
  {
    name: "a start that never confirmed: the container created, never running, with a start slot",
    given: {
      rows: { openRun: null, state: "starting", cause: null },
      inspect: running({ running: false, startedAt: null }),
      engine: stream.whole,
      memory: { slot: "held", readyBy: NOW.mono + 300_000 },
    },
    expect: {
      evidence:
        "nothing ended | wanted running | starting (unchanged) | 0 in a row, 0 in the window | start, start:fresh",
    },
  },
  {
    name: "a start that never confirmed: no container, an automatic start without a slot",
    given: {
      rows: { openRun: null, state: "starting", cause: ENDED_CAUSE.crash },
      inspect: null,
      engine: stream.whole,
      memory: { crashes: [NOW.mono - MINUTE_MS], streak: 1 },
    },
    expect: {
      evidence:
        "nothing ended | wanted running | waiting: Waiting for its turn to start. | 1 in a row, 1 in the window | queued, none",
    },
  },
  {
    name: "a start that never confirmed: no container, a start somebody asked for",
    given: {
      rows: { openRun: null, state: "starting", cause: null },
      inspect: null,
      engine: stream.whole,
      memory: { manual: true },
    },
    expect: {
      evidence:
        "nothing ended | wanted running | starting (unchanged) | 0 in a row, 0 in the window | start, start:fresh",
    },
  },
];

/** Every situation under every mode that has an outcome recorded for it. */
const CASES = TABLE.flatMap((situation) =>
  MODES.map((mode) => ({
    mode,
    name: situation.name,
    given: situation.given,
    expected: situation.expect[mode],
  })),
);

describe("units/reconciler/RunOutcomes", () => {
  it("names each situation once", () => {
    const names = TABLE.map((situation) => situation.name);
    assert.deepStrictEqual([...new Set(names)], names);
  });

  it.each(CASES)("$mode: $name", ({ mode, given, expected }) => {
    assert.strictEqual(JUDGES[mode](given), expected);
  });
});
