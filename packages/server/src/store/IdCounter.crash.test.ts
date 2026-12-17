/**
 * A real SIGKILL at random points while the node's counter mints, inside and outside commit
 * bodies, reservations included: no ID handed out before a kill is handed out again after it.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import { assert, layer } from "@effect/vitest";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Esbuild from "esbuild";

import * as TestStore from "./TestStore.ts";

const CHILD = NodeURL.fileURLToPath(new URL("IdCounterChild.ts", import.meta.url));
const PACKAGE = NodeURL.fileURLToPath(new URL("../../", import.meta.url));

const RUNS = 12;
/** Contended disks can take over 30 s. */
const TIMEOUT_MS = 90_000;

/** Runs the child until it has handed out at least `atLeast` IDs, then SIGKILLs it. */
const mintThenKill = Effect.fn("mintThenKill")(function* (
  script: string,
  directory: string,
  atLeast: number,
) {
  const path = yield* Config.String("PATH").pipe(Config.withDefault(""));
  return yield* Effect.callback<ReadonlyArray<string>>((resume) => {
    const child = NodeChildProcess.spawn(process.execPath, [script, directory], {
      cwd: PACKAGE,
      env: { PATH: path },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let issued = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      for (const byte of chunk) if (byte === 10) issued++;
      if (issued >= atLeast && !child.killed) child.kill("SIGKILL");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => resume(Effect.die(error)));
    child.once("close", (_code, signal) =>
      resume(
        signal === "SIGKILL"
          ? Effect.succeed(stdout.split("\n").filter((line) => line !== ""))
          : Effect.die(`the child ended without the kill: ${stderr}`),
      ),
    );
    return Effect.sync(() => {
      child.kill("SIGKILL");
    });
  });
});

layer(TestStore.platform, { buildPerTest: true })("ID counter (SIGKILL)", (it) => {
  it.effect(
    "hands no ID out twice across kills, mid-reservation ones included",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-ids-crash-" });
        // Each SIGKILL discards the child’s module cache. Bundle once, as in the
        // image, so twelve fresh processes need not load the entire TS graph.
        const script = yield* fs.makeTempFileScoped({ prefix: "alloco-mint-", suffix: ".mjs" });
        yield* Effect.promise(() =>
          Esbuild.build({
            entryPoints: [CHILD],
            outfile: script,
            bundle: true,
            platform: "node",
            format: "esm",
            target: "node26",
            // As `Bundle.ts` has it: the migrations' `yaml` is CommonJS and requires Node builtins.
            mainFields: ["module", "main"],
            banner: {
              js: 'import { createRequire as __allocoRequire } from "node:module"; const require = __allocoRequire(import.meta.url);',
            },
          }),
        );
        yield* TestStore.boot(TestStore.database(directory))(Effect.void);
        const handed: Array<string> = [];
        for (let run = 0; run < RUNS; run++) {
          // Kill points spread over several blocks: 1024 values each.
          const ids = yield* mintThenKill(script, directory, 500 + ((run * 977) % 4000));
          handed.push(...ids);
        }
        assert.isAbove(handed.length, RUNS * 500);
        // One counter for every prefix: no suffix twice, whatever prefix it went out under.
        const suffixes = handed.map((id) => id.slice(id.indexOf("_") + 1));
        assert.lengthOf(new Set(suffixes), suffixes.length);
      }),
    TIMEOUT_MS,
  );
});
