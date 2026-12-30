/**
 * `alloco install` end to end: the real command and host calls with a root in a temporary
 * directory, alloco's containers in memory, and a node answering `/api/ready` on loopback once its
 * container runs.
 */

import * as NodeNet from "node:net";

import * as CliExit from "@alloco/cli/CliErrors.ts";
import * as Commands from "@alloco/cli/Commands.ts";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { freePort } from "@alloco/core/http/TestPorts.ts";
import * as FakeSelfContainers from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as HostLayer from "@alloco/runtime/host/Host.ts";
import * as OfflineStore from "@alloco/server/store/OfflineStore.ts";
import { LATEST_MIGRATION } from "@alloco/server/store/Schema.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { WriteSql } from "@alloco/server/store/WriteSql.ts";
import { installCommand } from "@alloco/server/system/cli/InstallCommand.ts";
import { layoutOf } from "@alloco/server/system/InstallSettings.ts";
import * as Launch from "@alloco/server/system/Launch.ts";
import * as TestUpdateRecord from "@alloco/server/system/TestUpdateRecord.ts";
import { holdUpdaterLock } from "@alloco/server/system/UpdateParts.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { ran } from "#TestOffline.ts";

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
  const health: {
    engine: boolean;
    identity?: "other" | "missing";
    crashes?: boolean;
    /** Not ready for this many probes. */
    readyAfter?: number;
  } = { engine: true };
  let probes = 0;
  const probed = yield* Queue.unbounded<void>();
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      Queue.offerUnsafe(probed, undefined);
      probes += 1;
      if (health.readyAfter !== undefined) health.engine = probes > health.readyAfter;
      const node = control.all().find((container) => container.running);
      if (node === undefined) {
        return HttpClientResponse.fromWeb(request, new Response("", { status: 503 }));
      }
      if (health.crashes === true) {
        control.seed({ ...node, restartCount: node.restartCount + 1 });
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
  const launch = Effect.flatMap(fs.readFileString(`${nodeRoot}/data/launch.json`), Launch.decode);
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
        const fs = yield* FileSystem.FileSystem;
        w.control.onStart(() =>
          fs
            .writeFileString(`${w.root}/data/bootstrap.code`, "boot.fresh-code-123\n")
            .pipe(Effect.orDie),
        );
        const done = yield* w.alloco([
          "--image",
          IMAGE,
          "--gateway-image",
          GATEWAY,
          "--node-addresses",
          "203.0.113.7",
        ]);
        expect(done, 0);
        assert.include(done.err, `http://127.0.0.1:${w.port}/bootstrap#code=boot.fresh-code-123`);
        // The root is the host's; what alloco owns under it is private but for the gateway's logs.
        yield* w.hasMode(w.root, 0o755);
        for (const dir of ["data", "volumes", "backups", "engine", "logs/node"]) {
          yield* w.hasMode(`${w.root}/${dir}`, 0o700);
        }
        yield* w.hasMode(`${w.root}/logs`, 0o755);
        yield* w.hasMode(`${w.root}/logs/gateway`, 0o755);
        const top = yield* fs.readDirectory(w.prefix);
        assert.sameMembers(top, ["alloco", "shipped"], "nothing outside the root");
        yield* w.hasMode(`${w.root}/data/launch.json`, 0o600);
        // Anyone on the host may run the command.
        yield* w.hasMode(`${w.root}/bin`, 0o755);
        yield* w.hasMode(`${w.root}/bin/alloco`, 0o755);
        const binary = yield* fs.readFileString(`${w.root}/bin/alloco`);
        assert.strictEqual(binary, "alloco 0.1.0");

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
          `pull:${GATEWAY}`,
          `pull:${IMAGE}`,
          "create:alloco",
          "start:alloco",
        ]);
        assert.include(done.err, "alloco runs as container alloco");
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
        assert.include(again.err, "container alloco: already running");
        yield* w.hasMode(`${w.root}/logs/gateway`, 0o755);
        assert.lengthOf(
          w.control.calls().filter((call) => call.startsWith("create")),
          1,
        );
      }),
    ),
  );

  it.effect("refuses values it cannot use before touching anything", () =>
    run(
      Effect.fn(function* (w) {
        const cases = [
          [["--root", "/srv/x/../../etc"], "must not hold ., .. or empty segments"],
          [["--name", "a/b"], "--name is not a container name"],
          [["--port", "65536"], "--port is not a port: 65536"],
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
        assert.deepStrictEqual(w.operations, ["inspect"], "looked for a node to take its image");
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

  it.effect("refuses a container of the node's name that is not a node of this root", () =>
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
        const other = { labels: ALLOCO_LABELS, env: { ALLOCO_DATA_DIR: "/srv/other/data" } };
        const node = w.control.byName("alloco");
        if (node === undefined) return assert.fail("the container is there");
        w.control.seed({ ...node, ...other });
        const elsewhere = yield* w.alloco(["--image", IMAGE, "--reconfigure"]);
        expect(elsewhere, 1);
        assert.include(elsewhere.err, "is the node of /srv/other/data");
        assert.deepStrictEqual(
          w.control.calls().filter((call) => !call.startsWith("pull")),
          [],
        );
      }),
    ),
  );

  it.effect(
    "shares updater.lock with `alloco update node`: neither starts while the other runs",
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
          assert.deepStrictEqual(tried, ["create:OfflineFailed", "start:OfflineFailed"]);
          // And it is free again once the install is done.
          yield* holdUpdaterLock(data).pipe(Effect.scoped);
        }),
      ),
  );

  it.effect("keeps launch.json unless reconfiguring, then remakes the node", () =>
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
        assert.include(reconfigured.err, "container alloco keeps its release");
        const launch = yield* w.launch;
        assert.strictEqual(launch.env["ALLOCO_ORIGINS"], "https://panel.example");
        assert.strictEqual(launch.env["ALLOCO_ADDRESS_POOL"], "172.20.0.0/16");
        const remade = w.control.byName("alloco");
        assert.deepInclude(remade, { imageId: newer, running: true, labels: ALLOCO_LABELS });
        assert.strictEqual(remade?.env["ALLOCO_ORIGINS"], "https://panel.example");
        assert.strictEqual(remade?.env["ALLOCO_IMAGE_DIGEST"], "sha256:newer");
        assert.lengthOf(w.control.all(), 1);
        assert.deepStrictEqual((yield* fs.readDirectory(`${w.root}/data`)).toSorted(), [
          "launch.json",
          "updater.lock",
        ]);
      }),
    ),
  );

  it.effect.each([
    { dies: "create", given: ["--image", IMAGE] },
    { dies: "remove", given: ["--image", IMAGE] },
    { dies: "rename", given: ["--image", IMAGE] },
    { dies: "start", given: ["--image", IMAGE] },
    { dies: "rename", given: ["--image", IMAGE], reconfigures: false },
  ] as const)(
    "keeps an updated node's release when a reconfiguration dies at its $dies, then gets $given",
    ({ dies, given, ...rest }) =>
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

          const again = yield* w.alloco(
            "reconfigures" in rest ? given : [...given, "--reconfigure"],
          );
          expect(again, 0);
          const [only, ...others] = w.control.all();
          assert.deepStrictEqual(others, []);
          assert.deepInclude(only, { name: "alloco", imageId: newer, running: true });
          assert.strictEqual(only?.env["ALLOCO_IMAGE_DIGEST"], "sha256:newer");
        }),
      ),
  );

  it.effect("does not call a node ready that answers between its crashes", () =>
    run(
      Effect.fn(function* (w) {
        w.health.crashes = true;
        const installed = yield* w.alloco(["--image", IMAGE]);
        expect(installed, 1);
        assert.include(installed.err, "the container restarted 1 time(s)");
      }),
    ),
  );

  it.effect("refuses a gateway port that a server publishes, before it changes anything", () =>
    run(
      Effect.fn(function* (w) {
        const fs = yield* FileSystem.FileSystem;
        const installed = yield* w.alloco(["--image", IMAGE]);
        expect(installed, 0);
        const before = yield* w.launch;
        const node = w.control.byName("alloco")?.id;
        const file = TestStore.databaseFile(`${w.root}/data`);
        yield* TestStore.builtThrough(`${w.root}/data`, LATEST_MIGRATION);
        yield* OfflineStore.transact(
          file,
          WriteSql.use((sql) =>
            Effect.gen(function* () {
              yield* sql`INSERT INTO organisation (id, name, created_at, updated_at) VALUES ('org_1', 'org', 0, 0)`;
              yield* sql`INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at) VALUES ('prj_1', 'org_1', 'project', '10.42.1.0/24', 0, 0)`;
              yield* sql`INSERT INTO unit (id, project_id, name, kind, bridge_ip, limits_json, wanted_state, created_at, updated_at) VALUES ('unt_1', 'prj_1', 'web', 'app', '10.42.1.2', '{}', 'stopped', 0, 0)`;
              yield* sql`INSERT INTO unit_port (id, unit_id, container_port, protocol, created_at) VALUES ('prt_1', 'unt_1', 80, 'udp', 0)`;
              yield* sql`INSERT INTO port_claim (host_port, protocol, port_id, created_at) VALUES (9443, 'udp', 'prt_1', 0)`;
            }),
          ),
        );
        const reconfigure = (...ports: ReadonlyArray<string>) =>
          w.alloco(["--image", IMAGE, "--reconfigure", ...ports]);
        const claimed = yield* reconfigure("--https-port", "9443");
        expect(claimed, 1);
        assert.include(claimed.err, "port 9443/udp. Server web publishes it.");
        const launch = yield* w.launch;
        assert.deepStrictEqual(launch, before);
        assert.strictEqual(w.control.byName("alloco")?.id, node, "the node was not replaced");
        // HTTP has no UDP listener.
        const free = yield* reconfigure("--http-port", "9443");
        expect(free, 0);

        yield* fs.writeFileString(file, "not a database");
        const unread = yield* reconfigure("--http-port", "9080");
        expect(unread, 0);
        assert.include(unread.err, "warning: cannot read which ports the servers publish");
      }),
    ),
  );

  it.effect.each([
    ["runs unwatched after a few crashes", { running: true, watched: false, restartCount: 2 }, []],
    ["runs under another policy", { running: true, watched: true, restartPolicy: "no" }, []],
    ["is stopped", { running: false, watched: false, restartPolicy: "no" }, ["start:alloco"]],
  ] as const)("has containerd restart a node again that %s", ([, state, started]) =>
    run(
      Effect.fn(function* (w) {
        const installed = yield* w.alloco(["--image", IMAGE]);
        expect(installed, 0);
        const node = w.control.byName("alloco");
        if (node === undefined) return assert.fail("the node was made");
        w.control.seed({ ...node, ...state });
        const before = w.control.calls().length;
        const again = yield* w.alloco(["--image", IMAGE]);
        expect(again, 0);
        assert.deepInclude(w.control.byName("alloco"), {
          running: true,
          watched: true,
          restartPolicy: "always",
        });
        assert.deepStrictEqual(w.control.calls().slice(before), [
          "policy:alloco=always",
          ...started,
        ]);
      }),
    ),
  );

  it.effect("refuses a port that something else listens on, not the node's own", () =>
    run(
      Effect.fn(function* (w) {
        const listening = Effect.acquireRelease(
          Effect.callback<NodeNet.Server>((resume) => {
            const server = NodeNet.createServer();
            server.listen(w.port, "127.0.0.1", () => resume(Effect.succeed(server)));
          }),
          (server) =>
            Effect.callback<void>((resume) => void server.close(() => resume(Effect.void))),
        );
        const refused = yield* Effect.scoped(
          Effect.andThen(listening, w.alloco(["--image", IMAGE])),
        );
        expect(refused, 1);
        assert.include(refused.err, `127.0.0.1:${w.port} is already in use`);
        yield* untouched(w, "locked");
        const installed = yield* w.alloco(["--image", IMAGE]);
        expect(installed, 0);
        yield* listening;
        const again = yield* w.alloco(["--image", IMAGE]);
        expect(again, 0);
      }),
    ),
  );

  it.effect("refuses another node that answers on the port", () =>
    run(
      Effect.fn(function* (w) {
        w.health.identity = "other";
        const refused = yield* w.alloco(["--image", IMAGE]);
        expect(refused, 1);
        assert.include(refused.err, `another node answered on port ${w.port}`);
        // A release from before the node said who it is.
        w.health.identity = "missing";
        const again = yield* w.alloco(["--image", IMAGE]);
        expect(again, 0);
      }),
    ),
  );

  it.effect("lets a node that is ready at the last moment stay ready past the deadline", () =>
    run(
      Effect.fn(function* (w) {
        w.health.readyAfter = 42;
        const start = yield* Clock.currentTimeMillis;
        const installed = yield* w.alloco(["--image", IMAGE]);
        expect(installed, 0);
        const took = (yield* Clock.currentTimeMillis) - start;
        assert.isAtLeast(took, 99_000);
      }),
    ),
  );

  it.effect("reconfigures after a finished update, never during one or past a broken record", () =>
    run(
      Effect.fn(function* (w) {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${w.root}/data`);
        const dataDir = `${w.root}/data`;
        yield* TestUpdateRecord.put(dataDir, "rolling_back");
        const underWay = yield* w.alloco(["--image", IMAGE, "--reconfigure"]);
        expect(underWay, 1);
        assert.include(underWay.err, "is not finished");
        const dry = yield* w.alloco(["--image", IMAGE, "--reconfigure", "--dry-run"]);
        expect(dry, 1);
        assert.include(dry.err, "is not finished");
        yield* fs.writeFileString(`${dataDir}/update.running.json`, "{}");
        const unreadable = yield* w.alloco(["--image", IMAGE]);
        expect(unreadable, 1);
        assert.include(unreadable.err, "update.running.json is unreadable");
        assert.deepStrictEqual(w.control.calls(), []);
        yield* TestUpdateRecord.put(dataDir, "rolled_back");
        const finished = yield* w.alloco(["--image", IMAGE, "--reconfigure"]);
        expect(finished, 0);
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
        const launch = yield* Launch.decode(dry.out);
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
        assert.strictEqual(w.control.byName("alloco")?.env["ALLOCO_IMAGE_DIGEST"], DIGEST);
      }),
    ),
  );
});
