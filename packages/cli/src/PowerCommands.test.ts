/**
 * A power command reads the server until what was asked of it landed: the node answers
 * a start as soon as it is admitted, so its answer alone says nothing of the run.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as Calls from "./ApiCalls.ts";
import { EXIT } from "./CliErrors.ts";
import { InteractiveErr } from "./CliRender.ts";
import { Lasting } from "./PowerCommands.ts";
import { alloco, CURSOR, node, OPERATION, operationAt, parsed, UNIT, unitJson } from "./TestApi.ts";

interface Seen {
  readonly observedState: string;
  readonly wantedState?: string;
  readonly ready?: boolean;
  readonly cause?: string;
  readonly runId?: string | null;
  readonly readyLate?: boolean;
  readonly deployId?: string | null;
  readonly probe?: string;
}

const READ = `GET /v1/units/${UNIT}`;

/** Run IDs in the order the node made them. */
const OLD_RUN = "run_01m83gn9e8ef7bz15dxksj99sv";
const NEW_RUN = "run_01m83gp9e8ef7bz15dxksj99sv";
const LATER_RUN = "run_01m83gq9e8ef7bz15dxksj99sv";

const unitAt = ({
  observedState,
  wantedState = "running",
  ready = false,
  cause,
  runId = OLD_RUN,
  readyLate = false,
  deployId = OPERATION,
  probe,
}: Seen) => {
  const unit = unitJson(5);
  return {
    ...unit,
    wantedState,
    observedState,
    runtime: {
      ...unit.runtime,
      cause: cause ?? null,
      runId,
      ready,
      readyAt: ready ? "2026-12-06T12:00:05.000Z" : null,
      readyLate,
      deployId,
      readinessProbe:
        probe === undefined ? null : { at: "2026-12-06T12:00:05.000Z", ok: ready, detail: probe },
    },
  };
};

const UNDO = [
  `  go back with: alloco unit deploy ${UNIT} --undo`,
  "  An undo changes the image, not the volumes: check that the older image can read them.",
];

const STARTING = unitAt({ observedState: "starting" });
const UNREADY = unitAt({ observedState: "running" });
const READY = unitAt({ observedState: "running", ready: true });
const STOPPING = unitAt({ observedState: "stopping", wantedState: "stopped" });
const STOPPED = unitAt({ observedState: "stopped", wantedState: "stopped" });

interface Taken {
  readonly interval?: Duration.Input;
  readonly lasting?: Duration.Input;
  /** What the node answers the action with besides the unit, the action and its state. */
  readonly answer?: object;
  /** How long the node takes to answer the action. */
  readonly delay?: Duration.Input;
}

/** A node that takes `action`, then shows the server as each of `reads` in turn. */
const run = Effect.fn("run")(function* (
  argv: ReadonlyArray<string>,
  action: string,
  reads: ReadonlyArray<object>,
  { interval = "1 millis", lasting = "0 millis", answer = {}, delay }: Taken = {},
) {
  let read = 0;
  const fake = node(({ method, path }) => {
    if (method === "POST") {
      return {
        status: 200,
        json: { unitId: UNIT, action, state: "starting", ...answer },
        ...(delay === undefined ? {} : { delay }),
      };
    }
    if (path !== `/v1/units/${UNIT}`) return undefined;
    read += 1;
    return { status: 200, json: { cursor: CURSOR, unit: reads[Math.min(read, reads.length) - 1] } };
  });
  // As on a terminal, where the wait says what it waits for.
  const ran = yield* alloco(argv, fake).pipe(
    Effect.provideService(Calls.PollInterval, interval),
    Effect.provideService(Lasting, lasting),
    Effect.provideService(InteractiveErr, true),
  );
  return { ...ran, requests: Arr.map(fake.sent, ({ method, path }) => `${method} ${path}`) };
});

describe("cli/api unit power waits", () => {
  it.live("answers a start at once with --no-wait", () =>
    Effect.gen(function* () {
      const ran = yield* run(["unit", "start", UNIT, "--no-wait"], "start", [STARTING]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.requests, [`POST /v1/units/${UNIT}/actions/start`]);
      assert.deepStrictEqual(ran.out, [`start: ${UNIT} is starting`]);
    }),
  );

  it.live("follows a start until its run is ready, not merely running", () =>
    Effect.gen(function* () {
      const ran = yield* run(["unit", "start", UNIT], "start", [STARTING, UNREADY, UNREADY, READY]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.requests, [
        `POST /v1/units/${UNIT}/actions/start`,
        READ,
        READ,
        READ,
        READ,
      ]);
      assert.deepStrictEqual(ran.out, [`start: ${UNIT} is running, ready`]);
      assert.deepStrictEqual(ran.err, [
        `Waiting for ${UNIT} to be ready; Ctrl-C stops waiting, not the start.`,
      ]);
    }),
  );

  it.live("prints the landed state as JSON, and nothing else on stdout", () =>
    Effect.gen(function* () {
      const ran = yield* run(["unit", "restart", UNIT, "--json"], "restart", [UNREADY, READY]);
      assert.strictEqual(ran.code, EXIT.ok);
      // Progress stays on stderr, for the person at the terminal.
      assert.deepStrictEqual(ran.err, [
        `Waiting for ${UNIT} to be ready again; Ctrl-C stops waiting, not the restart.`,
      ]);
      const printed = yield* parsed(ran.out.join("\n"));
      assert.deepStrictEqual(printed, {
        unitId: UNIT,
        action: "restart",
        state: "running",
        operation: null,
      });
    }),
  );

  it.live("exits 7 with the cause when the start did not take", () =>
    Effect.gen(function* () {
      const cause = "The image registry.example/paper:1 is not on this node.";
      const failed = yield* run(["unit", "start", UNIT], "start", [
        STARTING,
        unitAt({ observedState: "stopped", cause }),
      ]);
      assert.strictEqual(failed.code, EXIT.operationFailed);
      assert.deepStrictEqual(failed.err.slice(1), [
        `error: ${UNIT} did not start: it is stopped (wants running)`,
        `  detail: ${cause}`,
      ]);
      const halted = yield* run(["unit", "restart", UNIT, "--timeout", "5s"], "restart", [
        unitAt({ observedState: "halted" }),
      ]);
      assert.strictEqual(halted.code, EXIT.operationFailed);
      const stopped = yield* run(["unit", "start", UNIT], "start", [STARTING, STOPPING]);
      assert.strictEqual(stopped.code, EXIT.operationFailed, "somebody stopped it meanwhile");
    }),
  );

  it.live("follows a stop until nothing runs", () =>
    Effect.gen(function* () {
      const ran = yield* run(["unit", "stop", UNIT], "stop", [STOPPING, STOPPED]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.out, [`stop: ${UNIT} is stopped`]);
      const restarted = yield* run(["unit", "stop", UNIT], "stop", [STOPPING, STARTING]);
      assert.strictEqual(restarted.code, EXIT.operationFailed, "somebody started it meanwhile");
    }),
  );

  it.live("gives up after --timeout, saying where the server stands", () =>
    Effect.gen(function* () {
      const ran = yield* run(
        ["unit", "start", UNIT, "--timeout", "1s", "--json"],
        "start",
        [UNREADY],
        { interval: "100 millis" },
      );
      assert.strictEqual(ran.code, EXIT.waitTimedOut);
      const printed = yield* parsed(ran.out.join("\n"));
      assert.deepStrictEqual(printed, {
        error: {
          title: "accepted, end unknown",
          reason: "--timeout passed",
          unitId: UNIT,
          action: "start",
          state: "running",
        },
      });
      assert.deepStrictEqual(
        Arr.filter(ran.requests, (one) => !one.startsWith("GET ")),
        [`POST /v1/units/${UNIT}/actions/start`],
      );
    }),
  );

  it.live("follows the run a restart opened until it is ready", () =>
    Effect.gen(function* () {
      const ran = yield* run(
        ["unit", "restart", UNIT, "--json"],
        "restart",
        [
          unitAt({ observedState: "starting", runId: null }),
          unitAt({ observedState: "running", runId: NEW_RUN }),
          unitAt({ observedState: "running", runId: NEW_RUN, ready: true }),
        ],
        { answer: { runId: NEW_RUN } },
      );
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.requests, [
        `POST /v1/units/${UNIT}/actions/restart`,
        READ,
        READ,
        READ,
      ]);
      const printed = yield* parsed(ran.out.join("\n"));
      assert.deepStrictEqual(printed, {
        unitId: UNIT,
        action: "restart",
        state: "running",
        runId: NEW_RUN,
        operation: null,
      });
    }),
  );

  it.live("exits 7 when another run took over before the one it followed was ready", () =>
    Effect.gen(function* () {
      const restarted = yield* run(
        ["unit", "restart", UNIT],
        "restart",
        [
          unitAt({ observedState: "running", runId: NEW_RUN }),
          unitAt({ observedState: "running", runId: LATER_RUN, ready: true }),
        ],
        { answer: { runId: NEW_RUN } },
      );
      assert.strictEqual(restarted.code, EXIT.operationFailed);
      assert.deepStrictEqual(restarted.err, [
        `Waiting for ${UNIT} to be ready again; Ctrl-C stops waiting, not the restart.`,
        `error: ${UNIT} did not restart: run ${LATER_RUN} took over from ${NEW_RUN}, which ended too early`,
        `  read it with: alloco unit get ${UNIT}`,
      ]);
      const started = yield* run(
        ["unit", "start", UNIT],
        "start",
        [
          unitAt({ observedState: "starting", runId: null }),
          unitAt({ observedState: "running", runId: NEW_RUN }),
          unitAt({ observedState: "running", runId: LATER_RUN, ready: true }),
        ],
        { answer: { runId: null } },
      );
      assert.strictEqual(started.code, EXIT.operationFailed, "a start follows its first run");
      const landed = yield* run(
        ["unit", "start", UNIT],
        "start",
        [
          unitAt({ observedState: "starting", runId: null }),
          unitAt({ observedState: "running", runId: NEW_RUN, ready: true }),
        ],
        { answer: { runId: null } },
      );
      assert.strictEqual(landed.code, EXIT.ok);
    }),
  );

  it.live("exits 7 when the run it followed was over before it was ever read", () =>
    Effect.gen(function* () {
      // Short IDs from a scrambled counter say nothing of order: the later run sorts first.
      const [later, followed] = ["run_0k7m4t", "run_k7m4t9"];
      const none = unitAt({ observedState: "starting", runId: null });
      const taken = unitAt({ observedState: "running", runId: later, ready: true });
      for (const reads of [[taken], [none, none, taken]]) {
        const ran = yield* run(["unit", "restart", UNIT, "--timeout", "5s"], "restart", reads, {
          answer: { runId: followed },
        });
        assert.strictEqual(ran.code, EXIT.operationFailed);
        assert.lengthOf(ran.requests, 1 + reads.length);
        assert.include(ran.err.join("\n"), `run ${later} took over from ${followed}`);
      }
    }),
  );

  it.live("spends --timeout on the action as well as on the wait after it", () =>
    Effect.gen(function* () {
      const slow = yield* run(
        ["unit", "restart", UNIT, "--timeout", "1s"],
        "restart",
        [unitAt({ observedState: "stopping" })],
        { delay: "3 seconds" },
      );
      assert.strictEqual(slow.code, EXIT.waitTimedOut);
      assert.deepStrictEqual(slow.requests, [`POST /v1/units/${UNIT}/actions/restart`, READ]);
      assert.deepStrictEqual(slow.err, [
        `error: stopped waiting before the node answered, so the restart may not have started; ${UNIT} is stopping`,
        `  read it with: alloco unit get ${UNIT}`,
      ]);
      const [took, together] = yield* Effect.timed(
        run(["unit", "restart", UNIT, "--timeout", "1s", "--json"], "restart", [UNREADY], {
          interval: "100 millis",
          delay: "600 millis",
        }),
      );
      assert.strictEqual(together.code, EXIT.waitTimedOut);
      assert.isBelow(Duration.toMillis(took), 1400, "the action took most of the second");
      const printed = yield* parsed(together.out.join("\n"));
      assert.deepStrictEqual(printed, {
        error: {
          title: "accepted, end unknown",
          reason: "--timeout passed",
          unitId: UNIT,
          action: "restart",
          state: "running",
        },
      });
    }),
  );

  it.live("never waits on a cancelled dependency wait", () =>
    Effect.gen(function* () {
      const ran = yield* run(["unit", "cancel-wait", UNIT], "cancel_wait", [STARTING]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.requests, [`POST /v1/units/${UNIT}/actions/cancel-wait`]);
    }),
  );
});

/** A node that deploys `UNIT`, then shows it as each of `reads` in turn. */
const deploy = Effect.fn("deploy")(function* (
  argv: ReadonlyArray<string>,
  reads: ReadonlyArray<object>,
  { delay, lasting = "0 millis" }: Pick<Taken, "delay" | "lasting"> = {},
) {
  let read = 0;
  const fake = node(({ method, path }) => {
    if (method === "POST" && path === `/v1/units/${UNIT}/actions/deploy`) {
      return {
        status: 200,
        ...(delay === undefined ? {} : { delay }),
        json: { unitId: UNIT, operationId: OPERATION, buildId: null },
      };
    }
    if (path === `/v1/operations/${OPERATION}`) return operationAt(OPERATION, "done");
    if (path !== `/v1/units/${UNIT}`) return undefined;
    read += 1;
    return { status: 200, json: { cursor: CURSOR, unit: reads[Math.min(read, reads.length) - 1] } };
  });
  const ran = yield* alloco(argv, fake).pipe(
    Effect.provideService(Calls.PollInterval, "1 millis"),
    Effect.provideService(Lasting, lasting),
  );
  return { ...ran, requests: Arr.map(fake.sent, ({ method, path }) => `${method} ${path}`) };
});

describe("cli/api unit deploy waits", () => {
  it.live("follows a deploy until a later run than the one it replaced is ready", () =>
    Effect.gen(function* () {
      const ran = yield* deploy(
        ["unit", "deploy", UNIT],
        [
          READY,
          unitAt({ observedState: "stopped", cause: "Restarting.", runId: null }),
          unitAt({ observedState: "running", runId: NEW_RUN }),
          unitAt({ observedState: "running", runId: NEW_RUN, ready: true }),
        ],
      );
      assert.deepStrictEqual(ran.err, []);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.out, [`${UNIT}: deployed (${OPERATION}), ready`]);
      assert.strictEqual(Arr.filter(ran.requests, (one) => one === READ).length, 4);
    }),
  );

  it.live("says nothing was deployed when time runs out before the deploy is sent", () =>
    Effect.gen(function* () {
      const fake = node(({ path }) =>
        path === `/v1/units/${UNIT}`
          ? { status: 200, delay: "1 minute", json: { cursor: CURSOR, unit: READY } }
          : undefined,
      );
      const ran = yield* alloco(["unit", "deploy", UNIT, "--timeout", "1s"], fake);
      assert.strictEqual(ran.code, EXIT.waitTimedOut);
      assert.lengthOf(fake.sent, 1);
      assert.include(ran.err.join("\n"), "nothing was deployed");
    }),
  );

  it.live("waits for a starting server too, which the deploy may restart", () =>
    Effect.gen(function* () {
      const ran = yield* deploy(
        ["unit", "deploy", UNIT, "--timeout", "5s"],
        [STARTING, UNREADY, READY],
      );
      assert.strictEqual(ran.code, EXIT.ok);
      assert.strictEqual(Arr.filter(ran.requests, (one) => one === READ).length, 3);
      assert.isTrue(ran.out[0]?.endsWith(", ready"));
    }),
  );

  it.live("exits 7 when the deployed server halts", () =>
    Effect.gen(function* () {
      const cause = "The process exited with code 1.";
      const ran = yield* deploy(
        ["unit", "deploy", UNIT],
        [READY, unitAt({ observedState: "halted", runId: null, cause })],
      );
      assert.strictEqual(ran.code, EXIT.operationFailed);
      assert.deepStrictEqual(ran.err, [
        `error: ${UNIT} did not restart: it is halted (wants running)`,
        `  detail: ${cause}`,
        ...UNDO,
      ]);
    }),
  );

  it.live("exits 7 once the deployed run is past its readiness timeout", () =>
    Effect.gen(function* () {
      const late = unitAt({
        observedState: "running",
        runId: NEW_RUN,
        readyLate: true,
        probe: "Port 8080 refused the connection.",
      });
      const lines = [
        `error: ${UNIT} runs, but is not ready after its readiness timeout`,
        "  detail: Port 8080 refused the connection.",
        `  read its log with: alloco unit logs ${UNIT}`,
      ];
      const ran = yield* deploy(["unit", "deploy", UNIT], [READY, late]);
      assert.strictEqual(ran.code, EXIT.operationFailed);
      assert.deepStrictEqual(ran.err, [...lines, ...UNDO]);
      const again = yield* deploy(["unit", "deploy", UNIT], [late]);
      assert.strictEqual(again.code, EXIT.operationFailed, "the image it has is not ready either");
      const undone = yield* deploy(["unit", "deploy", UNIT, "--undo"], [READY, late]);
      assert.deepStrictEqual(undone.err, lines, "an undo has nothing left to undo");
    }),
  );

  it.live("exits 7 when another deploy or an edit took its place", () =>
    Effect.gen(function* () {
      for (const deployId of ["op_01m83gp9e8ef7bz15dxksj99sv", null]) {
        const other = unitAt({ observedState: "running", runId: NEW_RUN, ready: true, deployId });
        const ran = yield* deploy(["unit", "deploy", UNIT], [READY, other]);
        assert.strictEqual(ran.code, EXIT.operationFailed);
        assert.include(ran.err.join("\n"), "changed again before this deploy was ready");
      }
    }),
  );

  it.live("does not take a run without a check for ready until it has lasted", () =>
    Effect.gen(function* () {
      const up = unitAt({ observedState: "running", runId: NEW_RUN, ready: true });
      const crashed = yield* deploy(
        ["unit", "deploy", UNIT],
        [READY, up, up, unitAt({ observedState: "halted", runId: null })],
        { lasting: "1 minute" },
      );
      assert.strictEqual(crashed.code, EXIT.operationFailed);
      const checked = unitAt({
        observedState: "running",
        runId: NEW_RUN,
        ready: true,
        probe: "ok",
      });
      const passed = yield* deploy(["unit", "deploy", UNIT], [READY, checked], {
        lasting: "1 minute",
      });
      assert.strictEqual(passed.code, EXIT.ok, "a check that passed is enough");
    }),
  );

  it.live("waits for no run on a stopped server, nor when nothing changed", () =>
    Effect.gen(function* () {
      const stopped = yield* deploy(["unit", "deploy", UNIT], [STOPPED]);
      assert.strictEqual(stopped.code, EXIT.ok);
      assert.strictEqual(Arr.filter(stopped.requests, (one) => one === READ).length, 1);
      assert.deepStrictEqual(stopped.out, [`${UNIT}: deployed (${OPERATION})`]);
      const same = yield* deploy(["unit", "deploy", UNIT], [READY]);
      assert.strictEqual(same.code, EXIT.ok);
      assert.deepStrictEqual(same.out, [
        `${UNIT} already runs the latest image; nothing restarted`,
      ]);
    }),
  );

  it.live("does not wait for a server that waits for its dependencies", () =>
    Effect.gen(function* () {
      const waits = unitAt({ observedState: "waiting", runId: null });
      const ran = yield* deploy(["unit", "deploy", UNIT, "--timeout", "5s"], [waits]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.out, [`${UNIT}: deployed (${OPERATION})`]);
    }),
  );

  it.live("says when the node is too old to deploy", () =>
    Effect.gen(function* () {
      const missing = { status: 404, title: "Route not found", type: "about:blank" };
      const fake = node(() => ({ status: 404, json: missing }));
      const ran = yield* alloco(["unit", "deploy", UNIT, "--no-wait"], fake);
      assert.strictEqual(ran.code, EXIT.notFound);
      assert.include(ran.err.join("\n"), "This node does not know this command yet.");
    }),
  );

  it.live("reads nothing with --no-wait", () =>
    Effect.gen(function* () {
      const ran = yield* deploy(["unit", "deploy", UNIT, "--no-wait"], [READY]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.requests, [`POST /v1/units/${UNIT}/actions/deploy`]);
    }),
  );

  it.live("bounds the deploy HTTP call itself by --timeout", () =>
    Effect.gen(function* () {
      const ran = yield* deploy(["unit", "deploy", UNIT, "--timeout", "1s"], [READY], {
        delay: "5 seconds",
      });
      assert.strictEqual(ran.code, EXIT.waitTimedOut);
      assert.deepStrictEqual(ran.err, [
        `error: stopped waiting; the deploy of ${UNIT} may still be in progress`,
        `  check with: alloco unit get ${UNIT}`,
      ]);
    }),
  );
});
