/** How a command ends: refused by the node, waiting for what it started, or broken off. */
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import * as Calls from "./ApiCalls.ts";
import { EXIT } from "./CliErrors.ts";
import {
  alloco,
  type Answer,
  BUILD,
  buildJson,
  CURSOR,
  node,
  OPERATION,
  operationAt,
  parsed,
  PROJECT,
  UNIT,
} from "./TestApi.ts";
import { watched } from "./TestOutput.ts";

const problem = (status: number, title: string, extra: object = {}): Answer => ({
  status,
  json: { type: "about:blank", title, status, ...extra },
});

const listing = (answer: Answer, json = false) =>
  alloco(
    ["project", "get", PROJECT, ...(json ? ["--json"] : [])],
    node(() => answer),
  );

const ACCEPTED: Answer = { status: 202, json: { operationId: OPERATION } };

/** A node that accepts a deletion, then shows its operation as each of `reads` in turn. */
const deleting = (reads: ReadonlyArray<Answer>, accepted = ACCEPTED) => {
  let read = 0;
  return node(({ method }) => {
    if (method === "DELETE") return accepted;
    read += 1;
    return reads[Math.min(read, reads.length) - 1];
  });
};

const remove = (fake: ReturnType<typeof node>, ...flags: ReadonlyArray<string>) =>
  alloco(["unit", "delete", UNIT, ...flags], fake).pipe(
    Effect.provideService(Calls.PollInterval, "1 millis"),
    Effect.provideService(Calls.PollPatience, "500 millis"),
  );

const RUNNING = operationAt(OPERATION, "running");

describe("a refusal", () => {
  it.effect.each([
    [400, EXIT.invalid],
    [401, EXIT.denied],
    [403, EXIT.denied],
    [404, EXIT.notFound],
    [409, EXIT.conflict],
    [422, EXIT.invalid],
    [500, EXIT.failed],
  ] as const)("of status %i exits %i with its problem", ([status, code]) =>
    Effect.gen(function* () {
      const refused = problem(status, "Refused", { detail: "Because.", code: "why" });
      const ran = yield* listing(refused);
      assert.strictEqual(ran.code, code);
      assert.deepStrictEqual(ran.err.slice(0, 3), [
        `error: Refused (${status})`,
        "  detail: Because.",
        "  code: why",
      ]);
      const json = yield* listing(refused, true);
      assert.strictEqual(json.code, code);
      const printed = yield* parsed(json.out[0]);
      assert.deepStrictEqual(printed, { error: refused.json });
    }),
  );

  it.effect("names the missing right and the link to add it, whole on its own line", () =>
    Effect.gen(function* () {
      const ran = yield* listing(
        problem(403, "Permission denied", {
          missing: [{ kind: "permission", permission: "node.read", scope: "node" }],
          extendUrl: "/account/tokens/tok_k7m4t9?add=node.read",
        }),
      );
      assert.include(ran.err[1], "(node.read)");
      assert.deepStrictEqual(ran.err.slice(2), [
        "  the token's owner can add it at:",
        "http://127.0.0.1:4180/account/tokens/tok_k7m4t9?add=node.read",
      ]);
    }),
  );

  it.effect("says what a request got wrong and where", () =>
    Effect.gen(function* () {
      const ran = yield* listing(
        problem(400, "Invalid", { errors: [{ path: ["name"], message: "Too long" }] }),
      );
      assert.match(ran.err.join("\n"), /name.*Too long/su);
    }),
  );

  it.effect("exits 1 for a node that is gone or answers nonsense, 8 for a lost change", () =>
    Effect.gen(function* () {
      const gone = yield* listing({ status: 0 });
      assert.strictEqual(gone.code, EXIT.failed);
      assert.include(gone.err[0], "cannot reach node");
      const nonsense = yield* listing({
        status: 200,
        chunks: [new TextEncoder().encode("<html>")],
      });
      assert.strictEqual(nonsense.code, EXIT.failed);
      const lost = yield* remove(node(() => ({ status: 0 })));
      assert.strictEqual(lost.code, EXIT.waitTimedOut);
      assert.include(lost.err[0], "the change may have been made");
    }),
  );
});

describe("a command that starts an operation", () => {
  it.live("submits once, reads through node restarts until it is done, and prints both", () =>
    Effect.gen(function* () {
      const fake = deleting([
        RUNNING,
        { status: 0 },
        { status: 503 },
        operationAt(OPERATION, "done"),
      ]);
      const ran = yield* remove(fake, "--json");
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      assert.lengthOf(
        ran.sent.filter(({ method }) => method === "DELETE"),
        1,
      );
      const printed = yield* parsed(ran.out[0]);
      assert.deepNestedInclude(printed, { operationId: OPERATION, "operation.state": "done" });
    }),
  );

  it.live("returns at once with --no-wait", () =>
    Effect.gen(function* () {
      const ran = yield* remove(deleting([]), "--no-wait", "--json");
      assert.lengthOf(ran.sent, 1);
      const printed = yield* parsed(ran.out[0]);
      assert.deepStrictEqual(printed, { operationId: OPERATION, operation: null });
    }),
  );

  it.live("exits 7 when it failed, or as the problem it recorded, naming the server", () =>
    Effect.gen(function* () {
      const failed = yield* remove(
        deleting([operationAt(OPERATION, "failed", { error: "disk full" })]),
        "--json",
      );
      assert.strictEqual(failed.code, EXIT.operationFailed);
      const printed = yield* parsed(failed.out[0]);
      assert.deepStrictEqual(printed, {
        error: { title: "operation failed", detail: "disk full", operationId: OPERATION },
      });
      const conflict = {
        type: "https://alloco.dev/problems/conflict",
        status: 409,
        title: "Request conflicts with the current state",
        detail: "In use.",
        code: "already_exists",
      };
      const refused = yield* remove(
        deleting([operationAt(OPERATION, "failed", { problem: conflict })]),
      );
      assert.strictEqual(refused.code, EXIT.conflict, refused.err.join("\n"));
    }),
  );

  it.live("says how to recover one that needs attention", () =>
    Effect.gen(function* () {
      const machine = {
        phase: "attention",
        next: "recover",
        recovery: ["retry", "abandon"],
        history: [],
        truncated: false,
      };
      const ran = yield* remove(deleting([operationAt(OPERATION, "needs_attention", { machine })]));
      assert.strictEqual(ran.code, EXIT.operationFailed);
      assert.include(ran.err, `  next: alloco operation recover ${OPERATION} retry`);
    }),
  );

  it.live("says the outcome is unknown, never that it failed, when its wait breaks off", () =>
    Effect.gen(function* () {
      const waits = [
        [deleting([RUNNING]), ["--timeout", "1s"], "--timeout passed"],
        [deleting([RUNNING, { status: 0 }]), [], "cannot reach node"],
        [deleting([RUNNING, problem(403, "Denied")]), [], "Denied (403)"],
      ] as const;
      for (const [fake, flags, reason] of waits) {
        const ran = yield* remove(fake, ...flags, "--json");
        assert.strictEqual(ran.code, EXIT.waitTimedOut, reason);
        const printed = yield* parsed(ran.out[0]);
        assert.deepNestedInclude(printed, {
          "error.title": "accepted, end unknown",
          "error.operationId": OPERATION,
        });
        assert.include(ran.out[0], reason);
      }
    }),
  );

  it.live("names what goes on when interrupted, and cancels nothing", () =>
    Effect.gen(function* () {
      const polled = yield* Deferred.make<void>();
      const fake = node(({ method }) => {
        if (method === "DELETE") return ACCEPTED;
        Deferred.doneUnsafe(polled, Exit.void);
        return RUNNING;
      });
      const printed = watched();
      const running = yield* Effect.forkChild(alloco(["unit", "delete", UNIT], fake, { printed }));
      yield* Deferred.await(polled);
      yield* Fiber.interrupt(running);
      assert.include(printed.err.join("\n"), `alloco operation wait ${OPERATION}`);
      assert.isTrue(fake.sent.every(({ method }) => method !== "POST"));
    }),
  );

  it.live("takes a cancelled operation for a success when it asked for that", () =>
    Effect.gen(function* () {
      const fake = node(({ method }) => {
        if (method === "GET") return operationAt(OPERATION, "cancelled");
        return { status: 200, json: buildJson() };
      });
      const cancelled = yield* alloco(["build", "cancel", BUILD], fake);
      assert.strictEqual(cancelled.code, EXIT.ok, cancelled.err.join("\n"));
      const ended = node(() => ({
        status: 200,
        json: buildJson({ finishedAt: "2026-11-23T10:00:00.000Z" }),
      }));
      yield* alloco(["build", "cancel", BUILD], ended);
      assert.lengthOf(ended.sent, 1, "one that ended before has nothing to wait for");
    }),
  );
});

describe("operation wait", () => {
  it.live("exits as the operation did", () =>
    Effect.gen(function* () {
      const wait = (state: string) =>
        alloco(
          ["operation", "wait", OPERATION],
          node(() => operationAt(OPERATION, state)),
        );
      const done = yield* wait("done");
      const failed = yield* wait("failed");
      assert.deepStrictEqual([done.code, failed.code], [EXIT.ok, EXIT.operationFailed]);
    }),
  );
});

const LINES = [
  { seq: 1, text: "one" },
  { seq: 2, text: "two" },
];

describe("build log --follow", () => {
  const following = (state: string, ...flags: ReadonlyArray<string>) => {
    const pages = [
      { entries: LINES.slice(0, 1), next: 1, done: false },
      { entries: LINES.slice(1), next: 2, done: true },
    ];
    let page = 0;
    const fake = node(({ path }) => {
      if (!path.includes("/log")) {
        return { status: 200, json: { cursor: CURSOR, build: buildJson({ state }) } };
      }
      const json = { ...pages[page], epoch: "e", reset: false };
      page += 1;
      return { status: 200, json };
    });
    return alloco(["build", "log", BUILD, "--follow", ...flags], fake).pipe(
      Effect.provideService(Calls.PollInterval, "1 millis"),
    );
  };

  it.live("prints each line once and exits 1 unless the build succeeded", () =>
    Effect.gen(function* () {
      const ran = yield* following("succeeded");
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      assert.deepStrictEqual(ran.out, ["one", "two", `== ${BUILD} succeeded`]);
      assert.match(ran.sent[1]?.path ?? "", /after=1&epoch=e/u);
      const failed = yield* following("failed", "--json");
      assert.strictEqual(failed.code, EXIT.failed);
      assert.lengthOf(failed.out, 2, "one JSON document a page, on one line each");
      assert.isTrue(failed.out.every((line) => !line.includes("\n")));
    }),
  );
});
