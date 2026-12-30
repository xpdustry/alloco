/** A power action or a deploy ends once its run is there, or cannot be. */
import { assert, describe, it } from "@effect/vitest";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as Calls from "./ApiCalls.ts";
import { EXIT } from "./CliErrors.ts";
import { alloco, CURSOR, node, OPERATION, operationAt, parsed, UNIT, unitJson } from "./TestApi.ts";
import { Lasting } from "./UnitWaits.ts";

const [OLD, NEW, LATER] = ["run_00001d", "run_00002d", "run_00003d"] as const;

interface Seen {
  readonly wantedState?: string;
  readonly run?: string;
  readonly ready?: boolean;
  readonly late?: boolean;
  readonly probed?: boolean;
  readonly deployId?: string;
}

const at = (observedState: string, seen: Seen = {}) => {
  const unit = unitJson(5);
  const { ready = false, probed = true } = seen;
  return {
    ...unit,
    observedState,
    wantedState: seen.wantedState ?? "running",
    runtime: {
      ...unit.runtime,
      runId: seen.run ?? null,
      ready,
      readyLate: seen.late ?? false,
      deployId: seen.deployId ?? OPERATION,
      readinessProbe: probed
        ? { at: "2026-12-06T12:00:05.000Z", ok: ready, detail: "HTTP 503" }
        : null,
    },
  };
};

/** Runs `argv` against a node that shows the server as each of `reads` in turn. */
const waiting = Effect.fn("waiting")(function* (
  argv: ReadonlyArray<string>,
  answer: object,
  reads: ReadonlyArray<object>,
  lasting: Duration.Input = "0 millis",
) {
  let read = 0;
  const fake = node(({ method, path }) => {
    if (path.startsWith("/api/operations/")) return operationAt(OPERATION, "done");
    if (method === "POST") return { status: 200, json: { unitId: UNIT, ...answer } };
    read += 1;
    const unit = reads[Math.min(read, reads.length) - 1];
    return { status: 200, json: { cursor: CURSOR, unit } };
  });
  const ran = yield* alloco(argv, fake).pipe(
    Effect.provideService(Calls.PollInterval, "1 millis"),
    Effect.provideService(Lasting, lasting),
  );
  return { ...ran, read };
});

const STARTING = at("starting");
const READY = at("running", { run: NEW, ready: true });

describe("a power action", () => {
  it.live.each([
    ["start", "is ready, not merely running", [STARTING, at("running", { run: NEW }), READY]],
    ["restart", "of the run the node named", [at("running", { run: NEW }), READY]],
    ["stop", "has stopped", [at("stopping", { wantedState: "stopped" }), at("stopped")]],
  ] as const)("%s waits until the server %s", ([action, , reads]) =>
    Effect.gen(function* () {
      const answer = { action, state: "starting", runId: action === "restart" ? NEW : null };
      const ran = yield* waiting(["unit", action, UNIT, "--json"], answer, reads);
      assert.strictEqual(ran.code, EXIT.ok, ran.out.join("\n"));
      assert.strictEqual(ran.read, reads.length);
      const printed = yield* parsed(ran.out[0]);
      assert.deepInclude(printed, {
        unitId: UNIT,
        state: action === "stop" ? "stopped" : "running",
      });
    }),
  );

  it.live.each([
    ["start", "it does not run", [STARTING, at("halted")]],
    ["start", "it does not run", [STARTING, at("stopping", { wantedState: "stopped" })]],
    ["start", "not ready in time: HTTP 503", [at("running", { run: NEW, late: true })]],
    [
      "start",
      `run ${LATER} took over`,
      [at("running", { run: NEW }), at("running", { run: LATER, ready: true })],
    ],
    ["restart", `run ${LATER} took over`, [at("running", { run: LATER, ready: true })]],
    ["stop", "it was started again", [at("starting")]],
  ] as const)("%s exits 7 when %s", ([action, why, reads]) =>
    Effect.gen(function* () {
      const answer = { action, state: "starting", runId: action === "restart" ? NEW : null };
      const ran = yield* waiting(["unit", action, UNIT], answer, reads);
      assert.strictEqual(ran.code, EXIT.operationFailed);
      assert.include(ran.err[0], why);
    }),
  );

  it.live("takes a run without a check for ready only once it has lasted", () =>
    Effect.gen(function* () {
      const up = at("running", { run: NEW, ready: true, probed: false });
      const crashed = yield* waiting(["unit", "start", UNIT], {}, [up, up, at("halted")], "1 hour");
      assert.strictEqual(crashed.code, EXIT.operationFailed);
      const lasted = yield* waiting(["unit", "start", UNIT], {}, [up], "20 millis");
      assert.strictEqual(lasted.code, EXIT.ok);
      assert.isAbove(lasted.read, 1);
    }),
  );

  it.live("gives up after --timeout, and reads nothing with --no-wait", () =>
    Effect.gen(function* () {
      const late = yield* waiting(["unit", "start", UNIT, "--timeout", "1s"], {}, [STARTING]);
      assert.strictEqual(late.code, EXIT.waitTimedOut);
      assert.include(late.err.join("\n"), `alloco unit get ${UNIT}`);
      const unread = yield* waiting(["unit", "restart", UNIT, "--no-wait"], {}, [STARTING]);
      assert.deepStrictEqual([unread.code, unread.read], [EXIT.ok, 0]);
    }),
  );
});

describe("unit deploy", () => {
  const deploy = (reads: ReadonlyArray<object>, ...flags: ReadonlyArray<string>) =>
    waiting(["unit", "deploy", UNIT, ...flags], { operationId: OPERATION, buildId: null }, reads);
  const BEFORE = at("running", { run: OLD, ready: true, deployId: "op_00001d" });
  const PENDING = {
    ...at("running", { run: OLD, ready: true }),
    config: null,
  };

  it.live("sends the source its flags change, or an undo", () =>
    Effect.gen(function* () {
      const bodies = [
        [["--image", "a:2"], { source: { kind: "image", image: "a:2" } }],
        [["--ref", "v2"], { source: { kind: "git", ref: "v2" } }],
        [["--undo"], { undo: true }],
        [[], {}],
      ] as const;
      for (const [flags, body] of bodies) {
        const ran = yield* deploy([BEFORE], "--no-wait", ...flags);
        assert.deepStrictEqual(ran.sent[0]?.body, body);
      }
    }),
  );

  it.live("waits for a ready run other than the one it replaced", () =>
    Effect.gen(function* () {
      const ran = yield* deploy([BEFORE, at("stopping", { run: OLD }), at("stopped"), READY]);
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      assert.strictEqual(ran.read, 4);
    }),
  );

  it.live("waits for no run when the server is stopped, waits, or kept the run it had", () =>
    Effect.gen(function* () {
      for (const after of [at("stopped", { wantedState: "stopped" }), at("waiting"), PENDING]) {
        const ran = yield* deploy([PENDING, after]);
        assert.deepStrictEqual([ran.code, ran.read], [EXIT.ok, 2]);
      }
    }),
  );

  it.live.each([
    ["it does not run", at("halted")],
    ["not ready in time", at("running", { run: NEW, late: true })],
    ["its image was changed again", at("running", { run: NEW, deployId: "op_00003d" })],
  ] as const)("exits 7 when %s", ([why, last]) =>
    Effect.gen(function* () {
      const ran = yield* deploy([BEFORE, at("stopping"), last]);
      assert.strictEqual(ran.code, EXIT.operationFailed);
      assert.include(ran.err[0], why);
    }),
  );
});
