/** Changes the node runs as operations end, for the CLI, only when those operations end. */
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { PollInterval, PollPatience } from "./Calls.ts";
import { EXIT } from "./Exit.ts";
import { type Answer, alloco, node, operationAt } from "./TestNode.ts";

const UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";
const OPERATION = "op_01m83gn9e8ef7bz15dxksj99sv";
const EXTRACT = ["file", "extract", UNIT, "/data/world.zip", "/data/world"];

const EXISTS = {
  type: "https://alloco.dev/problems/conflict",
  title: "Request conflicts with the current state",
  status: 409,
  code: "already_exists",
  detail: "/data/world/level.dat already exists",
};

/** A node accepting the extract, then answering each read of its operation from `states`. */
const extracting = (states: ReadonlyArray<Answer>, flags: ReadonlyArray<string> = []) => {
  let reads = 0;
  const fake = node(({ method, path }) => {
    if (method === "POST" && path === `/v1/units/${UNIT}/files/extract`) {
      return { status: 202, json: { operationId: OPERATION } };
    }
    if (method === "GET" && path === `/v1/operations/${OPERATION}`) {
      reads += 1;
      return states[Math.min(reads, states.length) - 1];
    }
    return undefined;
  });
  return alloco([...EXTRACT, ...flags], fake).pipe(
    Effect.provideService(PollInterval, "1 millis"),
    Effect.provideService(PollPatience, "200 millis"),
    Effect.map((ran) => ({ ...ran, reads: Arr.filter(fake.sent, (one) => one.method === "GET") })),
  );
};

describe("cli/api files", () => {
  it.live("waits for the operation an extract started to end before it says so", () =>
    Effect.gen(function* () {
      const ran = yield* extracting([
        operationAt(OPERATION, "running"),
        operationAt(OPERATION, "running"),
        operationAt(OPERATION, "done"),
      ]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.strictEqual(ran.reads.length, 3);
      assert.deepStrictEqual(ran.out, ["extracted /data/world.zip into /data/world"]);
    }),
  );

  it.live("exits as the problem a refused operation recorded says", () =>
    Effect.gen(function* () {
      const ran = yield* extracting([operationAt(OPERATION, "failed", { problem: EXISTS })]);
      assert.strictEqual(ran.code, EXIT.conflict, ran.err.join("\n"));
      assert.include(ran.err.join("\n"), "/data/world/level.dat already exists");
      assert.deepStrictEqual(ran.out, []);
    }),
  );

  it.live("exits 7 with the operation's error when it failed without a problem", () =>
    Effect.gen(function* () {
      const ran = yield* extracting([
        operationAt(OPERATION, "failed", { error: "the helper container exited 137" }),
      ]);
      assert.strictEqual(ran.code, EXIT.operationFailed);
      assert.deepStrictEqual(ran.err, [
        `error: operation ${OPERATION} failed`,
        "  detail: the helper container exited 137",
      ]);
    }),
  );

  it.live("says once which operation it waits for, unless asked for JSON", () =>
    Effect.gen(function* () {
      const running = [
        operationAt(OPERATION, "running"),
        operationAt(OPERATION, "running"),
        operationAt(OPERATION, "done"),
      ];
      const ran = yield* extracting(running);
      assert.deepStrictEqual(ran.err, [`Waiting for operation ${OPERATION}…`]);
      const json = yield* extracting(running, ["--json"]);
      assert.deepStrictEqual(json.err, []);
    }),
  );

  it.live("keeps following through a node restart, and gives up on one that stays gone", () =>
    Effect.gen(function* () {
      const ran = yield* extracting([
        operationAt(OPERATION, "running"),
        { status: 502 },
        { status: 0 },
        { status: 503 },
        operationAt(OPERATION, "done"),
      ]);
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      assert.strictEqual(ran.reads.length, 5);
      const gone = yield* extracting([operationAt(OPERATION, "running"), { status: 504 }]);
      assert.strictEqual(gone.code, EXIT.failed);
      assert.isAbove(gone.reads.length, 3);
    }),
  );

  it.live("stops at once on a read the node refused", () =>
    Effect.gen(function* () {
      const ran = yield* extracting([operationAt(OPERATION, "running"), { status: 404 }]);
      assert.strictEqual(ran.code, EXIT.notFound);
      assert.strictEqual(ran.reads.length, 2);
    }),
  );
});
