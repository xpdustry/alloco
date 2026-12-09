/** `system starts` shows and sets how the node paces its own starts, on the revision it read. */
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { EXIT } from "./Exit.ts";
import { alloco, node } from "./TestNode.ts";

const SETTINGS = { maxConcurrentStarts: 4, readyTimeoutSeconds: 300, revision: 2 };
const PATH = "/v1/system/starts";

const run = (argv: ReadonlyArray<string>, saved = { ...SETTINGS, revision: 3 }) => {
  const fake = node(({ method }) =>
    method === "GET" ? { status: 200, json: SETTINGS } : { status: 200, json: saved },
  );
  return Effect.map(alloco(["system", "starts", ...argv], fake), (ran) => ({
    ...ran,
    calls: Arr.map(fake.sent, ({ method, path, body }) => ({ method, path, body })),
  }));
};

const READ = { method: "GET", path: PATH, body: undefined };
const put = (body: unknown) => ({ method: "PUT", path: PATH, body });

describe("cli/api system starts", () => {
  it.effect("shows the pacing and its revision", () =>
    Effect.gen(function* () {
      const ran = yield* run(["get"]);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.out, [
        "max concurrent starts: 4",
        "ready timeout:         5m",
        "revision:              2",
      ]);
    }),
  );

  it.effect("changes what it is told to, on the revision it reads", () =>
    Effect.gen(function* () {
      const slots = yield* run(["set", "--max-concurrent-starts", "8"]);
      assert.strictEqual(slots.code, EXIT.ok);
      assert.deepStrictEqual(slots.calls, [
        READ,
        put({ maxConcurrentStarts: 8, readyTimeoutSeconds: 300, revision: 2 }),
      ]);
      const both = yield* run([
        "set",
        "--max-concurrent-starts",
        "1",
        "--ready-timeout",
        "1h",
        "--revision",
        "2",
      ]);
      assert.deepStrictEqual(
        both.calls[1],
        put({
          maxConcurrentStarts: 1,
          readyTimeoutSeconds: 3600,
          revision: 2,
        }),
      );
    }),
  );

  it.effect("refuses nothing to change and values out of bounds before sending", () =>
    Effect.gen(function* () {
      for (const argv of [
        ["set"],
        ["set", "--max-concurrent-starts", "0"],
        ["set", "--max-concurrent-starts", "65"],
        ["set", "--ready-timeout", "4s"],
        ["set", "--ready-timeout", "2h"],
        ["set", "--ready-timeout", "300"],
      ]) {
        const ran = yield* run(argv);
        assert.strictEqual(ran.code, EXIT.invalid, argv.join(" "));
        assert.isEmpty(
          ran.calls.filter((one) => one.method === "PUT"),
          argv.join(" "),
        );
      }
    }),
  );
});
