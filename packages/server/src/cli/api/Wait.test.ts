/**
 * `--wait` follows the operation a command starts: submitted once, read by ID, and never cancelled
 * when the waiting stops.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import * as Calls from "./Calls.ts";
import { EXIT } from "./Exit.ts";
import { type Answer, alloco, CURSOR, node, operationAt, UNIT, unitJson } from "./TestNode.ts";
import { capturing } from "./TestOutput.ts";

const OPERATION = "op_01m83gn9e8ef7bz15dxksj99sv";
const BUILD = "bld_01m83gn9e8ef7bz15dxksj99sv";
const READ = `GET /v1/operations/${OPERATION}`;
const ACCEPTED: Answer = { status: 202, json: { operationId: OPERATION } };

const build = (state: string) => ({
  id: BUILD,
  projectId: "prj_01m83gn9e8ef7bz15dxksj99sv",
  repository: "https://git.example/app.git",
  ref: "main",
  context: ".",
  dockerfile: "Dockerfile",
  integrationId: null,
  args: {},
  commit: null,
  imageId: null,
  imageBytes: null,
  imageAvailable: false,
  state,
  error: null,
  operationId: OPERATION,
  actor: "system",
  createdAt: "2026-12-06T12:00:00.000Z",
  finishedAt: null,
});

/** A node answering each change with `change`, and each read of the operation with the next state. */
const scripted = (change: Answer, reads: ReadonlyArray<Answer>, onRead?: () => void) => {
  let read = 0;
  return node(({ method, path }) => {
    if (method !== "GET") return change;
    if (path === `/v1/units/${UNIT}`) {
      return { status: 200, json: { cursor: CURSOR, unit: unitJson(5) } };
    }
    if (path === `/v1/builds/${BUILD}`) {
      return { status: 200, json: { cursor: CURSOR, build: build("cancelled") } };
    }
    if (path !== `/v1/operations/${OPERATION}`) return undefined;
    read += 1;
    onRead?.();
    return reads[Math.min(read, reads.length) - 1];
  });
};

const requests = (fake: ReturnType<typeof node>) =>
  Arr.map(fake.sent, ({ method, path }) => `${method} ${path}`);

const run = Effect.fn("run")(function* (
  argv: ReadonlyArray<string>,
  change: Answer,
  reads: ReadonlyArray<Answer>,
) {
  const fake = scripted(change, reads);
  const ran = yield* alloco(argv, fake).pipe(Effect.provideService(Calls.PollInterval, "1 millis"));
  return { ...ran, requests: requests(fake) };
});

const DELETE = ["unit", "delete", UNIT];
const DELETED = `DELETE /v1/units/${UNIT}`;
const running = operationAt(OPERATION, "running");
const done = operationAt(OPERATION, "done");

describe("cli/api --wait", () => {
  it.live("submits once and reads the operation until it is done", () =>
    Effect.gen(function* () {
      const ran = yield* run([...DELETE, "--wait"], ACCEPTED, [running, running, done]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.requests, [DELETED, READ, READ, READ]);
      assert.deepStrictEqual(ran.out, [`${OPERATION} done`]);
    }),
  );

  it.live("does not wait unasked", () =>
    Effect.gen(function* () {
      const ran = yield* run(DELETE, ACCEPTED, []);
      assert.deepStrictEqual(ran.requests, [DELETED]);
      assert.include(ran.out.join("\n"), `alloco operation wait ${OPERATION}`);
    }),
  );

  it.live("exits 7 for a failed operation, and as its problem when it has one", () =>
    Effect.gen(function* () {
      const failed = yield* run([...DELETE, "--wait"], ACCEPTED, [
        operationAt(OPERATION, "failed", { error: "boom" }),
      ]);
      assert.strictEqual(failed.code, EXIT.operationFailed);
      assert.include(failed.err.join("\n"), OPERATION);
      const refused = yield* run([...DELETE, "--wait"], ACCEPTED, [
        operationAt(OPERATION, "failed", {
          problem: {
            type: "https://alloco.dev/problems/conflict",
            title: "Request conflicts with the current state",
            status: 409,
            code: "stale_revision",
            detail: "changed",
          },
        }),
      ]);
      assert.strictEqual(refused.code, EXIT.conflict);
      assert.include(refused.err, `  operation: ${OPERATION}`);
    }),
  );

  it.live("gives up after --timeout with the operation's ID, and cancels nothing", () =>
    Effect.gen(function* () {
      const fake = scripted(ACCEPTED, [running]);
      const ran = yield* alloco([...DELETE, "--timeout", "1s", "--json"], fake).pipe(
        Effect.provideService(Calls.PollInterval, "100 millis"),
      );
      assert.strictEqual(ran.code, EXIT.waitTimedOut);
      assert.include(ran.out.join("\n"), `"operationId": "${OPERATION}"`);
      assert.include(ran.out.join("\n"), '"state": "running"');
      assert.deepStrictEqual(
        Arr.filter(requests(fake), (one) => !one.startsWith("GET ")),
        [DELETED],
      );
    }),
  );

  it.live("names the operation when interrupted, and cancels nothing", () =>
    Effect.gen(function* () {
      const polled = yield* Deferred.make<void>();
      const fake = scripted(ACCEPTED, [running], () => Deferred.doneUnsafe(polled, Effect.void));
      const printed = capturing();
      const fiber = yield* alloco([...DELETE, "--wait"], fake, { printed }).pipe(
        Effect.provideService(Calls.PollInterval, "5 millis"),
        Effect.forkChild,
      );
      yield* Deferred.await(polled);
      yield* Fiber.interrupt(fiber);
      assert.include(printed.err.join("\n"), `interrupted: operation ${OPERATION} keeps going`);
      assert.deepStrictEqual(
        Arr.filter(requests(fake), (one) => !one.startsWith("GET ")),
        [DELETED],
      );
    }),
  );

  it.live("shows a waited edit's server as it is afterwards", () =>
    Effect.gen(function* () {
      const ran = yield* run(
        ["unit", "edit", UNIT, "--image", "nginx", "--revision", "4", "--wait"],
        { status: 200, json: { unit: unitJson(4), operationId: OPERATION } },
        [done],
      );
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.requests, [
        `PATCH /v1/units/${UNIT}`,
        READ,
        `GET /v1/units/${UNIT}`,
      ]);
      assert.include(ran.out, "revision: 5");
      assert.include(ran.out, `operation: ${OPERATION} (done)`);
    }),
  );

  it.live("names a failed build, to read its log", () =>
    Effect.gen(function* () {
      const ran = yield* run(
        `build create --project prj_01m83gn9e8ef7bz15dxksj99sv --repository https://git.example/app.git --ref main --wait`.split(
          " ",
        ),
        { status: 202, json: { operationId: OPERATION, buildId: BUILD } },
        [operationAt(OPERATION, "failed", { error: "boom" })],
      );
      assert.strictEqual(ran.code, EXIT.operationFailed);
      assert.include(ran.err, `  buildId: ${BUILD}`);
    }),
  );

  it.live("counts a cancel that ended cancelled as success", () =>
    Effect.gen(function* () {
      const ran = yield* run(
        ["build", "cancel", BUILD, "--wait"],
        { status: 200, json: build("running") },
        [operationAt(OPERATION, "cancelled")],
      );
      assert.strictEqual(ran.code, EXIT.ok);
      assert.include(ran.out.join("\n"), "cancelled");
    }),
  );

  it.live("waits for an operation started earlier", () =>
    Effect.gen(function* () {
      const ran = yield* run(["operation", "wait", OPERATION], ACCEPTED, [running, done]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.requests, [READ, READ]);
      const stuck = yield* run(["operation", "wait", OPERATION], ACCEPTED, [
        operationAt(OPERATION, "needs_attention", { error: "worker unconfirmed" }),
      ]);
      assert.strictEqual(stuck.code, EXIT.operationFailed);
      assert.include(stuck.err[0] ?? "", `alloco operation recover ${OPERATION}`);
    }),
  );

  it.live("refuses a duration without a unit", () =>
    Effect.gen(function* () {
      const ran = yield* run([...DELETE, "--timeout", "90"], ACCEPTED, []);
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.isEmpty(ran.requests);
    }),
  );
});
