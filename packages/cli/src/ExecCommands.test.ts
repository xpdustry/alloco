/** `alloco unit exec`: the command after `--` as sent, its output passed on, its exit code kept. */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Interactive, InteractiveErr } from "./CliRender.ts";
import { type Answer, alloco, node, UNIT } from "./TestApi.ts";

const ran = (answer: Partial<Record<string, unknown>>): Answer => ({
  status: 200,
  json: {
    exitCode: 0,
    timedOut: false,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    killed: false,
    durationMs: 12,
    ...answer,
  },
});

const decoder = new TextDecoder();
const joined = (chunks: ReadonlyArray<Uint8Array>) =>
  chunks.map((chunk) => decoder.decode(chunk)).join("");

const exec = (
  argv: ReadonlyArray<string>,
  answer: Answer,
  terminals = { out: false, err: false },
) => {
  const fake = node(({ method, path }) =>
    method === "POST" && path === `/v1/units/${UNIT}/exec` ? answer : undefined,
  );
  return alloco(["unit", "exec", UNIT, ...argv], fake).pipe(
    Effect.provideService(Interactive, terminals.out),
    Effect.provideService(InteractiveErr, terminals.err),
    Effect.map((result) => ({
      ...result,
      rawOut: joined(result.stdout),
      rawErr: joined(result.stderr),
    })),
  );
};

describe("cli/api unit exec", () => {
  it.live("sends the words after -- as they are and exits with the command's code", () =>
    Effect.gen(function* () {
      const result = yield* exec(
        ["--workdir", "/data", "--env", "PGUSER=postgres", "--", "psql", "-c", "select 1", "--x"],
        ran({ exitCode: 3, stdout: "one\ntwo\n", stderr: "warn\n" }),
      );
      assert.strictEqual(result.code, 3);
      assert.deepStrictEqual(result.sent[0]?.body, {
        cmd: ["psql", "-c", "select 1", "--x"],
        workdir: "/data",
        env: [{ key: "PGUSER", value: "postgres" }],
      });
      assert.strictEqual(result.rawOut, "one\ntwo\n");
      assert.strictEqual(result.rawErr, "warn\n");
      assert.deepStrictEqual(result.out, []);
      assert.deepStrictEqual(result.err, []);
    }),
  );

  it.live("exits 0 quietly for a command that printed nothing", () =>
    Effect.gen(function* () {
      const result = yield* exec(["--", "true"], ran({}));
      assert.strictEqual(result.code, 0);
      assert.deepStrictEqual(result.out, []);
      assert.deepStrictEqual(result.err, []);
      assert.strictEqual(result.rawOut, "");
      assert.strictEqual(result.rawErr, "");
    }),
  );

  it.live("passes redirected output on byte for byte, without adding a line break", () =>
    Effect.gen(function* () {
      const result = yield* exec(["--", "printf", "abc"], ran({ stdout: "abc", stderr: "x" }));
      assert.strictEqual(result.rawOut, "abc");
      assert.strictEqual(result.rawErr, "x");
    }),
  );

  it.live("cleans up only the stream a terminal reads", () =>
    Effect.gen(function* () {
      const result = yield* exec(
        ["--", "sh", "-c", "noise"],
        ran({ stdout: "\u001b]0;title\u0007out\n", stderr: "\u001b]0;title\u0007err\n" }),
        { out: false, err: true },
      );
      assert.strictEqual(result.rawOut, "\u001b]0;title\u0007out\n");
      assert.strictEqual(result.rawErr, "");
      assert.deepStrictEqual(result.err, ["err"]);
    }),
  );

  it.live("exits 124 and says so when the command ran out of time", () =>
    Effect.gen(function* () {
      const result = yield* exec(
        ["--time-limit", "5s", "--", "sleep", "60"],
        ran({ exitCode: null, timedOut: true, stdout: "partial\n", stdoutTruncated: true }),
      );
      assert.strictEqual(result.code, 124);
      assert.deepStrictEqual(result.sent[0]?.body, { cmd: ["sleep", "60"], timeoutMs: 5000 });
      assert.strictEqual(result.rawOut, "partial\n");
      assert.include(result.err.join("\n"), "ran out of time");
      assert.include(result.err.join("\n"), "may still be running");
      assert.include(result.err.join("\n"), "size limit");
    }),
  );

  it.live("refuses an --env without KEY=", () =>
    Effect.gen(function* () {
      for (const given of ["=hunter2", "hunter2", "1A=hunter2"]) {
        const result = yield* exec(["--env", given, "--", "true"], ran({}));
        assert.strictEqual(result.code, 2, given);
        assert.deepStrictEqual(result.sent, [], given);
        // What was typed may be a secret whose key was forgotten.
        assert.notInclude(result.err.join("\n"), "hunter2", given);
        assert.include(result.err.join("\n"), "expected KEY=value", given);
      }
    }),
  );
});
