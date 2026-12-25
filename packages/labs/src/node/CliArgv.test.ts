/**
 * The CLI as people run it, in its own Node process: Node reads some flags itself wherever they
 * stand in argv (`--env-file`), before alloco sees them, so a flag of alloco's must not be one; and
 * only Node says what reaches stdout and which code the process exits with.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

const CLI = NodeURL.fileURLToPath(new URL("../../../server/src/app/Main.ts", import.meta.url));
const MCP_CHILD = NodeURL.fileURLToPath(new URL("./McpServedChild.ts", import.meta.url));

interface Ran {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const spawned = (args: ReadonlyArray<string>, stdin: string, script = CLI) =>
  Effect.callback<Ran>((resume) => {
    const child = NodeChildProcess.execFile(
      process.execPath,
      [script, ...args],
      {
        env: {
          HOME: NodeOS.tmpdir(),
          ALLOCO_CONFIG_DIR: `${NodeOS.tmpdir()}/alloco-argv-test`,
          ALLOCO_URL: "http://127.0.0.1:9",
          ALLOCO_TOKEN: "x",
          ALLOCO_NO_UPDATE_CHECK: "1",
        },
      },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
        resume(Effect.succeed({ code, stdout, stderr }));
      },
    );
    child.stdin?.end(stdin);
  });

describe("alloco in its own Node process", () => {
  it.live("reads a .env file from stdin with --dotenv, which Node leaves alone", () =>
    Effect.gen(function* () {
      const unit = "unt_01m83gn9e8ef7bz15dxksj99sv";
      const ran = yield* spawned(["variable", "set", "--unit", unit, "--dotenv", "-"], "A=1\n");
      // Past Node, alloco reads the file and calls a node that is not there.
      assert.strictEqual(ran.code, 1, ran.stderr);
      assert.include(ran.stderr, "cannot reach node");
    }),
  );

  it.live(
    "exits 1 with the cause on stderr when the MCP server dies, stdout left to protocol",
    () =>
      Effect.gen(function* () {
        const died = yield* spawned(["dies"], "", MCP_CHILD);
        assert.strictEqual(died.code, 1, died.stderr);
        assert.strictEqual(died.stdout, "");
        assert.include(died.stderr, "alloco mcp stopped");
        assert.include(died.stderr, "a tool failed to register");
        const closed = yield* spawned(["closes"], "", MCP_CHILD);
        assert.strictEqual(closed.code, 0, closed.stderr);
        assert.strictEqual(closed.stdout, "");
      }),
  );
});
