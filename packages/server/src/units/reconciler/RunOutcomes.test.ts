import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";

import { ENDED_CAUSE, HALTED_CAUSE } from "./Causes.ts";
import * as Decisions from "./Decisions.ts";
import * as Supervision from "./Supervision.ts";

const UNIT = Ids.UnitId.make("unt_01hzzzzzzzzzzzzzzzzzzzzzzz");
const RUN = Ids.RunId.make("run_01hzzzzzzzzzzzzzzzzzzzzzzz");
const CONTAINER = "c-applied";
/** A container with the unit's name, created outside alloco after its own was removed. */
const RECREATED = "c-recreated";

const SECOND = 1_000_000_000n;
const STARTED = 2000n * SECOND;
const ENDED = STARTED + 60n * SECOND;
/** A later run of the same container. */
const RESTARTED_RUN = ENDED + SECOND;

/** When alloco recorded a stop, in epoch milliseconds: as the run ends. */
const STOPPED_AT = Number(ENDED / 1_000_000n);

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
  rebooted: false,
  health: null,
  ...overrides,
});

/** An inspection of the run, exited at 2060 s with `exitCode`. */
const exited = (exitCode: number, overrides: Partial<Decisions.ObservedContainer> = {}) =>
  running({ running: false, finishedAt: ENDED, exitCode, ...overrides });

/** After a reboot the engine knows that the run ended, not how. */
const REBOOTED = exited(255, { finishedAt: null, rebooted: true });

/** Two counted crashes in the last two minutes. */
const STREAK_OF_2 = {
  restart: {
    ...Supervision.EMPTY.restart,
    crashes: [NOW.mono - 2 * MINUTE_MS, NOW.mono - MINUTE_MS],
    streak: 2,
  },
};

interface Given {
  /** What SQLite holds for the unit, over a running unit wanted running with its run open. */
  readonly rows?: Partial<Decisions.Rows>;
  /** What an inspection shows of the container with the unit's name; `null` if none. */
  readonly inspect: Decisions.ObservedContainer | null;
  /** The rest of the supervision memory: crash streak, start slot, the run first seen. */
  readonly memory?: Partial<Supervision.Memory>;
}

/**
 * What a pass decides, in words, five fields separated by ` | `:
 * - how the run's end is recorded: its cause by the rule that named it, its exit code, and how
 *   long after the run's start it ended;
 * - whether the server is wanted running or stopped;
 * - the state and cause the server shows (`(unchanged)` if the pass records none);
 * - the crash streak: counted crashes in a row, those within the halt window, the back-off;
 * - the row of the decision table that decides, the engine action, a run adopted, the intent
 *   closed, and when the next pass runs.
 */
type Outcome = string;

interface Situation {
  readonly name: string;
  readonly given: Given;
  readonly expect: Outcome;
}

const seconds = (ms: number) => `${ms / 1000} s`;

const outcomeOf = (rows: Decisions.Rows, plan: Decisions.Plan): Outcome => {
  const { close, memory } = plan;
  const end =
    close === null
      ? "nothing ended"
      : `${close.cause} by ${close.rule}, exit ${close.exitCode ?? "unknown"}, after ${seconds(close.exitedAt - (rows.openRun?.startedAt ?? 0))}`;
  const shown = plan.state ?? { state: rows.state, cause: rows.cause };
  const reports = `${shown.state}${shown.cause === null ? "" : `: ${shown.cause}`}${plan.state === null ? " (unchanged)" : ""}`;
  const backoff =
    memory.restart.due === null ? "" : `, back off ${seconds(memory.restart.due - NOW.mono)}`;
  const streak = `${memory.restart.streak} in a row, ${memory.restart.crashes.length} in the window${backoff}`;
  const { action } = Decisions.described(plan);
  const next = [
    plan.row,
    plan.drift ? `${action} (drift)` : action,
    ...(plan.adopt === null ? [] : [`adopt generation ${plan.adopt.generation}`]),
    ...(plan.closeIntent ? ["close intent"] : []),
    ...(plan.wakeAt === null ? [] : [`wake in ${seconds(plan.wakeAt - NOW.mono)}`]),
  ].join(", ");
  return [end, `wanted ${rows.wanted}`, reports, streak, next].join(" | ");
};

const judged = (given: Given): Outcome => {
  const rows = { ...baseRows, ...given.rows };
  const memory: Supervision.Memory = { ...Supervision.EMPTY, ...given.memory };
  return outcomeOf(rows, Decisions.decide(rows, given.inspect, { recovering: false }, memory, NOW));
};

const TABLE: ReadonlyArray<Situation> = [
  {
    name: "exits 0",
    given: { inspect: exited(0) },
    expect:
      "crash by crash, exit 0, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
  },
  {
    name: "exits 1",
    given: { inspect: exited(1) },
    expect:
      "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
  },
  {
    name: "ended by SIGSEGV (139)",
    given: { inspect: exited(139) },
    expect:
      "crash by crash, exit 139, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
  },
  {
    name: "ended from the host, with SIGTERM",
    given: { inspect: exited(143) },
    expect:
      "crash by crash, exit 143, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
  },
  {
    name: "killed from the host, with SIGKILL",
    given: { inspect: exited(137) },
    expect:
      "crash by crash, exit 137, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
  },
  {
    name: "a stop alloco asked for, its container exited",
    given: {
      rows: {
        wanted: "stopped",
        state: "stopping",
        cause: "Stopped.",
        intent: { containerId: CONTAINER, reason: "Stopped.", at: STOPPED_AT },
      },
      inspect: exited(143),
    },
    expect:
      "planned stop by planned, exit 143, after 60 s | wanted stopped | stopped: Stopped. | 0 in a row, 0 in the window | stopEnded, none, close intent",
  },
  {
    name: "a crash just before alloco recorded a stop",
    given: {
      rows: {
        wanted: "stopped",
        state: "stopping",
        cause: "Stopped.",
        intent: { containerId: CONTAINER, reason: "Stopped.", at: STOPPED_AT + 10 },
      },
      inspect: exited(1),
    },
    expect:
      "crash by crash, exit 1, after 60 s | wanted stopped | stopped: Stopped. | 1 in a row, 1 in the window, back off 1 s | stopEnded, none, close intent",
  },
  {
    name: "a restart alloco asked for, its container exited",
    given: {
      rows: {
        state: "stopping",
        cause: "Restarting.",
        intent: { containerId: CONTAINER, reason: "Restarting.", at: STOPPED_AT },
      },
      inspect: exited(143),
    },
    expect:
      "planned stop by planned, exit 143, after 60 s | wanted running | stopped: Restarting. | 0 in a row, 0 in the window | stopEnded, none, close intent, wake in 0 s",
  },
  {
    name: "a stop alloco asked for, its container still running",
    given: {
      rows: {
        wanted: "stopped",
        intent: { containerId: CONTAINER, reason: "Stopped.", at: STOPPED_AT },
      },
      inspect: running(),
    },
    expect:
      "nothing ended | wanted stopped | stopping: Stopped. | 0 in a row, 0 in the window | stopIntent, stop",
  },
  {
    name: "a stop alloco asked for, its container removed",
    given: {
      rows: {
        wanted: "stopped",
        state: "stopping",
        cause: "Deleted.",
        intent: { containerId: CONTAINER, reason: "Deleted.", at: STOPPED_AT },
      },
      inspect: null,
    },
    expect:
      "planned stop by planned, exit unknown, after 1000 s | wanted stopped | stopped: Deleted. | 0 in a row, 0 in the window | stopEnded, none, close intent",
  },
  {
    name: "node reboot",
    given: { inspect: REBOOTED },
    expect:
      "engine restart by engineRestart, exit unknown, after 1000 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
  },
  {
    name: "ran out of memory",
    given: { inspect: exited(137, { oomKilled: true }) },
    expect:
      "after OOM by oom, exit 137, after 60 s | wanted running | starting: Exited after running out of memory. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
  },
  {
    name: "a child ran out of memory, the main process exits 1 later",
    given: {
      inspect: exited(1, { oomKilled: true }),
    },
    expect:
      "after OOM by oom, exit 1, after 60 s | wanted running | starting: Exited after running out of memory. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
  },
  {
    name: "a newer run of the same container, started outside alloco",
    given: { inspect: running({ startedAt: RESTARTED_RUN }) },
    expect:
      "unknown by lost, exit unknown, after 61 s | wanted running | running (unchanged) | 0 in a row, 0 in the window | adopt, none, adopt generation 2",
  },
  {
    name: "a new container with the unit's name runs, made outside alloco",
    given: {
      inspect: running({ containerId: RECREATED, startedAt: RESTARTED_RUN }),
    },
    expect:
      "unknown by lost, exit unknown, after 1000 s | wanted running | running (unchanged) | 0 in a row, 0 in the window | adopt, none, adopt generation 2",
  },

  {
    name: "container removed outside alloco",
    given: { inspect: null },
    expect:
      "unknown by lost, exit unknown, after 1000 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
  },
  {
    name: "second crash in a row",
    given: {
      inspect: exited(1),
      memory: {
        restart: { ...Supervision.EMPTY.restart, crashes: [NOW.mono - MINUTE_MS], streak: 1 },
      },
    },
    expect:
      "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 2 in a row, 2 in the window, back off 2 s | backingOff, none, wake in 2 s",
  },
  {
    name: "third crash within 10 minutes",
    given: { inspect: exited(1), memory: STREAK_OF_2 },
    expect:
      "crash by crash, exit 1, after 60 s | wanted running | halted: Crashed 3 times within 10 minutes: Alloco stopped restarting it. | 3 in a row, 3 in the window | halted, none",
  },
  {
    name: "third OOM within 10 minutes",
    given: {
      inspect: exited(137, { oomKilled: true }),
      memory: STREAK_OF_2,
    },
    expect:
      "after OOM by oom, exit 137, after 60 s | wanted running | halted: Crashed 3 times within 10 minutes: Alloco stopped restarting it. | 3 in a row, 3 in the window | halted, none",
  },
  {
    name: "third crash in a row, the first over 10 minutes ago",
    given: {
      inspect: exited(1),
      memory: {
        restart: {
          ...Supervision.EMPTY.restart,
          crashes: [NOW.mono - 11 * MINUTE_MS, NOW.mono - MINUTE_MS],
          streak: 2,
        },
      },
    },
    expect:
      "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 3 in a row, 2 in the window, back off 4 s | backingOff, none, wake in 4 s",
  },
  {
    name: "third crash in a row, the first exactly 10 minutes ago",
    given: {
      inspect: exited(1),
      memory: {
        restart: {
          ...Supervision.EMPTY.restart,
          crashes: [NOW.mono - 10 * MINUTE_MS, NOW.mono - MINUTE_MS],
          streak: 2,
        },
      },
    },
    expect:
      "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 3 in a row, 2 in the window, back off 4 s | backingOff, none, wake in 4 s",
  },
  {
    name: "eighth crash in a row, only one in the window: the back-off is capped",
    given: {
      inspect: exited(1),
      memory: {
        restart: { ...Supervision.EMPTY.restart, crashes: [NOW.mono - 11 * MINUTE_MS], streak: 7 },
      },
    },
    expect:
      "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 8 in a row, 1 in the window, back off 60 s | backingOff, none, wake in 60 s",
  },
  {
    name: "an unknown end after two crashes",
    given: { inspect: exited(255, { finishedAt: null }), memory: STREAK_OF_2 },
    expect:
      "unknown by lost, exit unknown, after 1000 s | wanted running | waiting: Waiting for its turn to start. | 0 in a row, 0 in the window | queued, none",
  },
  {
    name: "node reboot after two crashes",
    given: { inspect: REBOOTED, memory: STREAK_OF_2 },
    expect:
      "engine restart by engineRestart, exit unknown, after 1000 s | wanted running | waiting: Waiting for its turn to start. | 2 in a row, 2 in the window | queued, none",
  },
  {
    name: "a run seen healthy for 10 minutes, then a crash after two",
    given: {
      inspect: exited(1),
      memory: {
        ...STREAK_OF_2,
        runSeen: { containerId: CONTAINER, startedAt: STARTED, at: NOW.mono - 10 * MINUTE_MS },
      },
    },
    expect:
      "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
  },
  {
    name: "a run seen for 9 minutes, then a crash after two",
    given: {
      inspect: exited(1),
      memory: {
        ...STREAK_OF_2,
        runSeen: { containerId: CONTAINER, startedAt: STARTED, at: NOW.mono - 9 * MINUTE_MS },
      },
    },
    expect:
      "crash by crash, exit 1, after 60 s | wanted running | halted: Crashed 3 times within 10 minutes: Alloco stopped restarting it. | 3 in a row, 3 in the window | halted, none",
  },
  {
    name: "a run that lasted 10 minutes by its start and end times, then a crash after two",
    given: {
      rows: { openRun: { ...open, startedAt: 2_060_000 - 10 * MINUTE_MS } },
      inspect: exited(1),
      memory: STREAK_OF_2,
    },
    expect:
      "crash by crash, exit 1, after 600 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
  },
  {
    name: "a crash with saved changes pending",
    given: {
      rows: { configPending: true },
      inspect: exited(1),
    },
    expect:
      "crash by crash, exit 1, after 60 s | wanted running | starting: Crashed. | 1 in a row, 1 in the window, back off 1 s | backingOff, none, wake in 1 s",
  },

  {
    name: "wanted stopped (no stop recorded), exits 1",
    given: {
      rows: { wanted: "stopped" },
      inspect: exited(1),
    },
    expect:
      "crash by crash, exit 1, after 60 s | wanted stopped | stopped: Crashed. | 1 in a row, 1 in the window, back off 1 s | stopped, none",
  },
  {
    name: "held by an operation, exits 1",
    given: { rows: { held: true }, inspect: exited(1) },
    expect:
      "crash by crash, exit 1, after 60 s | wanted running | stopped: Crashed. | 1 in a row, 1 in the window, back off 1 s | held, none",
  },
  {
    name: "halted, then started outside alloco",
    given: {
      rows: { openRun: null, state: "halted", cause: HALTED_CAUSE },
      inspect: running({ startedAt: RESTARTED_RUN }),
    },
    expect:
      "nothing ended | wanted running | halted: Crashed 3 times within 10 minutes: Alloco stopped restarting it. (unchanged) | 0 in a row, 0 in the window | halted, stop (drift)",
  },
  {
    name: "paused outside alloco",
    given: { inspect: running({ paused: true }) },
    expect:
      "nothing ended | wanted running | running (unchanged) | 0 in a row, 0 in the window | paused, unpause",
  },
  {
    name: "a start that never confirmed: the container created, never running, with a start slot",
    given: {
      rows: { openRun: null, state: "starting", cause: null },
      inspect: running({ running: false, startedAt: null }),
      memory: { slot: { _tag: "held", readyBy: NOW.mono + 300_000 } },
    },
    expect:
      "nothing ended | wanted running | starting (unchanged) | 0 in a row, 0 in the window | start, start:fresh",
  },
  {
    name: "a start that never confirmed: no container, an automatic start without a slot",
    given: {
      rows: { openRun: null, state: "starting", cause: ENDED_CAUSE.crash },
      inspect: null,
      memory: {
        restart: { ...Supervision.EMPTY.restart, crashes: [NOW.mono - MINUTE_MS], streak: 1 },
      },
    },
    expect:
      "nothing ended | wanted running | waiting: Waiting for its turn to start. | 1 in a row, 1 in the window | queued, none",
  },
  {
    name: "a start that never confirmed: no container, a start somebody asked for",
    given: {
      rows: { openRun: null, state: "starting", cause: null },
      inspect: null,
      memory: { manual: true },
    },
    expect:
      "nothing ended | wanted running | starting (unchanged) | 0 in a row, 0 in the window | start, start:fresh",
  },
];

describe("units/reconciler/RunOutcomes", () => {
  it("names each situation once", () => {
    const names = TABLE.map((situation) => situation.name);
    assert.deepStrictEqual([...new Set(names)], names);
  });

  it.each(TABLE)("$name", ({ given, expect }) => {
    assert.strictEqual(judged(given), expect);
  });
});
