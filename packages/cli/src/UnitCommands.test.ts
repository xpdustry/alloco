import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { EXIT } from "./CliErrors.ts";
import { Interactive } from "./CliRender.ts";
import { alloco, CURSOR, node, UNIT } from "./TestApi.ts";

const RESULT = {
  exitCode: 0,
  timedOut: false,
  stdout: "",
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
  killed: false,
  durationMs: 1,
};
const decoded = (chunks: ReadonlyArray<Uint8Array>) =>
  chunks.map((chunk) => new TextDecoder().decode(chunk)).join("");

const exec = (result: object, ...flags: ReadonlyArray<string>) =>
  alloco(
    ["unit", "exec", UNIT, ...flags, "--", "sh", "-c", "a  b"],
    node(() => ({ status: 200, json: { ...RESULT, ...result } })),
  );

describe("unit exec", () => {
  it.effect("sends the words as they are, and exits as the program did with its output", () =>
    Effect.gen(function* () {
      const ran = yield* exec(
        { exitCode: 3, stdout: "\u001b[2Jout", stderr: "err\n" },
        "--env",
        "A=b=c",
        "--time-limit",
        "2m",
      );
      assert.strictEqual(ran.code, 3);
      assert.deepStrictEqual(ran.sent[0]?.body, {
        cmd: ["sh", "-c", "a  b"],
        env: [{ key: "A", value: "b=c" }],
        timeoutMs: 120_000,
      });
      assert.deepStrictEqual([decoded(ran.stdout), decoded(ran.stderr)], ["\u001b[2Jout", "err\n"]);
    }),
  );

  it.effect("exits 124 for one that ran out of time, and cleans up what a terminal reads", () =>
    Effect.gen(function* () {
      const late = yield* exec({ exitCode: null, timedOut: true, killed: true });
      assert.strictEqual(late.code, 124);
      const shown = yield* Effect.provideService(
        exec({ stdout: "\u001b[2J\u001b[31mred\n" }),
        Interactive,
        true,
      );
      assert.deepStrictEqual(shown.out, ["\u001b[31mred\u001b[0m"]);
    }),
  );
});

const line = (text: string) => ({ seq: 1, at: "2026-12-06T12:00:00.000Z", stream: "stdout", text });
const run = (id: string, hasLogs: boolean) => ({
  id,
  startedAt: "2026-12-06T12:00:00.000Z",
  exitedAt: null,
  exitCode: null,
  cause: null,
  hasLogs,
});

describe("unit logs", () => {
  it.effect("prints the newest run that kept output, or the run it is given", () =>
    Effect.gen(function* () {
      const fake = () =>
        node(({ path }) => {
          const runs = [run("run_00002d", false), run("run_00001d", true)];
          if (!path.includes("/logs")) {
            return { status: 200, json: { cursor: CURSOR, runs, nextBefore: null } };
          }
          const lines = [line(path.includes("run_00001d") ? "first" : "second")];
          return { status: 200, json: { lines, truncated: false, available: true } };
        });
      const newest = yield* alloco(["unit", "logs", UNIT], fake());
      assert.deepStrictEqual(newest.out, ["first"], newest.err.join("\n"));
      const named = yield* alloco(["unit", "logs", UNIT, "run_00002d", "--limit", "5"], fake());
      assert.deepStrictEqual([named.code, named.out], [EXIT.ok, ["second"]]);
      assert.include(named.sent[0]?.path, "limit=5");
    }),
  );
});
