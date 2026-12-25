/**
 * Real SIGKILL durability sweep at every point of the commit path. Runs on `os.tmpdir()`, not the
 * RAM disk the other store tests use: run with `TMPDIR` on a real disk to check durability there.
 */
import * as BunSqlite from "bun:sqlite";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import { assert, layer } from "@effect/vitest";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { CRASH_POINTS } from "./CrashChild.ts";
import * as TestStore from "./TestStore.ts";

const { addOrganisation, durable } = TestStore;

/** Points before `COMMIT` lose the write; points after it keep it. */
const committedAt = (point: (typeof CRASH_POINTS)[number]) =>
  point === "afterCommit" || point === "inHotUpdate" || point === "inEventHook" ? 1 : 0;

const CHILD = NodeURL.fileURLToPath(new URL("CrashChild.ts", import.meta.url));
const PACKAGE = NodeURL.fileURLToPath(new URL("../../", import.meta.url));

interface Crashed {
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

const crashAt = Effect.fn("crashAt")(function* (directory: string, point: string) {
  const path = yield* Config.String("PATH").pipe(Config.withDefault(""));
  return yield* Effect.callback<Crashed>((resume) => {
    const child = NodeChildProcess.spawn(process.execPath, [CHILD, directory, point], {
      cwd: PACKAGE,
      env: { PATH: path },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => resume(Effect.die(error)));
    child.once("close", (_code, signal) => resume(Effect.succeed({ signal, stdout, stderr })));
    return Effect.sync(() => {
      child.kill("SIGKILL");
    });
  });
});

layer(TestStore.platform, { buildPerTest: true, concurrent: true })(
  "store durability (SIGKILL)",
  (it) => {
    it.effect.each(CRASH_POINTS)("reopens whole after a real SIGKILL at %s", (point) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-crash-" });
        yield* TestStore.boot(TestStore.database(directory))(Effect.void);
        const child = yield* crashAt(directory, point);
        assert.strictEqual(child.signal, "SIGKILL", `${child.stdout}\n${child.stderr}`);

        const committed = committedAt(point);
        const db = new BunSqlite.Database(TestStore.databaseFile(directory), {
          readonly: true,
        });
        try {
          assert.strictEqual(
            db.prepare<Record<string, unknown>, []>("PRAGMA integrity_check").get()?.[
              "integrity_check"
            ],
            "ok",
          );
          assert.strictEqual(
            db
              .prepare<Record<string, unknown>, []>("SELECT count(*) AS n FROM organisation")
              .get()?.["n"],
            committed,
          );
          assert.strictEqual(
            db
              .prepare<Record<string, unknown>, []>("SELECT event_seq AS n FROM installation")
              .get()?.["n"],
            committed,
          );
        } finally {
          db.close();
        }
        // The node opens the crashed directory again, past its preflight, and keeps writing.
        const after = yield* TestStore.boot(TestStore.database(directory))(
          Effect.andThen(addOrganisation("after"), durable),
        );
        assert.deepStrictEqual(after, { organisations: committed + 1, eventSeq: committed + 1 });
      }),
    );
  },
);
