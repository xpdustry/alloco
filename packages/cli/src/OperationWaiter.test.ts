/**
 * A command follows the operation it starts unless `--no-wait`: submitted once, read by ID, and
 * never cancelled when the waiting stops. Once the node accepted it, a wait that breaks off says
 * so, names it, and how to follow it.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import * as Calls from "./ApiCalls.ts";
import { EXIT } from "./CliErrors.ts";
import { Interactive, InteractiveErr } from "./CliRender.ts";
import {
  type Answer,
  alloco,
  CURSOR,
  node,
  operationAt,
  buildJson,
  BUILD,
  OPERATION,
  parsed,
  PROJECT,
  UNIT,
  unitJson,
} from "./TestApi.ts";
import { capturing } from "./TestOutput.ts";

const READ = `GET /v1/operations/${OPERATION}`;
const ACCEPTED: Answer = { status: 202, json: { operationId: OPERATION } };

/** A node answering each change with `change`, and each read of the operation with the next state. */
const scripted = (change: Answer, reads: ReadonlyArray<Answer>, onRead?: () => void) => {
  let read = 0;
  return node(({ method, path }) => {
    if (method !== "GET") return change;
    if (path === `/v1/units/${UNIT}`) {
      return { status: 200, json: { cursor: CURSOR, unit: unitJson(5) } };
    }
    if (path === `/v1/builds/${BUILD}`) {
      return { status: 200, json: { cursor: CURSOR, build: buildJson({ state: "cancelled" }) } };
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
  stdin?: string,
) {
  const fake = scripted(change, reads);
  const ran = yield* alloco(argv, fake, stdin === undefined ? {} : { stdin }).pipe(
    Effect.provideService(Calls.PollInterval, "1 millis"),
  );
  return { ...ran, requests: requests(fake) };
});

const DELETE = ["unit", "delete", UNIT];
const WEB = '{"name":"web","kind":"app","process":{"image":"nginx:1.27"}}';
/** `unit delete` reads the server first, for the volumes it keeps. */
const MOUNTS = `GET /v1/units/${UNIT}`;
const DELETED = `DELETE /v1/units/${UNIT}`;
const running = operationAt(OPERATION, "running");
const done = operationAt(OPERATION, "done");

const PROBLEM_401 = {
  type: "https://alloco.dev/problems/unauthenticated",
  title: "Sign in or use a valid token",
  status: 401,
};

describe("cli/api waits", () => {
  it.live("waits unasked for a server's delete: submits once, reads until it is done", () =>
    Effect.gen(function* () {
      const ran = yield* run(DELETE, ACCEPTED, [running, running, done]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.requests, [MOUNTS, DELETED, READ, READ, READ]);
      assert.deepStrictEqual(ran.out, [`deleted ${UNIT} (${OPERATION})`]);
      assert.deepStrictEqual(ran.err, [], "no progress where no one watches");
    }),
  );

  it.live("reports the completed operation after creating a server", () =>
    Effect.gen(function* () {
      const created = yield* run(
        ["unit", "create", "--project", PROJECT, "-"],
        { status: 201, json: { unit: unitJson(4), operationId: OPERATION } },
        [running, done],
        WEB,
      );
      assert.strictEqual(created.code, EXIT.ok, created.err.join("\n"));
      assert.include(created.requests, READ);
      assert.include(created.out, `operation: ${OPERATION} (done)`);
    }),
  );

  it.live("returns at once with --no-wait, and waits unasked everywhere else", () =>
    Effect.gen(function* () {
      const ran = yield* run([...DELETE, "--no-wait"], ACCEPTED, []);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.requests, [MOUNTS, DELETED]);
      assert.include(ran.out.join("\n"), `alloco operation wait ${OPERATION}`);
      const install = yield* run(["unit", "install", UNIT], ACCEPTED, [done]);
      assert.deepStrictEqual(install.requests, [`POST /v1/units/${UNIT}/actions/install`, READ]);
      assert.deepStrictEqual(install.out, [`installed ${UNIT} (${OPERATION})`]);
    }),
  );

  it.live("refuses conflicting wait flags before sending a power action", () =>
    Effect.gen(function* () {
      const both = yield* run(
        ["unit", "start", UNIT, "--no-wait", "--timeout", "5m"],
        ACCEPTED,
        [],
      );
      assert.strictEqual(both.code, EXIT.invalid);
      assert.include(both.err, "error: pass --no-wait or --timeout, not both");
      assert.isEmpty(both.requests);
    }),
  );

  it.live("says --wait is gone, since waiting is the default", () =>
    Effect.gen(function* () {
      const ran = yield* run([...DELETE, "--wait"], ACCEPTED, []);
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.include(ran.err.join("\n"), "waiting is the default now");
      assert.isEmpty(ran.requests);
    }),
  );

  it.live("answers --json with one value of the same shape, waited on or not", () =>
    Effect.gen(function* () {
      const waited = yield* run([...DELETE, "--json"], ACCEPTED, [done]);
      const unwaited = yield* run([...DELETE, "--json", "--no-wait"], ACCEPTED, []);
      const one = yield* parsed(waited.out.join("\n"));
      const other = yield* parsed(unwaited.out.join("\n"));
      assert.deepInclude(one, { unitId: UNIT, operationId: OPERATION });
      assert.deepStrictEqual(other, { unitId: UNIT, operationId: OPERATION, operation: null });
      assert.nestedPropertyVal(one, "operation.state", "done");
      const created = yield* run(
        ["unit", "create", "--project", PROJECT, "-", "--json"],
        { status: 201, json: { unit: unitJson(4), operationId: OPERATION } },
        [done],
        WEB,
      );
      const made = yield* parsed(created.out.join("\n"));
      assert.nestedPropertyVal(made, "operation.state", "done");
    }),
  );

  it.live("shows progress on a terminal only, on stderr", () =>
    Effect.gen(function* () {
      const ran = yield* run(DELETE, ACCEPTED, [running, done]).pipe(
        Effect.provideService(InteractiveErr, true),
        Effect.provideService(Interactive, false),
      );
      assert.deepStrictEqual(ran.err, [
        `Waiting for files.extract ${OPERATION} to end; Ctrl-C stops waiting, not the operation.`,
      ]);
      assert.notInclude(ran.out.join("\n"), "Waiting");
    }),
  );

  it.live("says the state is unknown when it loses the node, not that the change failed", () =>
    Effect.gen(function* () {
      const fake = scripted(ACCEPTED, [running, { status: 0, json: null }]);
      const ran = yield* alloco(DELETE, fake).pipe(
        Effect.provideService(Calls.PollInterval, "1 millis"),
        Effect.provideService(Calls.PollPatience, "20 millis"),
      );
      assert.strictEqual(ran.code, EXIT.waitTimedOut);
      assert.match(
        ran.err[0] ?? "",
        /^error: the node accepted the change but the outcome is unknown: lost the node \(Transport: connection reset/u,
      );
      assert.deepStrictEqual(ran.err.slice(1), [
        "  state: running",
        `  operationId: ${OPERATION}`,
        `  unitId: ${UNIT}`,
        `  follow it with: alloco operation wait ${OPERATION}`,
      ]);
    }),
  );

  it.live("says an accepted change's end is unknown however its wait breaks off", () =>
    Effect.gen(function* () {
      const refusals: ReadonlyArray<Answer> = [
        { status: 401, json: PROBLEM_401 },
        {
          status: 403,
          json: { type: "https://alloco.dev/problems/forbidden", title: "Forbidden", status: 403 },
        },
        { status: 404, json: null },
        { status: 500, json: null },
      ];
      for (const refused of refusals) {
        const text = yield* run(DELETE, ACCEPTED, [running, refused]);
        const json = yield* run([...DELETE, "--json"], ACCEPTED, [running, refused]);
        const status = String(refused.status);
        assert.strictEqual(text.code, EXIT.waitTimedOut, status);
        assert.strictEqual(json.code, EXIT.waitTimedOut, status);
        assert.match(
          text.err[0] ?? "",
          /^error: the node accepted the change but the outcome is unknown: /u,
          status,
        );
        assert.include(text.err, "  state: running", status);
        assert.include(text.err, `  operationId: ${OPERATION}`, status);
        assert.include(text.err, `  unitId: ${UNIT}`, status);
        assert.include(text.err, `  follow it with: alloco operation wait ${OPERATION}`, status);
        const printed = yield* parsed(json.out.join("\n"));
        assert.deepInclude(
          printed,
          {
            error: {
              title: "accepted, end unknown",
              reason: (text.err[0] ?? "").replace(
                "error: the node accepted the change but the outcome is unknown: ",
                "",
              ),
              operationId: OPERATION,
              unitId: UNIT,
              state: "running",
            },
          },
          status,
        );
      }
    }),
  );

  it.live("names the server a failed create left behind", () =>
    Effect.gen(function* () {
      const ran = yield* run(
        ["unit", "create", "--project", PROJECT, "-"],
        { status: 201, json: { unit: unitJson(4), operationId: OPERATION } },
        [operationAt(OPERATION, "failed", { error: "pull failed" })],
        WEB,
      );
      assert.strictEqual(ran.code, EXIT.operationFailed);
      assert.include(ran.err, `  unitId: ${UNIT}`);
      const lost = yield* run(
        ["unit", "create", "--project", PROJECT, "-"],
        { status: 201, json: { unit: unitJson(4), operationId: OPERATION } },
        [{ status: 401, json: PROBLEM_401 }],
        WEB,
      );
      assert.strictEqual(lost.code, EXIT.waitTimedOut);
      assert.include(lost.err, `  unitId: ${UNIT}`);
    }),
  );

  it.live("shows what it holds, exit 0, when a read after the end keeps failing", () =>
    Effect.gen(function* () {
      let rereads = 0;
      const fake = node(({ method, path }) => {
        if (method === "POST")
          return { status: 201, json: { unit: unitJson(4), operationId: OPERATION } };
        if (path === `/v1/units/${UNIT}`) {
          rereads += 1;
          return { status: 500, json: null };
        }
        return path === `/v1/operations/${OPERATION}` ? done : undefined;
      });
      const ran = yield* alloco(["unit", "create", "--project", PROJECT, "-"], fake, {
        stdin: WEB,
      }).pipe(Effect.provideService(Calls.PollInterval, "1 millis"));
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      assert.strictEqual(rereads, 4, "read once, then again three times");
      assert.include(
        ran.err.join("\n"),
        `note: ${OPERATION} is done, but reading the result again failed`,
      );
      assert.include(ran.out, "revision: 4");
      assert.include(ran.out, `operation: ${OPERATION} (done)`);
    }),
  );

  it.live("exits 7 for a failed operation, and as its problem when it has one", () =>
    Effect.gen(function* () {
      const failed = yield* run(DELETE, ACCEPTED, [
        operationAt(OPERATION, "failed", { error: "boom" }),
      ]);
      assert.strictEqual(failed.code, EXIT.operationFailed);
      assert.include(failed.err.join("\n"), OPERATION);
      const refused = yield* run(DELETE, ACCEPTED, [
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
      const fiber = yield* alloco(DELETE, fake, { printed }).pipe(
        Effect.provideService(Calls.PollInterval, "5 millis"),
        Effect.forkChild,
      );
      yield* Deferred.await(polled);
      yield* Fiber.interrupt(fiber);
      assert.deepStrictEqual(printed.err, [
        "error: the node accepted the change but the outcome is unknown: interrupted; it keeps going",
        `  operationId: ${OPERATION}`,
        `  unitId: ${UNIT}`,
        `  follow it with: alloco operation wait ${OPERATION}`,
      ]);
      assert.deepStrictEqual(
        Arr.filter(requests(fake), (one) => !one.startsWith("GET ")),
        [DELETED],
      );
    }),
  );

  it.live("names the operation in JSON however `operation wait` breaks off", () =>
    Effect.gen(function* () {
      const polled = yield* Deferred.make<void>();
      const fake = scripted(ACCEPTED, [running], () => Deferred.doneUnsafe(polled, Effect.void));
      const printed = capturing();
      const fiber = yield* alloco(["operation", "wait", OPERATION, "--json"], fake, {
        printed,
      }).pipe(Effect.provideService(Calls.PollInterval, "5 millis"), Effect.forkChild);
      yield* Deferred.await(polled);
      yield* Fiber.interrupt(fiber);
      assert.include(printed.out.join("\n"), '"title": "interrupted"');
      assert.include(printed.out.join("\n"), `"operationId": "${OPERATION}"`);
    }),
  );

  it.live("shows a waited edit's server as it is afterwards", () =>
    Effect.gen(function* () {
      const ran = yield* run(
        ["unit", "edit", UNIT, "--image", "nginx", "--revision", "4"],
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
        `build create --project prj_01m83gn9e8ef7bz15dxksj99sv --repository https://git.example/app.git --ref main`.split(
          " ",
        ),
        { status: 202, json: { operationId: OPERATION, buildId: BUILD } },
        [operationAt(OPERATION, "failed", { error: "boom" })],
      );
      assert.strictEqual(ran.code, EXIT.operationFailed);
      // Its ID first, before the wait, then again with the failure.
      assert.strictEqual(
        ran.err[0],
        `building ${BUILD} (${OPERATION}); stream its log with: alloco build log ${BUILD} --follow`,
      );
      assert.include(ran.err, `  buildId: ${BUILD}`);
    }),
  );

  it.live("counts a cancel that ended cancelled as success", () =>
    Effect.gen(function* () {
      const ran = yield* run(["build", "cancel", BUILD], { status: 200, json: buildJson() }, [
        operationAt(OPERATION, "cancelled"),
      ]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.include(ran.out.join("\n"), "cancelled");
    }),
  );

  it.live("waits for an operation started earlier", () =>
    Effect.gen(function* () {
      const ran = yield* run(["operation", "wait", OPERATION], ACCEPTED, [running, done]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.requests, [READ, READ]);
      const blocked = operationAt(OPERATION, "needs_attention", {
        error: "worker unconfirmed",
        machine: {
          phase: "blocked",
          next: "cleanup",
          recovery: ["abandon"],
          truncated: true,
          history: [{ phase: "blocked", event: "Blocked", at: "2026-12-06T12:00:01.000Z" }],
        },
      });
      const detail = yield* run(["operation", "get", OPERATION], ACCEPTED, [blocked]);
      assert.strictEqual(detail.code, EXIT.ok);
      assert.match(
        detail.out.join("\n"),
        /phase:\s+blocked\s+next:\s+cleanup\s+recovery:\s+abandon/u,
      );
      assert.include(detail.out, "(earlier transitions omitted)");
      assert.match(detail.out.join("\n"), /Blocked\s+blocked/u);
      const stuck = yield* run(["operation", "wait", OPERATION], ACCEPTED, [blocked]);
      assert.strictEqual(stuck.code, EXIT.operationFailed);
      assert.deepStrictEqual(stuck.err, [
        `error: operation ${OPERATION} needs attention`,
        "  detail: worker unconfirmed",
        `  next: alloco operation recover ${OPERATION} abandon`,
      ]);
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
