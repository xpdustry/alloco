/**
 * The compiled node as the image runs it, on a free loopback port with a fresh data directory and no
 * containerd. The rows that get as far as serving need root: the node sets up its firewall first.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import { ReadinessCheck, VERSION } from "@alloco/contract";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { freePort } from "@alloco/core/http/TestPorts.ts";
import { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import * as Host from "@alloco/runtime/host/Host.ts";
import * as Build from "@alloco/scripts/Build.ts";
import * as TestUpdateRecord from "@alloco/server/system/TestUpdateRecord.ts";
import * as UpdateRecord from "@alloco/server/system/UpdateRecord.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const REPO = NodeURL.fileURLToPath(new URL("../../../../", import.meta.url));
/** Under `dist`, as it is too large for a temporary directory in memory. */
const BINARY = `${REPO}dist/test/alloco`;
/** Built by the first boot, never at import: `test:root` imports this file read-only and runs none of it. */
let compiled: ReturnType<typeof Build.compile> | undefined;
const alloco = Effect.as(
  Effect.promise(() => (compiled ??= Build.compile(VERSION, BINARY))),
  BINARY,
);
const IMAGE = ImageId.make(`sha256:${"a".repeat(64)}`);
/** SIGTERM interrupts the runtime: it ends as an interrupted Effect program does, unkilled. */
const STOPPED = 130;
/** The line the HTTP server logs once it listens: the milestone a request may follow. */
const LISTENING = "Listening on http://127.0.0.1:";

/** The line a refused boot ends on. */
const decodeRefusal = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      message: Schema.Literal("boot.refused"),
      level: Schema.Literal("ERROR"),
      annotations: Schema.Struct({ reason: Schema.String }),
    }),
  ),
);

/**
 * `alloco serve` in a process of its own over a fresh data directory holding a record at `stage`, if
 * given: once it listens or exits, whichever comes first, with all it printed by then.
 */
const boot = Effect.fn("boot")(function* (
  stage?: UpdateRecord.Stage,
  env: Readonly<Record<string, string>> = {},
  /** A root with a data directory, such as an earlier boot left. */
  again?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = again ?? (yield* fs.makeTempDirectoryScoped({ prefix: "alloco-boot-" }));
  const dataDir = `${root}/data`;
  if (again === undefined) yield* fs.makeDirectory(dataDir, { mode: 0o700 });
  if (stage !== undefined) {
    const failure = "check: 0.1.0 is not ready";
    yield* TestUpdateRecord.put(dataDir, stage, { updateId: "upd-boot", failure });
  }
  const port = yield* freePort;
  const path = yield* Config.String("PATH").pipe(Config.withDefault(""));
  const binary = yield* alloco;
  const listening = yield* Deferred.make<void>();
  const exited = yield* Deferred.make<number | null>();
  let output = "";
  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      NodeChildProcess.spawn(binary, ["serve"], {
        cwd: root,
        env: {
          PATH: path,
          ALLOCO_RECIPES_DIR: `${REPO}recipes`,
          ALLOCO_DATA_DIR: dataDir,
          ALLOCO_PORT: String(port),
          ALLOCO_IMAGE: IMAGE,
          ALLOCO_CONTAINERD_SOCKET: `${root}/containerd.sock`,
          ALLOCO_ENGINE_DIR: `${root}/engine`,
          ALLOCO_STATE_DIR: `${root}/state`,
          ALLOCO_VOLUMES_DIR: `${root}/volumes`,
          ALLOCO_BACKUPS_DIR: `${root}/backups`,
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    ),
    (spawned) => Effect.sync(() => spawned.kill("SIGKILL")),
  );
  const awaited: Array<readonly [string, Deferred.Deferred<void>]> = [];
  const heard = (chunk: Buffer) => {
    output += chunk.toString("utf8");
    if (output.includes(LISTENING)) Deferred.doneUnsafe(listening, Exit.void);
    for (const [text, said] of awaited) {
      if (output.includes(text)) Deferred.doneUnsafe(said, Exit.void);
    }
  };
  child.stdout?.on("data", heard);
  child.stderr?.on("data", heard);
  child.once("exit", (code) => Deferred.doneUnsafe(exited, Exit.succeed(code)));
  // A real boot migrates a store and seeds recipes, as long as the machine takes: the row's own
  // timeout is the only bound, and the scope kills the process however the row ends.
  const up = yield* Effect.raceFirst(
    Effect.as(Deferred.await(listening), true),
    Effect.as(Deferred.await(exited), false),
  );
  const client = yield* HttpClient.HttpClient;
  const ended = Deferred.await(exited);
  return {
    up,
    root,
    dataDir,
    output: () => output,
    /** Once it printed `text`. */
    says: Effect.fn("BootProcess.says")(function* (text: string) {
      const said = yield* Deferred.make<void>();
      awaited.push([text, said]);
      if (output.includes(text)) Deferred.doneUnsafe(said, Exit.void);
      yield* Deferred.await(said);
    }),
    get: (route: string) =>
      client.execute(HttpClientRequest.get(`http://127.0.0.1:${port}${route}`)),
    /** SIGTERM, then how it ended. */
    stop: Effect.andThen(
      Effect.sync(() => child.kill("SIGTERM")),
      ended,
    ),
    ended,
  };
});

const decodeChecks = Schema.decodeUnknownEffect(
  Schema.Struct({ checks: Schema.Array(ReadinessCheck) }),
);

const platform = Layer.mergeAll(BunServices.layer, Client.layer, Host.layer());

/** `alloco` run to its end, with all it printed. */
const runBinary = (binary: string, args: ReadonlyArray<string>) =>
  Effect.callback<{ readonly code: number; readonly stdout: string; readonly stderr: string }>(
    (resume) => {
      NodeChildProcess.execFile(binary, [...args], { env: {} }, (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
        resume(Effect.succeed({ code, stdout, stderr }));
      });
    },
  );

// One boot at a time: on a loaded machine concurrent ones each wait on all the others.
describe("the compiled node, run as the image runs it", () => {
  it.live("refuses to boot while an update rolls back, and says why on its last line", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rolling = yield* boot("rolling_back");
      assert.isFalse(rolling.up, rolling.output());
      const code = yield* rolling.ended;
      assert.notStrictEqual(code, 0);
      assert.include(rolling.output(), "update upd-boot to 1.0.0 is rolling back");
      // The reason is the last line, whole, with no stack after it.
      const last = rolling.output().trimEnd().split("\n").at(-1) ?? "";
      const refused = yield* decodeRefusal(last);
      assert.include(refused.annotations.reason, "update upd-boot to 1.0.0 is rolling back");
      assert.include(refused.annotations.reason, "alloco update resume");
      const kept = yield* fs.readFileString(`${rolling.dataDir}/log/alloco.log`);
      assert.include(kept, last, "the refusal is in the node's own log too");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live(
    "says at boot that the last update rolled back, and keeps every line in its own log",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // The node the rollback starts again boots before the record turns `rolled_back`.
        const node = yield* boot("rolling_back", {
          ALLOCO_UPDATE_ID: UpdateRecord.ticketOf("upd-boot", "previous"),
        });
        assert.isTrue(node.up, node.output());
        // Said as it boots, beside the server that already listens.
        yield* node.says('"update.rolled_back"');
        const stopped = yield* node.stop;
        assert.strictEqual(stopped, STOPPED, node.output());
        const said = node.output();
        assert.match(said, /"message":"update\.rolled_back","level":"WARN"/u);
        assert.include(said, '"failure":"check: 0.1.0 is not ready"');
        const kept = yield* fs.readFileString(`${node.dataDir}/log/alloco.log`);
        for (const line of said.split("\n").filter((text) => text.startsWith('{"message"'))) {
          assert.include(kept, line, "the node's own log holds every line it printed");
        }
      }).pipe(Effect.scoped, Effect.provide(platform)),
    { tags: ["root"] },
  );

  // These mostly wait: for a containerd that is not there, and for a collector to refuse what a
  // stop flushes. Each has its own process, port and directory.
  describe.concurrent("while it waits", () => {
    it.live(
      "serves without containerd, alive but not ready, its first-run code private, and stops on SIGTERM",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const node = yield* boot();
          assert.isTrue(node.up, node.output());
          yield* node.says('"recipe.builtin.seeded"');
          const live = yield* node.get("/api/live");
          assert.strictEqual(live.status, 200);
          const ready = yield* node.get("/api/ready");
          assert.strictEqual(ready.status, 503, "liveness is not readiness");
          const body = yield* ready.json;
          const { checks } = yield* decodeChecks(body);
          assert.deepStrictEqual(
            checks.map((check) => [check.name, check.ready]),
            [
              ["store", true],
              ["engine", false],
              ["gateway", true],
            ],
          );
          const codeFile = `${node.dataDir}/bootstrap.code`;
          const info = yield* fs.stat(codeFile);
          assert.strictEqual(info.mode & 0o777, 0o600);
          const code = yield* fs.readFileString(codeFile);
          assert.notInclude(node.output(), code.trim(), "the code never enters a log");
          const stopped = yield* node.stop;
          assert.strictEqual(stopped, STOPPED, node.output());
        }).pipe(Effect.scoped, Effect.provide(platform)),
      { tags: ["root"] },
    );

    it.live(
      "removes the old output of builds from its engine directory",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-boot-" });
          yield* fs.makeDirectory(`${root}/data`, { mode: 0o700 });
          const old = `${root}/engine/logs/bld_old`;
          yield* fs.makeDirectory(old, { recursive: true });
          yield* fs.writeFileString(`${old}/output.log`, "");
          yield* fs.utimes(`${old}/output.log`, 0, 0);
          const node = yield* boot(undefined, {}, root);
          assert.isTrue(node.up, node.output());
          const isKept = yield* fs.exists(old);
          assert.isFalse(isKept);
        }).pipe(Effect.scoped, Effect.provide(platform)),
      { tags: ["root"] },
    );
  });

  it.live("runs the CLI, and the contained worker's probe through bun:ffi", () =>
    Effect.gen(function* () {
      const binary = yield* alloco;
      const version = yield* runBinary(binary, ["--version"]);
      assert.strictEqual(version.stdout.trim(), `alloco v${VERSION}`, version.stderr);
      const probe = yield* runBinary(binary, ["worker", "probe"]);
      assert.strictEqual(probe.code, 0, probe.stderr);
      assert.match(probe.stdout, /^SECCOMP_GUARD fionread=\S+ /u);
    }),
  );
});
