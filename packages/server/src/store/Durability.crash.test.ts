/**
 * Real SIGKILL durability sweep at every point of the commit path. Runs on `os.tmpdir()`, not the
 * RAM disk the other store tests use: run with `TMPDIR` on a real disk to check durability there.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { CommitCoordinator } from "./Commit.ts";
import { CRASH_POINTS } from "./CrashChild.ts";
import { ReadDb } from "./ReadDb.ts";
import * as TestStore from "./TestStore.ts";

const decodeCount = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ count: Schema.Int })]),
);

/** What is durable: how many organisations, and the last event sequence handed out. */
const durable = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const snapshot = yield* readDb.snapshotRead(
    "epoch",
    SqlClient.SqlClient.use((sql) =>
      sql`SELECT count(*) AS count FROM organisations`.pipe(Effect.flatMap(decodeCount)),
    ),
  );
  return { organisations: snapshot.value[0].count, eventSeq: snapshot.eventSeq };
});

const addOrganisation = Effect.fn("addOrganisation")(function* (name: string) {
  const commits = yield* CommitCoordinator;
  const id = yield* Ids.make("org");
  return yield* commits.commit(
    Effect.as(TestStore.insertOrganisation(id, name), {
      result: undefined,
      events: [TestStore.draft("resource.deleted", id)],
    }),
  );
});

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
        const db = new NodeSqlite.DatabaseSync(TestStore.databaseFile(directory), {
          readOnly: true,
        });
        try {
          assert.strictEqual(db.prepare("PRAGMA integrity_check").get()?.["integrity_check"], "ok");
          assert.strictEqual(
            db.prepare("SELECT count(*) AS n FROM organisations").get()?.["n"],
            committed,
          );
          assert.strictEqual(
            db.prepare("SELECT event_seq AS n FROM installation").get()?.["n"],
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
