/**
 * `alloco install` end to end: the real command and host calls over a host tree in a temporary
 * directory (the `--host-prefix` `install.sh` binds), alloco's containers in memory, and a node
 * answering `/v1/readyz` on loopback once its container runs.
 */
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as Commands from "#cli/api/Commands.ts";
import * as CliExit from "#cli/api/Exit.ts";
import { installCommand } from "#cli/system/InstallCommand.ts";
import * as Standalone from "#cli/system/Standalone.ts";
import * as FakeSelfContainers from "#engine/FakeSelfContainers.ts";
import { ContainerId } from "#engine/Objects.ts";
import { ImageId, SelfContainers } from "#engine/SelfContainers.ts";
import { Host } from "#host/Host.ts";
import * as HostLayer from "#host/Host.ts";
import { holdUpdaterLock } from "#system/UpdateParts.ts";
import * as UpdateRecord from "#system/UpdateRecord.ts";

import { ran } from "./TestOffline.ts";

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
const ROOT = "/srv/alloco";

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
    settingsFile: "/data/launch.json",
    backup: null,
    failure: null,
    startedAt: 1,
    updatedAt: 2,
  });

/** A loopback port nothing holds right now. */
const freePort = Effect.callback<number>((resume) => {
  const server = NodeNet.createServer();
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    server.close(() => resume(Effect.succeed(port)));
  });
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

/** The host tree `install.sh` binds under `/host`, as a Debian host with Docker has it. */
const hostTree = Effect.fn("hostTree")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  for (const dir of ["sys/fs/cgroup", "run", "etc", "srv/alloco"]) {
    yield* fs.makeDirectory(`${prefix}/${dir}`, { recursive: true });
  }
  yield* fs.writeFileString(`${prefix}/sys/fs/cgroup/cgroup.controllers`, "cpu io memory pids\n");
  yield* fs.chmod(`${prefix}/srv/alloco`, 0o755);
});

const world = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const prefix = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-install-" });
  yield* hostTree(prefix);
  const control = yield* FakeSelfContainers.FakeSelfContainersControl;
  control.addRemote(IMAGE, { id: IMAGE_ID, repoDigests: [PINNED], labels: ALLOCO_LABELS });
  control.addRemote(GATEWAY, {
    id: ImageId.make(`sha256:${"b".repeat(64)}`),
    repoDigests: [GATEWAY_PINNED],
  });
  const operations: Array<string> = [];
  control.onCall((operation) => Effect.sync(() => operations.push(operation)));
  /** `engine`: the node reaches the engine, so it is ready. */
  const health = { engine: true };
  const probed = yield* Queue.unbounded<void>();
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      Queue.offerUnsafe(probed, undefined);
      const node = control.all().find((container) => container.running);
      if (node === undefined) {
        return HttpClientResponse.fromWeb(request, new Response("", { status: 503 }));
      }
      const checks = [
        { name: "store", ready: true, detail: "Database readable" },
        health.engine
          ? { name: "engine", ready: true, detail: "Docker 29.1.0" }
          : { name: "engine", ready: false, detail: "The container engine is not answering." },
        { name: "gateway", ready: true, detail: "No managed gateway" },
      ];
      const body = {
        version: "0.1.0",
        buildId: DIGEST,
        checks,
        observedAt: "2026-12-03T00:00:00.000Z",
      };
      return HttpClientResponse.fromWeb(
        request,
        health.engine
          ? Response.json({ status: "ready", ...body })
          : Response.json(
              { type: "https://alloco.dev/problems/not-ready", ...body },
              { status: 503 },
            ),
      );
    }),
  );
  const host = yield* Host;
  const engine = yield* SelfContainers;
  const platform = Context.make(Host, host).pipe(Context.add(SelfContainers, engine));
  const port = yield* freePort;
  const base = ["install", "--host-prefix", prefix, "--docker-socket", "/run/docker.sock"];
  const alloco = (
    argv: ReadonlyArray<string>,
    init: ReadonlyArray<string> = ["node", "/app/packages/server/dist/app/Cli.mjs", "install"],
  ) => {
    const root = Commands.root([
      installCommand(() => Layer.succeedContext(platform), Effect.succeed(init)),
    ]);
    return ran(
      CliExit.run(root, [
        ...base,
        ...(argv.includes("--port") ? [] : ["--port", String(port)]),
        ...argv,
      ]).pipe(Effect.provideService(HttpClient.HttpClient, http)),
      undefined,
    );
  };
  const at = (path: string) => `${prefix}${path}`;
  const hasMode = (path: string, mode: number) =>
    Effect.map(fs.stat(at(path)), (info) => assert.strictEqual(info.mode & 0o777, mode, path));
  const text = (path: string) => fs.readFileString(at(path));
  const launch = Effect.flatMap(text(`${ROOT}/data/launch.json`), decodeLaunch);
  const exists = (path: string) => fs.exists(at(path));
  return {
    prefix,
    control,
    operations,
    health,
    probed,
    port,
    alloco,
    at,
    hasMode,
    text,
    launch,
    exists,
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
  const rooted = yield* fs.readDirectory(w.at(ROOT));
  assert.deepStrictEqual(rooted, locked === undefined ? [] : ["data"]);
  if (locked !== undefined) {
    const data = yield* fs.readDirectory(w.at(`${ROOT}/data`));
    assert.deepStrictEqual(data, ["updater.lock"]);
  }
  const run = yield* fs.readDirectory(w.at("/run"));
  assert.deepStrictEqual(run, []);
  assert.deepStrictEqual(w.control.calls(), []);
});

const run = <A, E>(
  test: (w: World) => Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope | Host>,
) =>
  Effect.flatMap(world, test).pipe(
    Effect.scoped,
    Effect.provide(FakeSelfContainers.layer),
    Effect.provide([HostLayer.layer(), NodeServices.layer]),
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
        yield* w.hasMode(ROOT, 0o755);
        for (const dir of ["data", "volumes", "managed", "backups", "run", "run/gateway"]) {
          yield* w.hasMode(`${ROOT}/${dir}`, 0o700);
        }
        yield* w.hasMode(`${ROOT}/logs`, 0o755);
        yield* w.hasMode(`${ROOT}/logs/gateway`, 0o755);
        // Nothing outside the root.
        const fs = yield* FileSystem.FileSystem;
        const top = yield* fs.readDirectory(w.prefix);
        assert.deepStrictEqual(top.toSorted(), ["etc", "run", "srv", "sys"]);
        const beside = yield* Effect.forEach(
          ["/etc", "/run"],
          (dir) => fs.readDirectory(w.at(dir)),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(beside, [[], []]);
        yield* w.hasMode(`${ROOT}/data/launch.json`, 0o600);

        const launch = yield* w.launch;
        assert.deepStrictEqual(launch.env, {
          ALLOCO_DATA_DIR: "/data",
          ALLOCO_PORT: String(w.port),
          ALLOCO_VOLUMES_DIR: `${ROOT}/volumes`,
          ALLOCO_MANAGED_DIR: `${ROOT}/managed`,
          ALLOCO_BACKUPS_DIR: `${ROOT}/backups`,
          ALLOCO_CGROUP_ROOT: "/host/sys/fs/cgroup",
          ALLOCO_DOCKER_SOCKET: "/host/docker-sock/docker.sock",
          ALLOCO_GATEWAY_IMAGE: GATEWAY_PINNED,
          ALLOCO_GATEWAY_SOCKET_DIR: `${ROOT}/run/gateway`,
          ALLOCO_GATEWAY_LOG_DIR: `${ROOT}/logs/gateway`,
          ALLOCO_NODE_ADDRESSES: "203.0.113.7",
        });
        assert.deepStrictEqual(launch.binds, [
          `${ROOT}/data:/data`,
          `${ROOT}/volumes:${ROOT}/volumes`,
          `${ROOT}/managed:${ROOT}/managed`,
          `${ROOT}/backups:${ROOT}/backups`,
          `${ROOT}/run:/run/alloco`,
          `${ROOT}/logs:/var/log/alloco`,
          "/sys/fs/cgroup:/host/sys/fs/cgroup:ro",
          "/run:/host/docker-sock:ro",
        ]);

        const node = w.control.byName("alloco");
        assert.isDefined(node);
        assert.deepInclude(node, {
          imageId: IMAGE_ID,
          running: true,
          restartPolicy: "always",
          usernsMode: "host",
          networkMode: "host",
          capAdd: ["SYS_ADMIN"],
          // The durable directories fail closed: an unmounted disk stops the node, never empties it.
          mounts: [
            { source: `${ROOT}/data`, target: "/data", readOnly: false },
            { source: `${ROOT}/volumes`, target: `${ROOT}/volumes`, readOnly: false },
            { source: `${ROOT}/managed`, target: `${ROOT}/managed`, readOnly: false },
            { source: `${ROOT}/backups`, target: `${ROOT}/backups`, readOnly: false },
          ],
          binds: launch.binds.slice(4),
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
        assert.include(done.err, "alloco update run --container alloco --manifest /manifest.json");
        assert.include(done.err, `${PINNED} alloco recover doctor`);
        assert.notInclude(done.err, "a gateway image without --node-addresses");

        // Again, as it was: nothing to do but say so, and the log directory readable again.
        yield* fs.chmod(w.at(`${ROOT}/logs/gateway`), 0o700);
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
        yield* w.hasMode(`${ROOT}/logs/gateway`, 0o755);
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
          "/srv/alloco node",
          "--name",
          "edge",
          "--dry-run",
        ]);
        expect(dry, 0);
        const launch = yield* decodeLaunch(dry.out);
        assert.strictEqual(launch.name, "edge");
        assert.strictEqual(launch.env["ALLOCO_VOLUMES_DIR"], "/srv/alloco node/volumes");
        assert.include(launch.binds, "/srv/alloco node/data:/data");
        assert.include(dry.err, "dry run: every step is only shown");
        const made = yield* w.exists("/srv/alloco node");
        assert.isFalse(made);
        const locked = yield* w.exists(`${ROOT}/data/updater.lock`);
        assert.isFalse(locked);
        yield* untouched(w);
        assert.deepStrictEqual(Arr.dedupe(w.operations), ["version", "info"]);
      }),
    ),
  );

  it.effect("refuses values it cannot use before touching anything", () =>
    run(
      Effect.fn(function* (w) {
        const cases = [
          [["--root", "/srv/x/../../etc"], "must not hold ., .. or empty segments"],
          [["--root", "/srv/a:b"], "must not hold a colon"],
          [["--root", "srv/alloco"], "must be an absolute path"],
          [["--root", "/srv/alloco/"], "without a trailing slash"],
          [["--name", "a/b"], "--name is not a container name"],
          [["--port", "65536"], "--port is not a port: 65536"],
          [["--origins", "https://panel.example,ftp://x"], "'ftp://x' is not an http"],
          [["--s3-loopback-origins", "127.0.0.1:9000"], "--s3-loopback-origins"],
          [["--node-addresses", "203.0.113.7,example.com"], "'example.com' is not an IPv4"],
          [["--address-pool", "10.42.0.0/24"], "--address-pool: '10.42.0.0/24' is not an IPv4 /16"],
          [["--address-pool", "100.64.0.0/16"], "is not private"],
          [["--userns-offset", "-1"], "--userns-offset is not a subordinate id"],
          [["--userns-offset", "4294901760"], "whose range fits 32 bits"],
          [["--log-dir", "var/log"], "--log-dir must be an absolute path"],
          [["--log-dir", `${ROOT}/data/logs`], "--log-dir must be outside --root"],
          [["--log-dir", `${ROOT}/logs`], "--log-dir must be outside --root"],
          [["--log-dir", "/srv"], "--log-dir must be outside"],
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
        assert.deepStrictEqual(w.operations, []);
      }),
    ),
  );

  it.effect("refuses to run inside the running node's container", () =>
    run(
      Effect.fn(function* (w) {
        const refused = yield* w.alloco(
          ["--image", IMAGE],
          ["node", "--max-semi-space-size=8", "packages/server/dist/app/Boot.mjs"],
        );
        expect(refused, 1);
        assert.include(refused.err, "Replacing the node would stop this command");
        assert.include(refused.err, "docker run --rm");
        yield* untouched(w);
      }),
    ),
  );

  it.effect(
    "names a Docker too old for the engine API it needs, never calling it unreachable",
    () =>
      run(
        Effect.fn(function* (w) {
          w.control.setVersion({ version: "27.5.1", apiVersion: "1.47" });
          const old = yield* w.alloco(["--image", IMAGE]);
          expect(old, 1);
          assert.include(
            old.err,
            "Docker 27.5.1 speaks engine API 1.47; alloco needs API 1.54 or newer: upgrade Docker Engine",
          );
          assert.notInclude(old.err, "not reachable");
          yield* untouched(w);
          const dry = yield* w.alloco(["--image", IMAGE, "--dry-run"]);
          expect(dry, 0);
          assert.include(dry.err, "warning: Docker 27.5.1 speaks engine API 1.47");
        }),
      ),
  );

  it.effect("refuses a host or an engine off cgroup v2, and finds userns-remap's offset", () =>
    run(
      Effect.fn(function* (w) {
        const fs = yield* FileSystem.FileSystem;
        w.control.setInfo({ cgroupVersion: "1", securityOptions: [], rootDir: "/var/lib/docker" });
        const engineV1 = yield* w.alloco(["--image", IMAGE]);
        expect(engineV1, 1);
        assert.include(engineV1.err, "Docker does not run on cgroup v2 (CgroupVersion 1)");
        const dryV1 = yield* w.alloco(["--image", IMAGE, "--dry-run"]);
        expect(dryV1, 0);
        assert.include(dryV1.err, "warning: Docker does not run on cgroup v2");

        w.control.setInfo({
          cgroupVersion: "2",
          securityOptions: ["name=seccomp,profile=builtin", "name=userns"],
          rootDir: "/var/lib/docker/100000.100000",
        });
        const unmapped = yield* w.alloco(["--image", IMAGE, "--dry-run"]);
        assert.include(unmapped.err, "Docker runs with userns-remap: set ALLOCO_USERNS_OFFSET");
        // No host file to bind: Docker would make the missing source a directory.
        assert.notInclude((yield* decodeLaunch(unmapped.out)).binds.join(" "), "/etc/subuid");
        yield* fs.writeFileString(
          w.at("/etc/subuid"),
          "ada:100000:65536\ndockremap:231072:65536\n",
        );
        const mapped = yield* w.alloco(["--image", IMAGE, "--dry-run"]);
        const launch = yield* decodeLaunch(mapped.out);
        assert.strictEqual(launch.env["ALLOCO_USERNS_OFFSET"], "231072");
        // Node › Health reads the host's ranges, not the node image's own /etc/subuid.
        assert.include(launch.binds, "/etc/subuid:/host/etc/subuid:ro");
        const given = yield* w.alloco(["--image", IMAGE, "--dry-run", "--userns-offset", "5"]);
        assert.strictEqual((yield* decodeLaunch(given.out)).env["ALLOCO_USERNS_OFFSET"], "5");
        const sized = yield* w.alloco([
          "--image",
          IMAGE,
          "--dry-run",
          "--gateway-cpu-millis",
          "4000",
          "--gateway-memory-mib",
          "3072",
        ]);
        assert.deepInclude((yield* decodeLaunch(sized.out)).env, {
          ALLOCO_GATEWAY_CPU_MILLIS: "4000",
          ALLOCO_GATEWAY_MEMORY_MIB: "3072",
        });
        const starved = yield* w.alloco(["--image", IMAGE, "--gateway-memory-mib", "64"]);
        expect(starved, 2);
        assert.include(
          starved.err,
          "--gateway-memory-mib is not a whole number from 128 to 65536: 64",
        );

        // Past the 32-bit id space, Storage would refuse it at boot: never written down.
        yield* fs.writeFileString(w.at("/etc/subuid"), "dockremap:4294901760:65536\n");
        const unusable = yield* w.alloco(["--image", IMAGE]);
        expect(unusable, 1);
        assert.include(
          unusable.err,
          "/etc/subuid starts dockremap at 4294901760, not a subordinate",
        );
        const unusableDry = yield* w.alloco(["--image", IMAGE, "--dry-run"]);
        expect(unusableDry, 0);
        assert.isUndefined((yield* decodeLaunch(unusableDry.out)).env["ALLOCO_USERNS_OFFSET"]);
        yield* fs.writeFileString(w.at("/etc/subuid"), "dockremap:231072:65536\n");

        yield* fs.remove(w.at("/sys/fs/cgroup/cgroup.controllers"));
        const hostV1 = yield* w.alloco(["--image", IMAGE]);
        expect(hostV1, 1);
        assert.include(hostV1.err, "cgroup v2 is not mounted at /sys/fs/cgroup");
        yield* untouched(w);
        assert.deepStrictEqual(w.control.calls(), []);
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

  it.effect("fails on its own container stopping or restarting, whatever else answers", () =>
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
        assert.include(exited.err, "container alloco exited: see `docker logs alloco`");
        assert.notInclude(exited.err, "alloco runs as container");

        w.control.onStart((started) =>
          Effect.sync(() => w.control.seed({ ...started, restartCount: 1 })),
        );
        const restarted = yield* w.alloco(["--image", IMAGE]);
        expect(restarted, 1);
        assert.include(restarted.err, "container alloco restarted: see `docker logs alloco`");

        // A start by hand counts restarts afresh: a crash after it reads below the count before.
        const node = w.control.byName("alloco");
        if (node === undefined) return assert.fail("the node was made");
        w.control.seed({ ...node, running: false, restartCount: 3 });
        w.control.onStart((started) =>
          Effect.sync(() => w.control.seed({ ...started, restartCount: 1 })),
        );
        const crashed = yield* w.alloco(["--image", IMAGE]);
        expect(crashed, 1);
        assert.include(crashed.err, "container alloco restarted");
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
          const data = w.at(`${ROOT}/data`);
          yield* fs.makeDirectory(data);
          const held = yield* holdUpdaterLock(data).pipe(
            Effect.andThen(w.alloco(["--image", IMAGE, "--reconfigure"])),
            Effect.scoped,
          );
          expect(held, 1);
          assert.include(held.err, `using ${ROOT}/data/updater.lock. Wait for it to finish.`);
          assert.deepStrictEqual(w.control.calls(), []);
          const written = yield* w.exists(`${ROOT}/data/launch.json`);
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
          const old = "/srv/old/data";
          yield* fs.makeDirectory(w.at(old), { recursive: true });
          const seed = (dataDir: string) =>
            w.control.seed({
              id: w.control.byName("alloco")?.id ?? "moving",
              name: "alloco",
              image: PINNED,
              imageId: IMAGE_ID,
              running: true,
              restartPolicy: "always",
              labels: ALLOCO_LABELS,
              env: { ALLOCO_IMAGE: PINNED, ALLOCO_PORT: String(w.port) },
              binds: [`${dataDir}:/data`, "/run/alloco:/run/alloco"],
            });
          seed(old);

          const held = yield* holdUpdaterLock(w.at(old)).pipe(
            Effect.andThen(w.alloco(["--image", IMAGE, "--reconfigure"])),
            Effect.scoped,
          );
          expect(held, 1);
          assert.include(held.err, `using ${old}/updater.lock. Wait for it to finish.`);

          const updateFile = w.at(`${old}/update.json`);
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
                  [old, `${ROOT}/data`],
                  (dir) =>
                    holdUpdaterLock(w.at(dir)).pipe(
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
          assert.deepStrictEqual(tried, [`${old}:LockHeld`, `${ROOT}/data:LockHeld`]);
          assert.deepInclude(w.control.byName("alloco")?.mounts ?? [], {
            source: `${ROOT}/data`,
            target: "/data",
            readOnly: false,
          });

          // install.sh binds only the new root: the old one's lock and record are out of reach.
          seed("/srv/elsewhere/data");
          const calls = w.control.calls().length;
          const unbound = yield* w.alloco(["--image", IMAGE, "--reconfigure"]);
          expect(unbound, 1);
          assert.include(
            unbound.err,
            "Cannot lock updates for alloco. Its data directory /srv/elsewhere/data is not mounted.",
          );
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
        const launchFile = w.at(`${ROOT}/data/launch.json`);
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
        // The commands it closes on run from the image the node runs, not the one --image names.
        assert.include(reconfigured.out + reconfigured.err, `${newer} alloco recover logs`);
        const previous = yield* fs.readFileString(`${launchFile}.previous`);
        assert.strictEqual(previous, first);
        yield* w.hasMode(`${ROOT}/data/launch.json.previous`, 0o600);
        const launch = yield* w.launch;
        assert.strictEqual(launch.env["ALLOCO_ORIGINS"], "https://panel.example");
        assert.strictEqual(launch.env["ALLOCO_ADDRESS_POOL"], "172.20.0.0/16");
        const remade = w.control.byName("alloco");
        assert.deepInclude(remade, { imageId: newer, running: true });
        assert.strictEqual(remade?.env["ALLOCO_ORIGINS"], "https://panel.example");
        assert.strictEqual(remade?.env["ALLOCO_IMAGE_DIGEST"], "sha256:newer");
        assert.deepStrictEqual(w.control.calls().slice(-3), [
          "remove:alloco",
          "create:alloco",
          "start:alloco",
        ]);
        assert.deepStrictEqual((yield* fs.readDirectory(w.at(`${ROOT}/data`))).toSorted(), [
          "launch.json",
          "launch.json.previous",
          "updater.lock",
        ]);
      }),
    ),
  );

  it.effect("keeps the env an operator set in launch.json that no installer flag sets", () =>
    run(
      Effect.fn(function* (w) {
        const fs = yield* FileSystem.FileSystem;
        const first = yield* w.alloco(["--image", IMAGE, "--origins", "https://old.example"]);
        expect(first, 0);
        const launchFile = w.at(`${ROOT}/data/launch.json`);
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
        yield* fs.writeFileString(w.at(`${ROOT}/data/launch.json`), updated);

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
        yield* fs.makeDirectory(w.at(`${ROOT}/data`));
        const updateFile = w.at(`${ROOT}/data/update.json`);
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
          assert.include(missing.err, "cannot pull registry.example/private:1");
          assert.include(
            missing.err,
            "a private image must be pulled on the host first (docker pull registry.example/private:1)",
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
          assert.notInclude(done.err, "docker pull");
          assert.deepStrictEqual(w.control.calls().slice(pulls), ["create:alloco", "start:alloco"]);
          assert.strictEqual(w.control.byName("alloco")?.env["ALLOCO_IMAGE"], IMAGE_ID);
          assert.isUndefined(w.control.byName("alloco")?.env["ALLOCO_IMAGE_DIGEST"]);
          assert.strictEqual((yield* w.launch).env["ALLOCO_GATEWAY_IMAGE"], privateDigest);
        }),
      ),
  );

  it.effect("refuses a root install.sh did not bind", () =>
    run(
      Effect.fn(function* (w) {
        const refused = yield* w.alloco(["--image", IMAGE, "--root", "/opt/alloco"]);
        expect(refused, 1);
        assert.include(refused.err, "/opt/alloco is not mounted at");
        assert.isUndefined(w.control.byName("alloco"));
      }),
    ),
  );

  /** Installs while the node answers as `health` says, the test clock moved a poll per probe. */
  const waitsOut = Effect.fn("waitsOut")(function* (w: World) {
    const fiber = yield* Effect.forkChild(w.alloco(["--image", IMAGE]));
    // A poll's worth of test time after each probe: the installer asked, and now waits.
    for (;;) {
      const done = yield* Effect.raceFirst(
        Fiber.join(fiber).pipe(Effect.asSome),
        Effect.as(Queue.take(w.probed), Option.none()),
      );
      if (Option.isSome(done)) break;
      yield* TestClock.adjust("2 seconds");
    }
    return yield* Fiber.join(fiber);
  });

  it.effect("gives up on a node that serves but cannot reach the engine, saying so", () =>
    run(
      Effect.fn(function* (w) {
        w.health.engine = false;
        const result = yield* waitsOut(w);
        expect(result, 1);
        assert.include(
          result.err,
          "The node is not ready after 1m 30s (engine: The container engine is not answering.)",
        );
      }),
    ),
  );

  it.effect("puts the gateway's logs in a --log-dir install.sh bound, keeping its mode", () =>
    run(
      Effect.fn(function* (w) {
        const fs = yield* FileSystem.FileSystem;
        const unbound = yield* w.alloco(["--image", IMAGE, "--log-dir", "/var/log/alloco"]);
        expect(unbound, 1);
        assert.include(unbound.err, "/var/log/alloco is not mounted at");
        assert.isUndefined(w.control.byName("alloco"));

        yield* fs.makeDirectory(w.at("/var/log/alloco"), { recursive: true });
        yield* fs.chmod(w.at("/var/log/alloco"), 0o775);
        const done = yield* w.alloco(["--image", IMAGE, "--log-dir", "/var/log/alloco"]);
        expect(done, 0);
        yield* w.hasMode("/var/log/alloco", 0o775);
        yield* w.hasMode("/var/log/alloco/gateway", 0o755);
        const defaultLogs = yield* w.exists(`${ROOT}/logs`);
        assert.isFalse(defaultLogs);
        const launch = yield* w.launch;
        assert.strictEqual(launch.env["ALLOCO_GATEWAY_LOG_DIR"], "/var/log/alloco/gateway");
        assert.include(launch.binds, "/var/log/alloco:/var/log/alloco");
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
              .writeFileString(w.at(`${ROOT}/data/bootstrap.code`), "boot.fresh-code-123\n")
              .pipe(Effect.orDie),
          );
          const done = yield* w.alloco(["--image", IMAGE]);
          expect(done, 0);
          assert.include(done.err, `http://127.0.0.1:${w.port}/bootstrap#code=boot.fresh-code-123`);
        }),
      ),
  );

  it.effect("runs from the standalone offline runner too", () =>
    Effect.gen(function* () {
      const missing = yield* ran(
        Effect.flatMap(Standalone.run(["install", "--dry-run"]), (code) =>
          code === 0 ? Effect.void : CliExit.CliExit.make({ code }),
        ),
        undefined,
      );
      assert.strictEqual(missing.code, 2);
      assert.include(missing.err, "--image or --manifest");
    }),
  );
});
