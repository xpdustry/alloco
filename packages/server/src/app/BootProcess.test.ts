/**
 * The node as the image runs it, bundled (`Bundle.ts`): a real process on a free loopback port and a
 * fresh data directory, with no Docker at all or an empty one. It serves, says it is alive but not
 * ready, seeds the built-in recipes, leaves its first-run code private, stops on SIGTERM, and
 * refuses to boot when the update record says so. The bundled CLI and contained worker run too.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeURL from "node:url";

import { ReadinessCheck, VERSION } from "@alloco/contract";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ContainerId } from "#engine/Objects.ts";
import { ImageId } from "#engine/SelfContainers.ts";
import * as UpdateRecord from "#system/UpdateRecord.ts";
import { freePort } from "#test/Ports.ts";

import * as Bundle from "./Bundle.ts";

const SERVER = NodeURL.fileURLToPath(new URL("../../", import.meta.url));
/** `dist`, where the image keeps it: `import.meta.url`-relative defaults resolve as they do there. */
const DIST = "dist";
/** Built by the first boot, never at import: `test:root` imports this file read-only and runs none of it. */
let bundled: ReturnType<typeof Bundle.bundle> | undefined;
const entry = (name: keyof typeof Bundle.ENTRYPOINTS) =>
  Effect.as(
    Effect.promise(() => (bundled ??= Bundle.bundle(DIST))),
    `${DIST}/${Bundle.ENTRYPOINTS[name]}`,
  );
const IMAGE = ImageId.make(`sha256:${"a".repeat(64)}`);
/** SIGTERM interrupts the runtime: it ends as an interrupted Effect program does, unkilled. */
const STOPPED = 130;
/** The line the HTTP server logs once it listens: the milestone a request may follow. */
const LISTENING = "Listening on http://127.0.0.1:";
/**
 * Node's compile cache, shared by every boot: the first boot compiles the bundle's chunks and the
 * rest reuse them. Entries are keyed by hash.
 */
const COMPILE_CACHE = `${SERVER}node_modules/.cache/boot-compile`;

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

const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(UpdateRecord.UpdateRecord));

/** An `update.json` for update `upd-boot`, at `stage`. */
const recordAt = (stage: UpdateRecord.Stage) =>
  encodeRecord({
    updateId: "upd-boot",
    stage,
    from: {
      containerId: ContainerId.make("old"),
      name: "alloco",
      image: "img@sha256:old",
      imageId: ImageId.make(`sha256:${"0".repeat(64)}`),
      digest: null,
    },
    to: { image: "img@sha256:new", version: "0.1.0", digest: "sha256:new" },
    imageId: IMAGE,
    settingsFile: "/data/launch.json",
    backup: null,
    failure: "check: 0.1.0 is not ready",
    startedAt: 1,
    updatedAt: 1,
  });

/**
 * A Docker that holds nothing and refuses all but being listed. Without one, boot looks for IDs in
 * it for five seconds before it goes on, which only one row is about.
 */
const emptyDocker = Effect.fn("emptyDocker")(function* (socketPath: string) {
  const answers: Readonly<Record<string, string>> = {
    "/info": '{"ServerVersion":"29.0.0"}',
    "/version": '{"Version":"29.0.0","ApiVersion":"1.52"}',
    "/containers/json": "[]",
    "/networks": "[]",
    "/volumes": '{"Volumes":[]}',
    "/images/json": "[]",
  };
  yield* Effect.acquireRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const server = NodeHttp.createServer((request, response) => {
        const route = (request.url ?? "").replace(/^\/v[\d.]+|\?.*$/gu, "");
        const answer = answers[route];
        // No default bridge either: `info` reads that as a 404, and any other refusal as a failure.
        response.statusCode = route === "/networks/bridge" ? 404 : answer === undefined ? 503 : 200;
        response.setHeader("content-type", "application/json");
        response.end(answer ?? '{"message":"not in this Docker"}');
      });
      server.listen(socketPath, () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  );
});

/**
 * The bundled `Boot.ts` in a process of its own over a fresh data directory holding a record at `stage`, if
 * given: once it listens or exits, whichever comes first, with all it printed by then.
 */
const boot = Effect.fn("boot")(function* (
  stage?: UpdateRecord.Stage,
  env: Readonly<Record<string, string>> = {},
  /** A root an earlier boot left, to boot again over its data. */
  again?: string,
  docker: "empty" | "none" = "empty",
) {
  const fs = yield* FileSystem.FileSystem;
  const root = again ?? (yield* fs.makeTempDirectoryScoped({ prefix: "alloco-boot-" }));
  const dataDir = `${root}/data`;
  if (again === undefined) yield* fs.makeDirectory(dataDir, { mode: 0o700 });
  if (stage !== undefined) {
    const record = yield* recordAt(stage);
    yield* fs.writeFileString(`${dataDir}/update.json`, record, { mode: 0o600 });
  }
  const socket = `${root}/docker.sock`;
  if (docker === "empty" && again === undefined) yield* emptyDocker(socket);
  const port = yield* freePort;
  const path = yield* Config.String("PATH").pipe(Config.withDefault(""));
  const script = yield* entry("boot");
  const listening = yield* Deferred.make<void>();
  const exited = yield* Deferred.make<number | null>();
  let output = "";
  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      NodeChildProcess.spawn(process.execPath, [script], {
        cwd: SERVER,
        env: {
          PATH: path,
          NODE_OPTIONS: "--disable-warning=ExperimentalWarning",
          NODE_COMPILE_CACHE: COMPILE_CACHE,
          ALLOCO_DATA_DIR: dataDir,
          ALLOCO_PORT: String(port),
          ALLOCO_IMAGE: IMAGE,
          ALLOCO_DOCKER_SOCKET: socket,
          ALLOCO_VOLUMES_DIR: `${root}/volumes`,
          ALLOCO_MANAGED_DIR: `${root}/managed`,
          ALLOCO_BACKUPS_DIR: `${root}/backups`,
          ALLOCO_CGROUP_ROOT: `${root}/cgroup`,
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

interface Refused {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: string;
}

/** The resource attribute `key` of every batch, once each. */
const resourceValues = (batches: ReadonlyArray<Refused>, key: string) => [
  ...new Set(
    batches.map(
      ({ body }) => body.split(`{"key":"${key}","value":{"stringValue":"`)[1]?.split('"')[0],
    ),
  ),
];

const decodeTraces = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      resourceSpans: Schema.Array(
        Schema.Struct({
          scopeSpans: Schema.Array(
            Schema.Struct({
              spans: Schema.Array(
                Schema.Struct({
                  attributes: Schema.Array(
                    Schema.Struct({
                      key: Schema.String,
                      value: Schema.Struct({ stringValue: Schema.optional(Schema.String) }),
                    }),
                  ),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
);

/** Each span a traces export holds, as its string attributes. */
const spansOf = (body: string) =>
  Effect.map(decodeTraces(body), ({ resourceSpans }) =>
    resourceSpans.flatMap(({ scopeSpans }) =>
      scopeSpans.flatMap(({ spans }) =>
        spans.map(({ attributes }) =>
          Object.fromEntries(attributes.map(({ key, value }) => [key, value.stringValue])),
        ),
      ),
    ),
  );

/**
 * An OTLP collector on a free loopback port that refuses every export, keeping what it was sent. It
 * refuses with a 400: the exporter retries a 5xx until its 3-second shutdown timeout, on every stop.
 */
const failingCollector = Effect.acquireRelease(
  Effect.callback<{
    readonly port: number;
    readonly seen: Array<Refused>;
    readonly server: NodeHttp.Server;
  }>((resume) => {
    const seen: Array<Refused> = [];
    const server = NodeHttp.createServer((request, response) => {
      const chunks: Array<Buffer> = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        seen.push({
          url: request.url ?? "",
          authorization: request.headers.authorization,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        response.statusCode = 400;
        response.end("collector refuses");
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resume(Effect.succeed({ port, seen, server }));
    });
  }),
  ({ server }) =>
    Effect.callback<void>((resume) => {
      server.closeAllConnections();
      server.close(() => resume(Effect.void));
    }),
);

const decodeChecks = Schema.decodeUnknownEffect(
  Schema.Struct({ checks: Schema.Array(ReadinessCheck) }),
);

const platform = Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerNodeHttp);

/** A bundled entrypoint run to its end, with all it printed. */
const runScript = (script: string, args: ReadonlyArray<string>) =>
  Effect.callback<{ readonly code: number; readonly stdout: string; readonly stderr: string }>(
    (resume) => {
      NodeChildProcess.execFile(
        process.execPath,
        [script, ...args],
        { cwd: SERVER, env: { NODE_OPTIONS: "--disable-warning=ExperimentalWarning" } },
        (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
          resume(Effect.succeed({ code, stdout, stderr }));
        },
      );
    },
  );

// One cold boot at a time: concurrent ones compile the same chunks side by side, and on a loaded
// machine each then waits on all the others; in turn, the first warms the cache for the rest.
describe("the bundled node, run as the image runs it", () => {
  it.live("refuses to boot while an update rolls back, and says why on its last line", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rolling = yield* boot("rolling_back");
      assert.isFalse(rolling.up, rolling.output());
      const code = yield* rolling.ended;
      assert.notStrictEqual(code, 0);
      assert.include(rolling.output(), "update upd-boot is rolling back");
      // The reason is the last line, whole: `docker logs --tail 1` shows it, no stack after.
      const last = rolling.output().trimEnd().split("\n").at(-1) ?? "";
      const refused = yield* decodeRefusal(last);
      assert.include(refused.annotations.reason, "update upd-boot is rolling back");
      assert.include(refused.annotations.reason, "alloco update resume");
      const kept = yield* fs.readFileString(`${rolling.dataDir}/log/alloco.log`);
      assert.include(kept, last, "the refusal is in the node's own log too");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("refuses to boot on an address pool it cannot cut project networks from", () =>
    Effect.gen(function* () {
      const node = yield* boot(undefined, { ALLOCO_ADDRESS_POOL: "8.8.0.0/16" });
      assert.isFalse(node.up, node.output());
      const last = node.output().trimEnd().split("\n").at(-1) ?? "";
      const refused = yield* decodeRefusal(last);
      assert.include(
        refused.annotations.reason,
        "ALLOCO_ADDRESS_POOL: '8.8.0.0/16' is not private",
      );
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("refuses to boot as the candidate while the previous node is awaited", () =>
    Effect.gen(function* () {
      const candidate = yield* boot("awaiting_previous", { ALLOCO_UPDATE_ID: "upd-boot" });
      assert.isFalse(candidate.up, candidate.output());
      assert.include(candidate.output(), "this container is not it");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live(
    "says at boot that the last update rolled back, and keeps every line in its own log",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // The node the rollback starts again boots before the record turns `rolled_back`.
        const node = yield* boot("awaiting_previous", {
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
  );

  // These two mostly wait: for a Docker that is not there, and for a collector to refuse what a stop
  // flushes. The rows above warmed the cache, and each has its own process, port and directory.
  describe.concurrent("while it waits", () => {
    it.live(
      "serves without Docker, alive but not ready, its first-run code private, and stops on SIGTERM",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const node = yield* boot(undefined, {}, undefined, "none");
          assert.isTrue(node.up, node.output());
          // Found from a bundle chunk, as from `src/app/`.
          yield* node.says('"recipe.builtin.seeded"');
          const live = yield* node.get("/v1/healthz");
          assert.strictEqual(live.status, 200);
          const ready = yield* node.get("/v1/readyz");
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
    );

    it.live(
      "imports OTLP settings with sealed headers on the first boot, exports with them, and ignores the env after",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const collector = yield* failingCollector;
          const secret = "s3cr3t-bearer-value";
          const env = {
            ALLOCO_OTLP_ENDPOINT: `http://127.0.0.1:${collector.port}/collector`,
            ALLOCO_OTLP_HEADERS: `Authorization=Bearer ${secret}`,
            ALLOCO_SYSTEM_BACKUPS_KEEP: "400",
            ALLOCO_NODE_NAME: "edge-1",
          };
          const first = yield* boot(undefined, env);
          assert.isTrue(first.up, first.output());
          yield* first.says('"node.settings.imported"');
          // The first scheduled backup vets its copy through a SQLite client of its own.
          yield* first.says('"system.backup"');
          const firstStopped = yield* first.stop;
          assert.strictEqual(firstStopped, STOPPED, first.output());
          // Stopping flushes what was batched: the collector refused it.
          assert.isAbove(collector.seen.length, 0, first.output());
          for (const { url, authorization } of collector.seen) {
            assert.match(url, /^\/collector\/v1\/(?:traces|metrics|logs)$/u);
            assert.strictEqual(authorization, `Bearer ${secret}`);
          }
          // The env says otherwise now; the second boot still sends the headers it sealed.
          const changed = "changed-env-bearer";
          const firstBatches = collector.seen.length;
          const again = yield* boot(
            undefined,
            { ...env, ALLOCO_OTLP_HEADERS: `Authorization=Bearer ${changed}` },
            first.root,
          );
          assert.isTrue(again.up, again.output());
          yield* again.says('"node.settings.env_ignored"');
          const againStopped = yield* again.stop;
          assert.strictEqual(againStopped, STOPPED, again.output());
          const secondBatches = collector.seen.slice(firstBatches);
          assert.isAbove(secondBatches.length, 0, again.output());
          for (const { url, authorization } of secondBatches) {
            assert.match(url, /^\/collector\/v1\/(?:traces|metrics|logs)$/u);
            assert.strictEqual(authorization, `Bearer ${secret}`);
          }
          // One identity across both boots: the second continues the first's series.
          const instances = resourceValues(collector.seen, "service.instance.id");
          assert.lengthOf(instances, 1);
          assert.match(instances[0] ?? "", /^ins_/u);
          assert.deepStrictEqual(resourceValues(collector.seen, "host.name"), ["edge-1"]);
          // Every query names its database, or Tempo files it under a "sqlite" node other apps share.
          const exported = yield* Effect.forEach(
            collector.seen.filter(({ url }) => url.endsWith("/v1/traces")),
            ({ body }) => spansOf(body),
            { concurrency: 1 },
          );
          const queries = exported
            .flat()
            .filter((attributes) => attributes["db.system.name"] === "sqlite");
          assert.isNotEmpty(queries, "the boots ran queries under a span");
          for (const attributes of queries)
            assert.strictEqual(attributes["db.namespace"], "alloco.db");
          const said = again.output();
          assert.strictEqual(said.split('"node.settings.env_ignored"').length - 1, 1, said);
          assert.notInclude(said, '"node.settings.imported"');
          const kept = yield* fs.readFileString(`${first.dataDir}/log/alloco.log`);
          for (const text of [first.output(), said, kept]) {
            assert.notInclude(text, secret, "the headers never enter a log");
            assert.notInclude(text, changed, "nor the ones the env says now");
          }
        }).pipe(Effect.scoped, Effect.provide(platform)),
    );
  });

  it.live("skips an OTLP endpoint holding a query, naming it and never what it holds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const node = yield* boot(undefined, {
        ALLOCO_OTLP_ENDPOINT: "http://127.0.0.1:9/?token=synthetic_query#frag",
      });
      assert.isTrue(node.up, node.output());
      yield* node.says('"node.settings.imported"');
      const stopped = yield* node.stop;
      assert.strictEqual(stopped, STOPPED, node.output());
      const kept = yield* fs.readFileString(`${node.dataDir}/log/alloco.log`);
      for (const text of [node.output(), kept]) {
        assert.include(text, "ALLOCO_OTLP_ENDPOINT");
        assert.notInclude(text, "synthetic_query");
        assert.notInclude(text, "/v1/traces");
      }
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("runs the bundled CLI, and the contained worker's probe through node:ffi", () =>
    Effect.gen(function* () {
      const cli = yield* entry("cli");
      const worker = yield* entry("worker");
      const version = yield* runScript(cli, ["--version"]);
      assert.strictEqual(version.stdout.trim(), `alloco v${VERSION}`, version.stderr);
      const probe = yield* runScript(worker, ["probe"]);
      assert.strictEqual(probe.code, 0, probe.stderr);
      assert.match(probe.stdout, /^SECCOMP_GUARD fionread=\S+ /u);
    }),
  );
});
