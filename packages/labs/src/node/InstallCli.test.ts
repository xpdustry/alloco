/**
 * `alloco install` end to end: the real command and host calls with a root in a temporary
 * directory, alloco's containers in memory, and a node answering `/v1/ready` on loopback once its
 * container runs.
 */
import * as NodeNet from "node:net";

import * as CliExit from "@alloco/cli/CliErrors.ts";
import * as Commands from "@alloco/cli/Commands.ts";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { freePort } from "@alloco/core/http/TestPorts.ts";
import { EngineError } from "@alloco/runtime/engine/EngineErrors.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import * as FakeSelfContainers from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as HostLayer from "@alloco/runtime/host/Host.ts";
import { installCommand } from "@alloco/server/system/cli/InstallCommand.ts";
import { layoutOf } from "@alloco/server/system/InstallSettings.ts";
import { holdUpdaterLock } from "@alloco/server/system/UpdateParts.ts";
import * as UpdateRecord from "@alloco/server/system/UpdateRecord.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { ran } from "#TestOffline.ts";
import { storePublishing } from "#TestPortClaims.ts";

const IMAGE = "registry.example/alloco:0.1.0";
const DIGEST = `sha256:${"d".repeat(64)}`;
const PINNED = `registry.example/alloco@${DIGEST}`;
const IMAGE_ID = ImageId.make(`sha256:${"a".repeat(64)}`);
const GATEWAY = "registry.example/gateway:0.1.0";
const GATEWAY_PINNED = `registry.example/gateway@sha256:${"e".repeat(64)}`;
const ALLOCO_LABELS = {
  "org.opencontainers.image.title": "alloco",
  "org.opencontainers.image.version": "0.1.0",
};
const SOCKET = "/run/containerd/containerd.sock";

const decodeLaunch = Schema.decodeUnknownEffect(UpdateRecord.LaunchSettingsJson);
const encodeLaunch = Schema.encodeEffect(UpdateRecord.LaunchSettingsJson);
const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(UpdateRecord.UpdateRecord));

/** An `update.json` at `stage`. */
const record = (stage: UpdateRecord.Stage) =>
  encodeRecord({
    updateId: "upd-1",
    stage,
    from: {
      containerId: ContainerId.make("old-1"),
      name: "alloco",
      image: "sha256:old",
      imageId: ImageId.make(`sha256:${"0".repeat(64)}`),
      digest: null,
    },
    to: { image: PINNED, version: "0.1.0", digest: DIGEST },
    imageId: IMAGE_ID,
    settingsFile: "/srv/alloco/data/launch.json",
    backup: null,
    failure: null,
    startedAt: 1,
    updatedAt: 2,
  });

/** A server on 127.0.0.1:`port` until the scope closes. */
const holding = (port: number) =>
  Effect.acquireRelease(
    Effect.callback<NodeNet.Server>((resume) => {
      const server = NodeNet.createServer();
      server.listen(port, "127.0.0.1", () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      }),
  );

const world = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const prefix = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-install-" });
  const nodeRoot = `${prefix}/alloco`;
  yield* fs.makeDirectory(nodeRoot);
  yield* fs.chmod(nodeRoot, 0o755);
  const control = yield* FakeSelfContainers.FakeSelfContainersControl;
  control.addRemote(IMAGE, { id: IMAGE_ID, repoDigests: [PINNED], labels: ALLOCO_LABELS });
  control.addRemote(GATEWAY, {
    id: ImageId.make(`sha256:${"b".repeat(64)}`),
    repoDigests: [GATEWAY_PINNED],
  });
  yield* fs.writeFileString(`${prefix}/shipped`, "alloco 0.1.0");
  /** Gives an image the binary that every alloco image has. */
  const ships = (image: ImageId) =>
    control.addImageFile(image, "/usr/local/bin/alloco", `${prefix}/shipped`);
  ships(IMAGE_ID);
  const operations: Array<string> = [];
  control.onCall((operation) => Effect.sync(() => operations.push(operation)));
  /** `engine`: the node reaches the engine, so it is ready. */
  const health: { engine: boolean; identity?: "other" | "missing"; onProbe?: () => void } = {
    engine: true,
  };
  const probed = yield* Queue.unbounded<void>();
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      Queue.offerUnsafe(probed, undefined);
      health.onProbe?.();
      const node = control.all().find((container) => container.running);
      if (node === undefined) {
        return HttpClientResponse.fromWeb(request, new Response("", { status: 503 }));
      }
      const checks = [
        { name: "store", ready: true, detail: "Database readable" },
        health.engine
          ? { name: "engine", ready: true, detail: "containerd answers" }
          : { name: "engine", ready: false, detail: "The container engine is not answering." },
        { name: "gateway", ready: true, detail: "No managed gateway" },
      ];
      const headers = new Headers();
      if (health.identity !== "missing") {
        headers.set(
          "x-alloco-ready",
          Crypto.sha256Hex(health.identity === "other" ? "bystander" : node.id),
        );
      }
      const body = {
        version: "0.1.0",
        buildId: DIGEST,
        checks,
        observedAt: "2026-12-03T00:00:00.000Z",
      };
      return HttpClientResponse.fromWeb(
        request,
        health.engine
          ? Response.json({ status: "ready", ...body }, { headers })
          : Response.json(
              { type: "https://alloco.dev/problems/not-ready", ...body },
              { status: 503, headers },
            ),
      );
    }),
  );
  const host = yield* Host;
  const engine = yield* SelfContainers;
  const platform = Context.make(Host, host).pipe(Context.add(SelfContainers, engine));
  const port = yield* freePort;
  const base = ["install", "--socket", SOCKET];
  const alloco = (argv: ReadonlyArray<string>, env?: Readonly<Record<string, string>>) => {
    const root = Commands.root([installCommand(() => Layer.succeedContext(platform))]);
    return ran(
      CliExit.run(root, [
        ...base,
        ...(argv.includes("--port") ? [] : ["--port", String(port)]),
        ...(argv.includes("--root") ? [] : ["--root", nodeRoot]),
        ...argv,
      ]).pipe(Effect.provideService(HttpClient.HttpClient, http)),
      undefined,
      env,
    ).pipe(
      Effect.raceFirst(
        Queue.take(probed).pipe(Effect.andThen(TestClock.adjust("2 seconds")), Effect.forever),
      ),
    );
  };
  const at = (path: string) => `${prefix}${path}`;
  const hasMode = (path: string, mode: number) =>
    Effect.map(fs.stat(path), (info) => assert.strictEqual(info.mode & 0o777, mode, path));
  const launch = Effect.flatMap(fs.readFileString(`${nodeRoot}/data/launch.json`), decodeLaunch);
  return {
    prefix,
    root: nodeRoot,
    control,
    ships,
    operations,
    health,
    port,
    alloco,
    at,
    hasMode,
    launch,
  };
});

type World = Effect.Success<typeof world>;

const expect = (result: { code: number; out: string; err: string }, code: number) =>
  assert.strictEqual(result.code, code, `${result.out}\n${result.err}`);

/**
 * Nothing written on the host past what the tree held, and no engine call that acts. A real run
 * refused once it locked leaves the data directory with its `updater.lock`.
 */
const untouched = Effect.fn("untouched")(function* (w: World, locked?: "locked") {
  const fs = yield* FileSystem.FileSystem;
  const rooted = yield* fs.readDirectory(w.root);
  assert.deepStrictEqual(rooted, locked === undefined ? [] : ["data"]);
  if (locked !== undefined) {
    const data = yield* fs.readDirectory(`${w.root}/data`);
    assert.deepStrictEqual(data, ["updater.lock"]);
  }
  assert.deepStrictEqual(w.control.calls(), []);
});

const run = <A, E>(
  test: (w: World) => Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope | Host>,
) =>
  Effect.flatMap(world, test).pipe(
    Effect.scoped,
    Effect.provide(FakeSelfContainers.layer),
    Effect.provide([HostLayer.layer(), BunServices.layer]),
  );

describe("alloco install", () => {
  it.effect("installs a node: private directories, launch.json, the container, then words", () =>
    run(
      Effect.fn(function* (w) {
        const done = yield* w.alloco([
          "--image",
          IMAGE,
          "--gateway-image",
          GATEWAY,
          "--node-addresses",
          "203.0.113.7",
        ]);
        expect(done, 0);
        // The root is the host's; what alloco owns under it is private but for the gateway's logs.
        yield* w.hasMode(w.root, 0o755);
        for (const dir of ["data", "volumes", "backups", "engine", "logs/node"]) {
          yield* w.hasMode(`${w.root}/${dir}`, 0o700);
        }
        yield* w.hasMode(`${w.root}/logs`, 0o755);
        yield* w.hasMode(`${w.root}/logs/gateway`, 0o755);
        const fs = yield* FileSystem.FileSystem;
        const top = yield* fs.readDirectory(w.prefix);
        assert.sameMembers(top, ["alloco", "shipped"], "nothing outside the root");
        yield* w.hasMode(`${w.root}/data/launch.json`, 0o600);
        // Anyone on the host may run the command.
        yield* w.hasMode(`${w.root}/bin`, 0o755);
        yield* w.hasMode(`${w.root}/bin/alloco`, 0o755);
        const binary = yield* fs.readFileString(`${w.root}/bin/alloco`);
        assert.strictEqual(binary, "alloco 0.1.0");
        yield* w.hasMode(`${w.root}/bin/alloco.node`, 0o644);

        const launch = yield* w.launch;
        assert.deepStrictEqual(launch.env, {
          ALLOCO_DATA_DIR: `${w.root}/data`,
          ALLOCO_PORT: String(w.port),
          ALLOCO_VOLUMES_DIR: `${w.root}/volumes`,
          ALLOCO_BACKUPS_DIR: `${w.root}/backups`,
          ALLOCO_ENGINE_DIR: `${w.root}/engine`,
          ALLOCO_STATE_DIR: layoutOf(w.root).stateDir,
          ALLOCO_CONTAINERD_SOCKET: SOCKET,
          ALLOCO_GATEWAY_IMAGE: GATEWAY_PINNED,
          ALLOCO_GATEWAY_LOG_DIR: `${w.root}/logs/gateway`,
          ALLOCO_NODE_ADDRESSES: "203.0.113.7",
        });
        const writable = [
          ...["data", "volumes", "backups", "engine", "logs"].map((dir) => `${w.root}/${dir}`),
          "/var/lib/containerd",
          "/run",
          "/sys",
        ];
        assert.deepStrictEqual(launch.mounts, [
          ...writable.map((path) => ({ source: path, target: path, readOnly: false })),
          ...["/etc/hosts", "/etc/resolv.conf"].map((path) => ({
            source: path,
            target: path,
            readOnly: true,
          })),
        ]);

        const node = w.control.byName("alloco");
        assert.isDefined(node);
        assert.deepInclude(node, {
          imageId: IMAGE_ID,
          running: true,
          restartPolicy: "always",
          mounts: launch.mounts,
        });
        assert.deepStrictEqual(node?.env, {
          ...launch.env,
          ALLOCO_NODE_CONTAINER: "alloco",
          ALLOCO_IMAGE: IMAGE_ID,
          ALLOCO_IMAGE_DIGEST: DIGEST,
        });
        assert.deepStrictEqual(w.control.calls(), [
          `pull:${IMAGE}`,
          `pull:${GATEWAY}`,
          "create:alloco",
          "start:alloco",
        ]);
        assert.include(done.err, "alloco runs as container alloco");
        assert.include(done.err, "alloco update run --container alloco --manifest ");
        assert.include(done.err, "alloco recover doctor");
        assert.notInclude(done.err, "a gateway image without --node-addresses");

        // Again, as it was: nothing to do but say so, and the log directory readable again.
        yield* fs.chmod(`${w.root}/logs/gateway`, 0o700);
        const again = yield* w.alloco([
          "--image",
          IMAGE,
          "--gateway-image",
          GATEWAY,
          "--node-addresses",
          "203.0.113.7",
        ]);
        expect(again, 0);
        assert.include(again.err, "launch.json: unchanged");
        assert.include(again.err, "container alloco: already running");
        yield* w.hasMode(`${w.root}/logs/gateway`, 0o755);
        assert.notInclude(again.err, "runs another image");
        assert.lengthOf(
          w.control.calls().filter((call) => call.startsWith("create")),
          1,
        );
      }),
    ),
  );

  it.effect("dry-runs to launch.json on stdout, reading only, asking the engine what it is", () =>
    run(
      Effect.fn(function* (w) {
        const dry = yield* w.alloco([
          "--image",
          IMAGE,
          "--root",
          w.at("/other"),
          "--name",
          "edge",
          "--dry-run",
        ]);
        expect(dry, 0);
        const launch = yield* decodeLaunch(dry.out);
        assert.strictEqual(launch.name, "edge");
        assert.strictEqual(launch.env["ALLOCO_VOLUMES_DIR"], w.at("/other/volumes"));
        assert.include(dry.err, "dry run: every step is only shown");
        const fs = yield* FileSystem.FileSystem;
        const made = yield* fs.exists(w.at("/other"));
        assert.isFalse(made);
        yield* untouched(w);
        assert.deepStrictEqual(Arr.dedupe(w.operations), [
          "version",
          "restartMonitor",
          "storageDir",
        ]);
      }),
    ),
  );

  it.effect("refuses values it cannot use before touching anything", () =>
    run(
      Effect.fn(function* (w) {
        const cases = [
          [["--root", "/srv/x/../../etc"], "must not hold ., .. or empty segments"],
          [["--root", "/srv/a:b"], "may only use letters, digits and _ @ + . / -"],
          [["--root", "/srv/alloco node"], "may only use letters, digits and _ @ + . / -"],
          [["--root", "srv/alloco"], "must be an absolute path"],
          [["--root", "/srv/alloco/"], "without a trailing slash"],
          [["--name", "a/b"], "--name is not a container name"],
          [["--port", "65536"], "--port is not a port: 65536"],
          [["--origins", "https://panel.example,ftp://x"], "'ftp://x' is not an http"],
          [["--s3-loopback-origins", "127.0.0.1:9000"], "--s3-loopback-origins"],
          [["--node-addresses", "203.0.113.7,example.com"], "'example.com' is not an IPv4"],
          [["--address-pool", "10.42.0.0/24"], "--address-pool: '10.42.0.0/24' is not an IPv4 /16"],
          [["--address-pool", "100.64.0.0/16"], "is not private"],
          [["--log-dir", "var/log"], "--log-dir must be an absolute path"],
          [["--log-dir", `${w.root}/data/logs`], "--log-dir must be outside --root"],
          [["--log-dir", `${w.root}/logs`], "--log-dir must be outside --root"],
          [["--log-dir", w.prefix], "--log-dir must be outside"],
          [["--manifest", "/nonexistent/manifest.json"], "cannot read it"],
          [[], "--image or --manifest"],
        ] as const;
        for (const [argv, refusal] of cases) {
          const refused = yield* w.alloco([
            ...(argv.length === 0 ? [] : ["--image", IMAGE]),
            ...argv,
          ]);
          assert.strictEqual(refused.code, 2, `${argv.join(" ")}: ${refused.err}`);
          assert.include(refused.err, refusal, argv.join(" "));
        }
        yield* untouched(w);
        assert.deepStrictEqual(
          w.operations,
          ["inspect", "inspect"],
          "looked for a node to take its image",
        );
      }),
    ),
  );

  it.effect("refuses to run inside the running node's container", () =>
    run(
      Effect.fn(function* (w) {
        const refused = yield* w.alloco(["--image", IMAGE], { ALLOCO_NODE_CONTAINER: "alloco" });
        expect(refused, 1);
        assert.include(refused.err, "`alloco install` would stop the container it runs in");
        assert.include(refused.err, "install.sh");
        yield* untouched(w);
      }),
    ),
  );

  it.effect("names a containerd it cannot run on, which a dry run only warns about", () =>
    run(
      Effect.fn(function* (w) {
        w.control.setVersion(
          EngineError.make({ operation: "version", detail: "containerd 1.7.27 is too old" }),
        );
        const old = yield* w.alloco(["--image", IMAGE]);
        expect(old, 1);
        assert.include(old.err, `containerd at ${SOCKET} cannot run alloco: `);
        assert.include(old.err, "containerd 1.7.27 is too old");
        yield* untouched(w);
        const dry = yield* w.alloco(["--image", IMAGE, "--dry-run"]);
        expect(dry, 0);
        assert.include(dry.err, `warning: containerd at ${SOCKET} cannot run alloco: `);

        w.control.setVersion(Effect.succeed("2.4.4"));
        w.control.setRestartMonitor(
          EngineError.make({ operation: "version", detail: "its restart plugin is disabled" }),
        );
        const unwatched = yield* w.alloco(["--image", IMAGE]);
        expect(unwatched, 1);
        assert.include(unwatched.err, "its restart plugin is disabled");
        yield* untouched(w);
      }),
    ),
  );

  it.effect("has containerd watch a running node that an interrupted install left unwatched", () =>
    run(
      Effect.fn(function* (w) {
        const installed = yield* w.alloco(["--image", IMAGE]);
        expect(installed, 0);
        const node = w.control.byName("alloco");
        if (node === undefined) return assert.fail("the node was made");
        w.control.seed({ ...node, watched: false });

        const dry = yield* w.alloco(["--image", IMAGE, "--dry-run"]);
        expect(dry, 0);
        assert.isFalse(w.control.byName("alloco")?.watched);
        const again = yield* w.alloco(["--image", IMAGE]);
        expect(again, 0);
        assert.deepInclude(w.control.byName("alloco"), { running: true, watched: true });
        assert.deepStrictEqual(w.control.calls().slice(-1), ["policy:alloco=always"]);
      }),
    ),
  );

  it.effect("repairs the restart policy of a stopped node before it starts it", () =>
    run(
      Effect.fn(function* (w) {
        const installed = yield* w.alloco(["--image", IMAGE]);
        expect(installed, 0);
        const node = w.control.byName("alloco");
        if (node === undefined) return assert.fail("the node was made");
        w.control.seed({ ...node, running: false, watched: false, restartPolicy: "no" });
        const again = yield* w.alloco(["--image", IMAGE]);
        expect(again, 0);
        assert.deepInclude(w.control.byName("alloco"), { running: true, restartPolicy: "always" });
        assert.deepStrictEqual(w.control.calls().slice(-2), [
          "policy:alloco=always",
          "start:alloco",
        ]);
      }),
    ),
  );

  it.effect("refuses a container of the node's name that is not an alloco node", () =>
    run(
      Effect.fn(function* (w) {
        w.control.seed({
          id: "foreign",
          name: "alloco",
          image: "nginx:1",
          running: true,
          restartPolicy: "always",
          labels: { "org.opencontainers.image.title": "nginx" },
          env: {},
        });
        const refused = yield* w.alloco(["--image", IMAGE, "--reconfigure"]);
        expect(refused, 1);
        assert.include(refused.err, "Container alloco is not an alloco node (image title: nginx)");
        assert.deepStrictEqual(
          w.control.calls().filter((call) => !call.startsWith("pull")),
          [],
        );
      }),
    ),
  );

  it.effect(
    "says when another process holds the port: fatal, but only a warning in a dry run",
    () =>
      run(
        Effect.fn(function* (w) {
          yield* holding(w.port);
          const dry = yield* w.alloco(["--image", IMAGE, "--dry-run"]);
          expect(dry, 0);
          assert.include(dry.err, `warning: 127.0.0.1:${w.port} is already in use`);
          const refused = yield* w.alloco(["--image", IMAGE]);
          expect(refused, 1);
          assert.include(
            refused.err,
            `error: 127.0.0.1:${w.port} is already in use: pick another --port`,
          );
          yield* untouched(w, "locked");

          // A stopped node configured for the port holds nothing: what does is something else.
          w.control.seed({
            id: "stopped",
            name: "alloco",
            image: IMAGE,
            running: false,
            restartPolicy: "always",
            labels: ALLOCO_LABELS,
            env: { ALLOCO_PORT: String(w.port) },
          });
          const masked = yield* w.alloco(["--image", IMAGE]);
          expect(masked, 1);
          assert.include(masked.err, `127.0.0.1:${w.port} is already in use`);
          assert.deepStrictEqual(w.control.calls(), []);
        }),
      ),
  );

  it.effect("fails on its own container stopping, whatever else answers", () =>
    run(
      Effect.fn(function* (w) {
        // Something else on the port answers healthy throughout.
        w.control.seed({
          id: "bystander",
          name: "bystander",
          image: "nginx:1",
          running: true,
          restartPolicy: "always",
          labels: {},
          env: {},
        });
        w.control.onStart((started) =>
          Effect.sync(() => w.control.seed({ ...started, running: false })),
        );
        const exited = yield* w.alloco(["--image", IMAGE]);
        expect(exited, 1);
        assert.include(
          exited.err,
          `container alloco exited: see \`${w.root}/bin/alloco node logs alloco\``,
        );
        assert.notInclude(exited.err, "alloco runs as container");
      }),
    ),
  );

  it.effect(
    "shares updater.lock with `alloco update run`: neither starts while the other runs",
    () =>
      run(
        Effect.fn(function* (w) {
          const fs = yield* FileSystem.FileSystem;
          const host = yield* Host;
          const data = `${w.root}/data`;
          yield* fs.makeDirectory(data);
          const held = yield* holdUpdaterLock(data).pipe(
            Effect.andThen(w.alloco(["--image", IMAGE, "--reconfigure"])),
            Effect.scoped,
          );
          expect(held, 1);
          assert.include(held.err, `using ${w.root}/data/updater.lock. Wait for it to finish.`);
          assert.deepStrictEqual(w.control.calls(), []);
          const written = yield* fs.exists(`${w.root}/data/launch.json`);
          assert.isFalse(written);

          // An updater starting while the node is placed finds the lock taken.
          const tried: Array<string> = [];
          w.control.onCall((operation) =>
            operation !== "create" && operation !== "start"
              ? Effect.void
              : holdUpdaterLock(data).pipe(
                  Effect.scoped,
                  Effect.provideService(Host, host),
                  Effect.match({
                    onFailure: (error) => tried.push(`${operation}:${error._tag}`),
                    onSuccess: () => tried.push(`${operation}:acquired`),
                  }),
                ),
          );
          const installed = yield* w.alloco(["--image", IMAGE]);
          expect(installed, 0);
          assert.deepStrictEqual(tried, ["create:LockHeld", "start:LockHeld"]);
          // And it is free again once the install is done.
          yield* holdUpdaterLock(data).pipe(Effect.scoped);
        }),
      ),
  );

  it.effect(
    "locks out the updates of the root a node moves from, refusing one it cannot reach",
    () =>
      run(
        Effect.fn(function* (w) {
          const fs = yield* FileSystem.FileSystem;
          const host = yield* Host;
          const old = w.at("/a-previous-root/data");
          yield* fs.makeDirectory(old, { recursive: true });
          const seed = (dataDir: string) =>
            w.control.seed({
              id: w.control.byName("alloco")?.id ?? "moving",
              name: "alloco",
              image: PINNED,
              imageId: IMAGE_ID,
              running: true,
              restartPolicy: "always",
              labels: ALLOCO_LABELS,
              env: {
                ALLOCO_IMAGE: PINNED,
                ALLOCO_PORT: String(w.port),
                ALLOCO_DATA_DIR: dataDir,
              },
            });
          seed(old);

          const held = yield* holdUpdaterLock(old).pipe(
            Effect.andThen(w.alloco(["--image", IMAGE, "--reconfigure"])),
            Effect.scoped,
          );
          expect(held, 1);
          assert.include(held.err, `using ${old}/updater.lock. Wait for it to finish.`);

          const updateFile = `${old}/update.json`;
          const running = yield* record("running");
          yield* fs.writeFileString(updateFile, running);
          const updating = yield* w.alloco(["--image", IMAGE, "--reconfigure"]);
          expect(updating, 1);
          assert.include(updating.err, `Update stage is running in ${old}/update.json`);
          assert.deepStrictEqual(w.control.calls(), []);
          yield* fs.remove(updateFile);

          // An update swapped in before the locks runs from where they do not reach.
          let inspected = 0;
          w.control.onCall((operation) =>
            operation !== "inspect"
              ? Effect.void
              : Effect.sync(() => {
                  inspected += 1;
                  if (inspected === 2) seed("/srv/other/data");
                }),
          );
          const swapped = yield* w.alloco(["--image", IMAGE, "--reconfigure"]);
          expect(swapped, 1);
          assert.include(
            swapped.err,
            "Container alloco moved to /srv/other/data during installation",
          );
          seed(old);

          // Both roots stay locked until the node is placed.
          const tried: Array<string> = [];
          w.control.onCall((operation) =>
            operation !== "create"
              ? Effect.void
              : Effect.forEach(
                  [old, `${w.root}/data`],
                  (dir) =>
                    holdUpdaterLock(dir).pipe(
                      Effect.scoped,
                      Effect.provideService(Host, host),
                      Effect.match({
                        onFailure: (error) => tried.push(`${dir}:${error._tag}`),
                        onSuccess: () => tried.push(`${dir}:acquired`),
                      }),
                    ),
                  { concurrency: 1 },
                ),
          );
          const moved = yield* w.alloco(["--image", IMAGE, "--reconfigure"]);
          expect(moved, 0);
          assert.deepStrictEqual(tried, [`${old}:LockHeld`, `${w.root}/data:LockHeld`]);
          assert.deepInclude(w.control.byName("alloco")?.mounts ?? [], {
            source: `${w.root}/data`,
            target: `${w.root}/data`,
            readOnly: false,
          });

          // Its disk may not be mounted.
          seed(w.at("/gone/data"));
          const calls = w.control.calls().length;
          const gone = yield* w.alloco(["--image", IMAGE, "--reconfigure"]);
          expect(gone, 1);
          assert.include(gone.err, `Its data directory ${w.at("/gone/data")} does not exist.`);
          assert.strictEqual(w.control.calls().length, calls);
        }),
      ),
  );

  it.effect("keeps launch.json unless reconfiguring, then backs it up and remakes the node", () =>
    run(
      Effect.fn(function* (w) {
        const fs = yield* FileSystem.FileSystem;
        const installed = yield* w.alloco(["--image", IMAGE]);
        expect(installed, 0);
        const launchFile = `${w.root}/data/launch.json`;
        const first = yield* fs.readFileString(launchFile);

        const other = yield* w.alloco(["--image", IMAGE, "--origins", "https://panel.example"]);
        expect(other, 1);
        assert.include(other.err, "holds other settings: run again with --reconfigure");
        assert.include(other.err, '+     "ALLOCO_ORIGINS": "https://panel.example"');
        const kept = yield* fs.readFileString(launchFile);
        assert.strictEqual(kept, first);

        // An update moved the node past --image: reconfiguring keeps what it runs.
        const node = w.control.byName("alloco");
        if (node === undefined) return assert.fail("the node was made");
        const newer = ImageId.make(`sha256:${"c".repeat(64)}`);
        w.ships(newer);
        w.control.addImage(newer, { id: newer, repoDigests: [], labels: ALLOCO_LABELS });
        w.control.seed({
          ...node,
          imageId: newer,
          image: newer,
          env: { ...node.env, ALLOCO_IMAGE: newer, ALLOCO_IMAGE_DIGEST: "sha256:newer" },
        });
        const reconfigured = yield* w.alloco([
          "--image",
          IMAGE,
          "--origins",
          "https://panel.example",
          "--address-pool",
          "172.20.0.0/16",
          "--reconfigure",
        ]);
        expect(reconfigured, 0);
        assert.include(reconfigured.err, `container alloco: keeping its image ${newer}`);
        const previous = yield* fs.readFileString(`${launchFile}.previous`);
        assert.strictEqual(previous, first);
        yield* w.hasMode(`${w.root}/data/launch.json.previous`, 0o600);
        const launch = yield* w.launch;
        assert.strictEqual(launch.env["ALLOCO_ORIGINS"], "https://panel.example");
        assert.strictEqual(launch.env["ALLOCO_ADDRESS_POOL"], "172.20.0.0/16");
        const remade = w.control.byName("alloco");
        assert.deepInclude(remade, { imageId: newer, running: true, labels: ALLOCO_LABELS });
        assert.strictEqual(remade?.env["ALLOCO_ORIGINS"], "https://panel.example");
        assert.strictEqual(remade?.env["ALLOCO_IMAGE_DIGEST"], "sha256:newer");
        assert.deepStrictEqual(w.control.calls().slice(-4), [
          "create:alloco-next",
          "remove:alloco",
          "rename:alloco-next->alloco",
          "start:alloco",
        ]);
        assert.deepStrictEqual((yield* fs.readDirectory(`${w.root}/data`)).toSorted(), [
          "launch.json",
          "launch.json.previous",
          "updater.lock",
        ]);
      }),
    ),
  );

  it.effect.each([
    { dies: "create", given: ["--image", IMAGE] },
    { dies: "remove", given: ["--image", IMAGE] },
    { dies: "rename", given: ["--image", IMAGE] },
    { dies: "rename", given: [] },
    { dies: "start", given: ["--image", IMAGE] },
  ] as const)(
    "keeps an updated node's release when a reconfiguration dies at its $dies, then gets $given",
    ({ dies, given }) =>
      run(
        Effect.fn(function* (w) {
          const installed = yield* w.alloco(["--image", IMAGE]);
          expect(installed, 0);
          const node = w.control.byName("alloco");
          if (node === undefined) return assert.fail("the node was made");
          const newer = ImageId.make(`sha256:${"c".repeat(64)}`);
          w.ships(newer);
          w.control.addImage(newer, { id: newer, repoDigests: [], labels: ALLOCO_LABELS });
          w.control.seed({
            ...node,
            imageId: newer,
            image: newer,
            env: { ...node.env, ALLOCO_IMAGE: newer, ALLOCO_IMAGE_DIGEST: "sha256:newer" },
          });
          const reconfigure = w.alloco(["--image", IMAGE, "--reconfigure"]);
          const reached = yield* Deferred.make<void>();
          w.control.onCall((operation) =>
            operation === dies
              ? Effect.andThen(Deferred.succeed(reached, undefined), Effect.never)
              : Effect.void,
          );
          yield* Effect.raceFirst(reconfigure, Deferred.await(reached));
          const hasDied = yield* Deferred.isDone(reached);
          assert.isTrue(hasDied);
          w.control.onCall(() => Effect.void);

          const again = yield* w.alloco([...given, "--reconfigure"]);
          expect(again, 0);
          const [only, ...others] = w.control.all();
          assert.deepStrictEqual(others, []);
          assert.deepInclude(only, { name: "alloco", imageId: newer, running: true });
          assert.strictEqual(only?.env["ALLOCO_IMAGE_DIGEST"], "sha256:newer");
        }),
      ),
  );

  it.effect("leaves another node alone whose name is that of a replacement", () =>
    run(
      Effect.fn(function* (w) {
        const installed = yield* w.alloco(["--image", IMAGE]);
        expect(installed, 0);
        const node = w.control.byName("alloco");
        if (node === undefined) return assert.fail("the node was made");
        w.control.seed({ ...node, id: "other", name: "alloco-next" });
        const before = yield* w.launch;
        const refused = yield* w.alloco(["--reconfigure", "--node-addresses", "203.0.113.8"]);
        expect(refused, 1);
        assert.include(refused.err, "alloco-next is the name");
        const after = yield* w.launch;
        assert.deepStrictEqual(after, before, "the settings of a refused reconfiguration");
        assert.deepStrictEqual(
          w.control.all().map(({ id, running }) => [id, running]),
          [
            [node.id, true],
            ["other", true],
          ],
        );
      }),
    ),
  );

  it.effect("keeps a list that a reconfiguration does not name", () =>
    run(
      Effect.fn(function* (w) {
        const origins = ["--origins", "https://panel.example"];
        const first = yield* w.alloco(["--image", IMAGE, ...origins]);
        expect(first, 0);
        const again = yield* w.alloco(["--image", IMAGE, "--reconfigure"]);
        expect(again, 0);
        const { env } = yield* w.launch;
        assert.strictEqual(env["ALLOCO_ORIGINS"], "https://panel.example");
      }),
    ),
  );

  it.effect("keeps the env an operator set in launch.json that no installer flag sets", () =>
    run(
      Effect.fn(function* (w) {
        const fs = yield* FileSystem.FileSystem;
        const first = yield* w.alloco(["--image", IMAGE, "--origins", "https://old.example"]);
        expect(first, 0);
        const launchFile = `${w.root}/data/launch.json`;
        const operator = {
          ALLOCO_NODE_NAME: "eu-1",
          ALLOCO_LOG_LEVEL: "debug",
          ALLOCO_OTLP_ENDPOINT: "http://127.0.0.1:4318",
          ALLOCO_SYSTEM_BACKUPS_KEEP: "30",
          ALLOCO_GATEWAY_MEMORY_MIB: "2048",
          TZ: "Europe/Brussels",
        };
        const installed = yield* w.launch;
        const edited = yield* encodeLaunch({
          ...installed,
          env: { ...installed.env, ...operator, ALLOCO_ORIGINS: "https://edited.example" },
        });
        yield* fs.writeFileString(launchFile, edited);

        // Only what the flags set counts as a difference.
        const again = yield* w.alloco(["--image", IMAGE, "--origins", "https://edited.example"]);
        expect(again, 0);
        assert.include(again.err, "launch.json: unchanged");

        const reconfigured = yield* w.alloco([
          "--image",
          IMAGE,
          "--origins",
          "https://new.example",
          "--reconfigure",
        ]);
        expect(reconfigured, 0);
        const launch = yield* w.launch;
        assert.deepInclude(launch.env, { ...operator, ALLOCO_ORIGINS: "https://new.example" });
        assert.deepInclude(w.control.byName("alloco")?.env ?? {}, operator);
      }),
    ),
  );

  it.effect("checks new gateway ports against the saved ones and the servers' ports", () =>
    run(
      Effect.fn(function* (w) {
        const moved = yield* w.alloco(["--image", IMAGE, "--https-port", "8443"]);
        expect(moved, 0);
        const reconfigure = (...flags: ReadonlyArray<string>) =>
          w.alloco(["--image", IMAGE, "--reconfigure", ...flags]);
        const partial = yield* reconfigure("--http-port", "443");
        expect(partial, 0);
        const saved = { ALLOCO_HTTP_PORT: "443", ALLOCO_HTTPS_PORT: "8443" };
        const launch = yield* w.launch;
        assert.deepInclude(launch.env, saved);
        const node = w.control.byName("alloco")?.id;

        const panel = yield* reconfigure("--https-port", String(w.port));
        expect(panel, 2);
        assert.include(panel.err, `Port ${w.port} cannot serve both the panel and the gateway.`);
        const kept = yield* reconfigure("--http-port", "8443");
        expect(kept, 1);
        assert.include(kept.err, "Port 8443 cannot serve both HTTP and HTTPS.");

        yield* storePublishing(`${w.root}/data`, { tcp: 9443, udp: 9080 });
        const claimed = yield* reconfigure("--https-port", "9443");
        expect(claimed, 1);
        assert.include(
          claimed.err,
          "The gateway cannot use port 9443/tcp. Server web publishes it.",
        );
        const http3 = yield* reconfigure("--https-port", "9080");
        expect(http3, 1);
        assert.include(http3.err, "The gateway cannot use port 9080/udp.");
        const after = yield* w.launch;
        assert.deepInclude(after.env, saved);
        assert.strictEqual(w.control.byName("alloco")?.id, node, "the node was not replaced");

        const free = yield* reconfigure("--http-port", "9080");
        expect(free, 0);
      }),
    ),
  );

  it.effect("keeps an updated node's gateway and builder when an older manifest reconfigures", () =>
    run(
      Effect.fn(function* (w) {
        const fs = yield* FileSystem.FileSystem;
        const builder = `registry.example/bk@sha256:${"1".repeat(64)}`;
        w.control.addRemote(builder, {
          id: ImageId.make(`sha256:${"f".repeat(64)}`),
          repoDigests: [],
        });
        const file = w.at("/manifest.json");
        yield* fs.writeFileString(
          file,
          `{"version": "0.1.0", "images": {"alloco": "${IMAGE}", "gateway": "${GATEWAY}", "builder": "${builder}"}}`,
        );
        const v1 = ["--manifest", file, "--node-addresses", "203.0.113.10"];
        const installed = yield* w.alloco(v1);
        expect(installed, 0);

        // An update to v2 moved the node and set its release's images in launch.json.
        const v2 = {
          node: ImageId.make(`sha256:${"c".repeat(64)}`),
          gateway: `registry.example/gateway@sha256:${"2".repeat(64)}`,
          builder: `registry.example/bk@sha256:${"3".repeat(64)}`,
        };
        for (const [ref, id] of [
          [v2.node, v2.node],
          [v2.gateway, `sha256:${"4".repeat(64)}`],
          [v2.builder, `sha256:${"5".repeat(64)}`],
        ] as const) {
          w.control.addImage(ref, { id: ImageId.make(id), repoDigests: [], labels: ALLOCO_LABELS });
          w.ships(ImageId.make(id));
        }
        const node = w.control.byName("alloco");
        if (node === undefined) return assert.fail("the node was made");
        w.control.seed({
          ...node,
          imageId: v2.node,
          image: v2.node,
          env: { ...node.env, ALLOCO_IMAGE: v2.node },
        });
        const launch = yield* w.launch;
        const updated = yield* encodeLaunch({
          ...launch,
          env: {
            ...launch.env,
            ALLOCO_GATEWAY_IMAGE: v2.gateway,
            ALLOCO_BUILDER_IMAGE: v2.builder,
          },
        });
        yield* fs.writeFileString(`${w.root}/data/launch.json`, updated);

        const kept = yield* w.alloco([
          ...v1,
          "--origins",
          "https://panel.example",
          "--reconfigure",
        ]);
        expect(kept, 0);
        assert.include(kept.err, "keeping its gateway and builder images where no flag names them");
        assert.deepInclude((yield* w.launch).env, {
          ALLOCO_GATEWAY_IMAGE: v2.gateway,
          ALLOCO_BUILDER_IMAGE: v2.builder,
          ALLOCO_ORIGINS: "https://panel.example",
        });

        // A flag still wins over what the node's release set.
        const given = yield* w.alloco([...v1, "--gateway-image", GATEWAY, "--reconfigure"]);
        expect(given, 0);
        assert.deepInclude((yield* w.launch).env, {
          ALLOCO_GATEWAY_IMAGE: GATEWAY_PINNED,
          ALLOCO_BUILDER_IMAGE: v2.builder,
        });

        // Back on the manifest's own image, the manifest's images are the node's release's.
        const remade = w.control.byName("alloco");
        if (remade === undefined) return assert.fail("the node was remade");
        w.control.seed({
          ...remade,
          imageId: IMAGE_ID,
          image: IMAGE_ID,
          env: { ...remade.env, ALLOCO_IMAGE: IMAGE_ID },
        });
        const back = yield* w.alloco([...v1, "--reconfigure"]);
        expect(back, 0);
        assert.deepInclude((yield* w.launch).env, {
          ALLOCO_GATEWAY_IMAGE: GATEWAY_PINNED,
          ALLOCO_BUILDER_IMAGE: builder,
        });
      }),
    ),
  );

  it.effect("reconfigures after a finished update, never during one or past a broken record", () =>
    run(
      Effect.fn(function* (w) {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${w.root}/data`);
        const updateFile = `${w.root}/data/update.json`;
        const rollingBack = yield* record("rolling_back");
        yield* fs.writeFileString(updateFile, rollingBack);
        const underWay = yield* w.alloco(["--image", IMAGE, "--reconfigure"]);
        expect(underWay, 1);
        assert.include(underWay.err, "Update stage is rolling_back");
        const dry = yield* w.alloco(["--image", IMAGE, "--reconfigure", "--dry-run"]);
        expect(dry, 1);
        assert.include(dry.err, "Update stage is rolling_back");
        yield* fs.writeFileString(updateFile, '{"stage":"done"}');
        const unreadable = yield* w.alloco(["--image", IMAGE]);
        expect(unreadable, 1);
        assert.include(unreadable.err, "Cannot read the update record");
        assert.deepStrictEqual(w.control.calls(), []);
        const rolledBack = yield* record("rolled_back");
        yield* fs.writeFileString(updateFile, rolledBack);
        const finished = yield* w.alloco(["--image", IMAGE, "--reconfigure"]);
        expect(finished, 0);
        assert.include(finished.err, "update record: rolled_back");
      }),
    ),
  );

  it.effect("takes a manifest's images, unless given on their own, once its version matches", () =>
    run(
      Effect.fn(function* (w) {
        const fs = yield* FileSystem.FileSystem;
        const file = w.at("/manifest.json");
        const write = (version: string, images: string) =>
          fs.writeFileString(file, `{"version": "${version}", "images": ${images}}`);
        yield* write(
          "0.1.0",
          `{"alloco": "${IMAGE}", "gateway": "${GATEWAY}", "builder": "moby/buildkit:v0.35.1-rootless"}`,
        );
        const dry = yield* w.alloco([
          "--manifest",
          file,
          "--builder-image",
          "registry.example/bk:2",
          "--dry-run",
        ]);
        expect(dry, 0);
        assert.include(dry.err, `manifest 0.1.0: ${file}`);
        assert.include(dry.err, "warning: a gateway image without --node-addresses");
        const launch = yield* decodeLaunch(dry.out);
        assert.strictEqual(launch.env["ALLOCO_GATEWAY_IMAGE"], GATEWAY);
        assert.strictEqual(launch.env["ALLOCO_BUILDER_IMAGE"], "registry.example/bk:2");

        yield* fs.writeFileString(file, `{"images": {"alloco": "${IMAGE}"}}`);
        const bad = yield* w.alloco(["--manifest", file]);
        assert.strictEqual(bad.code, 2, bad.err);
        assert.include(bad.err, "is not a release manifest");

        yield* write("0.2.0", `{"alloco": "${IMAGE}"}`);
        const mismatch = yield* w.alloco(["--manifest", file]);
        expect(mismatch, 1);
        assert.include(mismatch.err, `${IMAGE} is version 0.1.0, not 0.2.0 as its manifest says`);
        assert.isUndefined(w.control.byName("alloco"));

        yield* write("0.1.0", `{"alloco": "${IMAGE}"}`);
        const matching = yield* w.alloco(["--manifest", file]);
        expect(matching, 0);
        assert.include(matching.err, PINNED);
        assert.strictEqual(w.control.byName("alloco")?.env["ALLOCO_IMAGE_DIGEST"], DIGEST);
      }),
    ),
  );

  it.effect(
    "uses an image the engine has without pulling it, and says how to get one it lacks",
    () =>
      run(
        Effect.fn(function* (w) {
          const missing = yield* w.alloco([
            "--image",
            IMAGE,
            "--gateway-image",
            "registry.example/private:1",
          ]);
          expect(missing, 1);
          assert.include(missing.err, "Cannot pull registry.example/private:1");
          assert.include(
            missing.err,
            "Pull a private image on the host first (ctr -n alloco images pull --user USER registry.example/private:1)",
          );
          assert.isUndefined(w.control.byName("alloco"));

          // Pulled on the host with its own login: found by digest, never pulled again.
          const privateDigest = `registry.example/private@sha256:${"f".repeat(64)}`;
          w.control.addImage("registry.example/private:1", {
            id: ImageId.make(`sha256:${"9".repeat(64)}`),
            repoDigests: [privateDigest],
          });
          const local = "alloco:dev";
          w.control.addImage(local, { id: IMAGE_ID, repoDigests: [], labels: ALLOCO_LABELS });
          const pulls = w.control.calls().length;
          const done = yield* w.alloco([
            "--image",
            local,
            "--gateway-image",
            "registry.example/private:1",
            "--node-addresses",
            "203.0.113.7",
          ]);
          expect(done, 0);
          assert.notInclude(done.err, "+ pull");
          assert.deepStrictEqual(w.control.calls().slice(pulls), ["create:alloco", "start:alloco"]);
          assert.strictEqual(w.control.byName("alloco")?.env["ALLOCO_IMAGE"], IMAGE_ID);
          assert.isUndefined(w.control.byName("alloco")?.env["ALLOCO_IMAGE_DIGEST"]);
          assert.strictEqual((yield* w.launch).env["ALLOCO_GATEWAY_IMAGE"], privateDigest);
        }),
      ),
  );

  it.effect("reconfigures the node it finds, with its images, when not given one", () =>
    run(
      Effect.fn(function* (w) {
        const none = yield* w.alloco(["--reconfigure"]);
        expect(none, 2);
        assert.include(none.err, "no container is named alloco");
        const images = ["--image", IMAGE, "--gateway-image", GATEWAY];
        const installed = yield* w.alloco([...images, "--node-addresses", "203.0.113.7"]);
        expect(installed, 0);
        const before = w.control.byName("alloco");
        const again = yield* w.alloco(["--reconfigure", "--node-addresses", "203.0.113.8"]);
        expect(again, 0);
        const after = w.control.byName("alloco");
        assert.strictEqual(after?.imageId, before?.imageId);
        assert.strictEqual(after?.env["ALLOCO_IMAGE_DIGEST"], DIGEST);
        assert.strictEqual(after?.env["ALLOCO_GATEWAY_IMAGE"], GATEWAY_PINNED);
        assert.strictEqual(after?.env["ALLOCO_NODE_ADDRESSES"], "203.0.113.8");
      }),
    ),
  );

  it.effect("refuses a different node answering on the same port", () =>
    run(
      Effect.fn(function* (w) {
        w.health.identity = "other";
        const result = yield* w.alloco(["--image", IMAGE]);
        expect(result, 1);
        assert.include(result.err, "another node");
      }),
    ),
  );

  it.effect("gives a release without a readiness identity the same 15 seconds to settle", () =>
    run(
      Effect.fn(function* (w) {
        w.health.identity = "missing";
        const start = yield* Clock.currentTimeMillis;
        const result = yield* w.alloco(["--image", IMAGE]);
        expect(result, 0);
        const elapsed = (yield* Clock.currentTimeMillis) - start;
        assert.isAtLeast(elapsed, 15_000);
        assert.isBelow(elapsed, 90_000);
      }),
    ),
  );

  it.effect("lets a node first ready at 84 seconds finish settling past the startup deadline", () =>
    run(
      Effect.fn(function* (w) {
        let probes = 0;
        w.health.onProbe = () => {
          probes += 1;
          w.health.engine = probes > 42;
        };
        const start = yield* Clock.currentTimeMillis;
        const result = yield* w.alloco(["--image", IMAGE]);
        expect(result, 0);
        const elapsed = (yield* Clock.currentTimeMillis) - start;
        assert.isAtLeast(elapsed, 99_000);
      }),
    ),
  );

  it.effect("refuses a node that answers ready between every two restarts", () =>
    run(
      Effect.fn(function* (w) {
        let polls = 0;
        w.control.onCall((operation) =>
          Effect.sync(() => {
            const node = w.control.byName("alloco");
            if (operation !== "inspect" || node?.running !== true) return;
            polls += 1;
            if (polls % 2 === 1) w.control.seed({ ...node, restartCount: node.restartCount + 1 });
          }),
        );
        const result = yield* w.alloco(["--image", IMAGE]);
        expect(result, 1);
        assert.include(result.err, "15s");
      }),
    ),
  );

  it.effect("asks again when the node restarts during a successful readiness probe", () =>
    run(
      Effect.fn(function* (w) {
        let probes = 0;
        w.health.onProbe = () => {
          probes += 1;
          const node = w.control.byName("alloco");
          if (node === undefined) return assert.fail("the node was made");
          if (probes === 1) w.control.seed({ ...node, restartCount: 1 });
        };
        const result = yield* w.alloco(["--image", IMAGE]);
        expect(result, 0);
        assert.isAtLeast(probes, 2);
      }),
    ),
  );

  it.effect.each(["old", "new"])("includes only a new boot refusal from the log tail (%s)", (age) =>
    run(
      Effect.fn(function* (w) {
        const fs = yield* FileSystem.FileSystem;
        const reason = "The store is already in use.";
        const line = `{"message":"boot.refused","annotations":{"reason":"${reason}"}}`;
        const installed = yield* w.alloco(["--image", IMAGE]);
        expect(installed, 0);
        const node = w.control.byName("alloco");
        if (node === undefined) return assert.fail("the node was made");
        w.control.seed({ ...node, running: false, watched: false });
        yield* fs.writeFileString(node.logPath, age === "old" ? line : "x".repeat(1024 * 1024));
        const restarting = yield* Deferred.make<void>();
        w.control.onStart((started) =>
          Effect.gen(function* () {
            if (age === "new")
              yield* fs
                .writeFileString(started.logPath, `\n${line}`, { flag: "a" })
                .pipe(Effect.orDie);
            w.control.seed({ ...started, restarting: true });
            w.control.onCall(() => Deferred.succeed(restarting, undefined).pipe(Effect.asVoid));
          }),
        );
        const fiber = yield* Effect.forkChild(w.alloco(["--image", IMAGE]));
        yield* Deferred.await(restarting);
        yield* TestClock.adjust("90 seconds");
        const result = yield* Fiber.join(fiber);
        expect(result, 1);
        assert.include(result.err, "The node is not ready after 1m 30s");
        assert.strictEqual(result.err.includes(reason), age === "new");
        assert.include(result.err, "node logs alloco");
      }),
    ),
  );

  it.effect("gives up on a node that serves but cannot reach the engine, saying so", () =>
    run(
      Effect.fn(function* (w) {
        w.health.engine = false;
        const result = yield* w.alloco(["--image", IMAGE]);
        expect(result, 1);
        assert.include(
          result.err,
          "The node is not ready after 1m 30s (engine: The container engine is not answering.)",
        );
      }),
    ),
  );

  it.effect("puts the gateway's logs in a --log-dir, keeping its mode", () =>
    run(
      Effect.fn(function* (w) {
        const fs = yield* FileSystem.FileSystem;
        const logs = w.at("/logs");
        yield* fs.makeDirectory(logs);
        yield* fs.chmod(logs, 0o775);
        const done = yield* w.alloco(["--image", IMAGE, "--log-dir", logs]);
        expect(done, 0);
        yield* w.hasMode(logs, 0o775);
        yield* w.hasMode(`${logs}/gateway`, 0o755);
        yield* w.hasMode(`${logs}/node`, 0o700);
        const defaultLogs = yield* fs.exists(`${w.root}/logs`);
        assert.isFalse(defaultLogs);
        const launch = yield* w.launch;
        assert.strictEqual(launch.env["ALLOCO_GATEWAY_LOG_DIR"], `${logs}/gateway`);
        assert.strictEqual(launch.logDir, `${logs}/node`);
        assert.deepInclude(launch.mounts, { source: logs, target: logs, readOnly: false });
        const moved = ["--reconfigure", "--address-pool", "10.45.0.0/16"];
        const reconfigured = yield* w.alloco(moved);
        expect(reconfigured, 0);
        const { env, logDir } = yield* w.launch;
        assert.strictEqual(logDir, `${logs}/node`, "no flag named the log directory");
        assert.deepStrictEqual(env, { ...launch.env, ALLOCO_ADDRESS_POOL: "10.45.0.0/16" });
      }),
    ),
  );

  it.effect(
    "prints the bootstrap link with the one-time code embedded when bootstrap.code exists",
    () =>
      run(
        Effect.fn(function* (w) {
          const fs = yield* FileSystem.FileSystem;
          w.control.onStart(() =>
            fs
              .writeFileString(`${w.root}/data/bootstrap.code`, "boot.fresh-code-123\n")
              .pipe(Effect.orDie),
          );
          const done = yield* w.alloco(["--image", IMAGE]);
          expect(done, 0);
          assert.include(done.err, `http://127.0.0.1:${w.port}/bootstrap#code=boot.fresh-code-123`);
        }),
      ),
  );
});
