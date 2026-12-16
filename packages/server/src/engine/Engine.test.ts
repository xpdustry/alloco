import * as NodeHttp from "node:http";

import { FileMode, Ownership } from "@alloco/contract";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";

import { canonicalJson } from "./CanonicalJson.ts";
import * as Engine from "./Engine.ts";
import * as FakeEngine from "./FakeEngine.ts";
import { Label } from "./Labels.ts";
import { ContainerId, type ContainerCreateSpec } from "./Objects.ts";

const MiB = 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const spec: ContainerCreateSpec = {
  name: "alloco.inst1.unt_1",
  kind: "server",
  labels: { [Label.unit]: "unt_1" },
  image: "nginx:1.27",
  user: { uid: Ownership.containerUid(101), gid: Ownership.containerGid(101) },
  resources: { cpuMillis: 500, memoryBytes: 256 * MiB },
  network: { mode: "none" },
  console: true,
};

const frame = (stream: number, text: string) => {
  const payload = encoder.encode(text);
  const bytes = new Uint8Array(8 + payload.length);
  bytes[0] = stream;
  new DataView(bytes.buffer).setUint32(4, payload.length);
  bytes.set(payload, 8);
  return bytes;
};

const text = (chunks: ReadonlyArray<{ readonly stream: string; readonly chunk: Uint8Array }>) =>
  Arr.map(chunks, (chunk) => `${chunk.stream}:${decoder.decode(chunk.chunk)}`);

/* A scripted dockerd: each test answers the calls it expects and reads back what it was sent. */

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly body: string;
  readonly headers?: NodeHttp.IncomingHttpHeaders;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  /** Written one after another, flushed apart. */
  readonly chunks?: ReadonlyArray<Uint8Array | string>;
  /** Never answered: a daemon that took the request and went quiet. */
  readonly hang?: true;
}

type Route = (seen: Seen) => Reply | undefined;

const ownLabels = { [Label.installation]: "inst1", [Label.kind]: "server" };

const inspectJson = (labels: Readonly<Record<string, string>> = ownLabels) => ({
  Id: "c1",
  Name: "/alloco.inst1.unt_1",
  Image: "sha256:img",
  State: {
    Status: "running",
    Running: true,
    Paused: false,
    OOMKilled: false,
    ExitCode: 0,
    Pid: 4242,
    StartedAt: "2026-11-22T10:00:00.000000000Z",
    FinishedAt: "0001-01-01T00:00:00Z",
  },
  Config: { Labels: labels },
  HostConfig: {
    Memory: 256 * MiB,
    MemorySwap: 256 * MiB,
    CpuPeriod: 100_000,
    CpuQuota: 50_000,
    PidsLimit: 512,
    RestartPolicy: { Name: "no" },
  },
  Mounts: [
    {
      Type: "volume",
      Name: "alloco.inst1.vol_1",
      Source: "/srv/v",
      Destination: "/data",
      RW: true,
    },
  ],
  NetworkSettings: {
    Networks: { "alloco.inst1.prj_1": { IPAddress: "10.88.1.10", Aliases: ["web"] } },
  },
});

const daemon =
  (securityOptions: ReadonlyArray<string>): Route =>
  (seen) => {
    if (seen.path === "/v1.54/_ping") return { chunks: ["OK"] };
    if (seen.path === "/v1.54/version") {
      return { json: { Version: "29.10.0", ApiVersion: "1.52" } };
    }
    if (seen.path === "/v1.54/info") {
      return {
        json: {
          ServerVersion: "29.10.0",
          CgroupDriver: "cgroupfs",
          CgroupVersion: "2",
          SecurityOptions: securityOptions,
          LoggingDriver: "json-file",
          NCPU: 8,
          MemTotal: 16 * 1024 ** 3,
        },
      };
    }
    if (seen.path === "/v1.54/networks/bridge") {
      return {
        json: { Id: "b1", Name: "bridge", Labels: {}, Created: "2026-12-04T01:47:42.604053843Z" },
      };
    }
    return undefined;
  };

const rootful = daemon(["name=apparmor", "name=seccomp,profile=builtin", "name=cgroupns"]);

const either =
  (...routes: ReadonlyArray<Route>): Route =>
  (seen) => {
    for (const route of routes) {
      const reply = route(seen);
      if (reply !== undefined) return reply;
    }
    return undefined;
  };

const respond = (response: NodeHttp.ServerResponse, reply: Reply) => {
  if (reply.hang === true) return;
  response.writeHead(reply.status ?? 200, {
    ...(reply.json === undefined ? {} : { "content-type": "application/json" }),
    ...reply.headers,
  });
  const chunks = reply.json === undefined ? (reply.chunks ?? []) : [canonicalJson(reply.json)];
  const writeFrom = (index: number) => {
    const chunk = chunks[index];
    if (chunk === undefined) {
      response.end();
      return;
    }
    response.write(chunk, () => writeFrom(index + 1));
  };
  writeFrom(0);
};

/** Answers attach by echoing each stdin write back as a stdout frame. */
const hijack = (socket: NodeHttp.IncomingMessage["socket"]) => {
  socket.write(
    "HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n",
  );
  socket.write(frame(1, "> ready\n"));
  socket.on("data", (data: Buffer) => {
    socket.write(frame(1, `echo ${data.toString("utf8")}`));
    socket.end();
  });
};

const mockDocker = Effect.fn("EngineTest.mockDocker")(function* (route: Route) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-engine-" });
  const socketPath = `${directory}/docker.sock`;
  const seen: Array<Seen> = [];
  const server = NodeHttp.createServer((request, response) => {
    const parts: Array<Buffer> = [];
    request.on("data", (part: Buffer) => parts.push(part));
    request.on("end", () => {
      const call = {
        method: request.method ?? "",
        path: request.url ?? "",
        body: Buffer.concat(parts).toString("utf8"),
        headers: request.headers,
      };
      seen.push(call);
      respond(
        response,
        route(call) ?? { status: 404, json: { message: `no route for ${call.path}` } },
      );
    });
  });
  server.on(
    "upgrade",
    (request: NodeHttp.IncomingMessage, socket: NodeHttp.IncomingMessage["socket"]) => {
      seen.push({ method: request.method ?? "", path: request.url ?? "", body: "" });
      hijack(socket);
    },
  );
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(socketPath, () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  );
  return { socketPath, seen };
});

const liveEngine = (socketPath: string) =>
  Effect.map(
    Layer.build(Engine.layer({ installation: "inst1", socketPath })),
    Context.get(Engine.Engine),
  );

const against = Effect.fn("EngineTest.against")(function* (route: Route) {
  const docker = yield* mockDocker(route);
  const engine = yield* liveEngine(docker.socketPath);
  return { engine, seen: docker.seen };
});

const paths = (seen: ReadonlyArray<Seen>) => Arr.map(seen, (call) => `${call.method} ${call.path}`);

layer(FakeEngine.layer({ installation: "inst1" }), { buildPerTest: true })(
  "engine/FakeEngine",
  (it) => {
    it.effect("creates under the baseline, runs, and reports each step as an event", () =>
      Effect.gen(function* () {
        const engine = yield* Engine.Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage("nginx:1.27");
        const events = yield* Stream.unwrap(engine.events({ type: ["container"] })).pipe(
          Stream.take(5),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );

        const id = yield* engine.createContainer(spec);
        const [created] = yield* control.created;
        assert.strictEqual(created?.body.HostConfig.MemorySwap, 256 * MiB);
        assert.strictEqual(created?.body.Labels[Label.installation], "inst1");

        yield* engine.startContainer(id);
        assert.include((yield* engine.inspectContainer(id)).state, {
          status: "running",
          running: true,
        });
        yield* engine.stopContainer(id);
        const stopped = yield* engine.inspectContainer(id);
        assert.include(stopped.state, { status: "exited", exitCode: 143, oomKilled: false });
        const seenEvents = yield* Fiber.join(events);

        assert.deepStrictEqual(
          Arr.map(seenEvents, (event) => event.action),
          ["create", "start", "kill", "die", "stop"],
        );
      }),
    );

    it.effect("fails like Docker: a stop that outlives its grace, a 500 that changes nothing", () =>
      Effect.gen(function* () {
        const engine = yield* Engine.Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage("nginx:1.27");
        const id = yield* engine.createContainer(spec);
        yield* engine.startContainer(id);

        yield* control.ignoreStopSignal(id);
        const stop = yield* engine.stopContainer(id, { timeoutSeconds: 20 }).pipe(Effect.forkChild);
        yield* TestClock.adjust("19 seconds");
        const inside = yield* engine.inspectContainer(id);
        assert.isTrue(inside.state.running, "a TERM it ignores");
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(stop);
        const killed = yield* engine.inspectContainer(id);
        assert.include(killed.state, { running: false, exitCode: 137 });

        yield* control.failNext("start container", 1, "server");
        const refused = yield* Effect.flip(engine.startContainer(id));
        assert.include(refused, { _tag: "EngineError", detail: "HTTP 500" });
        const after = yield* engine.inspectContainer(id);
        assert.isFalse(after.state.running);
        yield* control.failNext("start container");
        const lost = yield* Effect.flip(engine.startContainer(id));
        assert.strictEqual(lost._tag, "EngineOffline");
      }),
    );

    it.effect("waits for a crash and reads the OOM kill", () =>
      Effect.gen(function* () {
        const engine = yield* Engine.Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage("nginx:1.27");
        const id = yield* engine.createContainer(spec);
        yield* engine.startContainer(id);
        const events = yield* Stream.unwrap(engine.events({ event: ["oom", "die"] })).pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );
        const waited = yield* Effect.forkChild(engine.waitContainer(id), {
          startImmediately: true,
        });

        yield* control.exit(id, { exitCode: 137, oomKilled: true });
        const waitedExit = yield* Fiber.join(waited);

        assert.deepStrictEqual(waitedExit, { exitCode: 137 });
        assert.include((yield* engine.inspectContainer(id)).state, {
          oomKilled: true,
          running: false,
        });
        const [oom, die] = yield* Fiber.join(events);
        assert.strictEqual(oom?.action, "oom");
        assert.strictEqual(die?.attributes["exitCode"], "137");
        assert.strictEqual(die?.attributes[Label.unit], "unt_1");
      }),
    );

    it.effect("applies live limits and reads them back", () =>
      Effect.gen(function* () {
        const engine = yield* Engine.Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage("nginx:1.27");
        const id = yield* engine.createContainer(spec);
        yield* engine.updateContainer(id, {
          cpuMillis: 2000,
          memoryBytes: 1024 * MiB,
          pidsLimit: 1024,
        });
        const resources = yield* control.resourcesOf(id);
        assert.deepStrictEqual(resources, {
          CpuPeriod: 100_000,
          CpuQuota: 200_000,
          Memory: 1024 * MiB,
          MemorySwap: 1024 * MiB,
          PidsLimit: 1024,
        });
        assert.include((yield* engine.inspectContainer(id)).hostConfig, {
          memory: 1024 * MiB,
          memorySwap: 1024 * MiB,
          cpuQuota: 200_000,
        });
      }),
    );

    it.effect(
      "reports the tmpfs sizes a container was created with, whatever it is resized to",
      () =>
        Effect.gen(function* () {
          const engine = yield* Engine.Engine;
          const control = yield* FakeEngine.FakeEngineControl;
          yield* control.addImage("nginx:1.27");
          const id = yield* engine.createContainer({
            ...spec,
            resources: { cpuMillis: 1000, memoryBytes: 1500 * MiB },
          });
          yield* engine.updateContainer(id, {
            cpuMillis: 1000,
            memoryBytes: 2048 * MiB,
            pidsLimit: 256,
          });
          const { hostConfig } = yield* engine.inspectContainer(id);
          assert.strictEqual(hostConfig.shmSize, 375 * MiB);
          assert.include(hostConfig.tmpfs["/tmp"], `size=${375 * MiB}`);
        }),
    );

    it.effect("goes offline and comes back, and refuses a rootless daemon", () =>
      Effect.gen(function* () {
        const engine = yield* Engine.Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.disconnect;
        assert.strictEqual((yield* Effect.flip(engine.ping))._tag, "EngineOffline");
        assert.strictEqual((yield* Effect.flip(engine.listContainers()))._tag, "EngineOffline");
        yield* control.reconnect;
        yield* engine.ping;

        yield* control.setRootless(true);
        assert.isTrue((yield* engine.info).rootless);
        assert.strictEqual(
          (yield* Effect.flip(engine.createContainer(spec)))._tag,
          "RootlessEngine",
        );
        const createdBodies = yield* control.created;
        assert.deepStrictEqual(createdBodies, []);
      }),
    );

    it.effect(
      "never sees or touches another installation's, unlabelled-kind, or wrong-kind objects",
      () =>
        Effect.gen(function* () {
          const engine = yield* Engine.Engine;
          const control = yield* FakeEngine.FakeEngineControl;
          const foreign = yield* control.plantForeignContainer("someone-elses", {
            [Label.installation]: "other",
            [Label.kind]: "server",
          });
          const noKind = yield* control.plantForeignContainer("inst-only", {
            [Label.installation]: "inst1",
          });
          const wrongKind = yield* control.plantForeignContainer("wrong-kind", {
            [Label.installation]: "inst1",
            [Label.kind]: "volume",
          });
          const badNet = yield* control.plantForeignNetwork("wrong-net", {
            [Label.installation]: "inst1",
            [Label.kind]: "server",
          });
          yield* control.plantForeignVolume("inst-only-vol", { [Label.installation]: "inst1" });
          yield* control.plantForeignVolume("wrong-kind-vol", {
            [Label.installation]: "inst1",
            [Label.kind]: "project-network",
          });
          for (const id of [foreign, noKind, wrongKind]) {
            assert.strictEqual(
              (yield* Effect.flip(engine.stopContainer(id)))._tag,
              "EngineNotFound",
            );
            assert.strictEqual(
              (yield* Effect.flip(engine.removeContainer(id, { force: true })))._tag,
              "EngineNotFound",
            );
          }
          assert.strictEqual(
            (yield* Effect.flip(engine.inspectNetwork(badNet)))._tag,
            "EngineNotFound",
          );
          assert.strictEqual(
            (yield* Effect.flip(engine.inspectVolume("inst-only-vol")))._tag,
            "EngineNotFound",
          );
          assert.strictEqual(
            (yield* Effect.flip(engine.inspectVolume("wrong-kind-vol")))._tag,
            "EngineNotFound",
          );
          const listed = yield* engine.listContainers();
          const listedNets = yield* engine.listNetworks();
          const listedVols = yield* engine.listVolumes();
          assert.deepStrictEqual(listed, []);
          assert.deepStrictEqual(listedNets, []);
          assert.deepStrictEqual(listedVols, []);
        }),
    );

    it.effect("reads a container's declared volumes, archive and stats", () =>
      Effect.gen(function* () {
        const engine = yield* Engine.Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage("postgres:17", { volumes: ["/var/lib/postgresql/data"] });
        const image = yield* engine.pullImage("postgres:17");
        assert.deepStrictEqual(image.volumes, ["/var/lib/postgresql/data"]);
        yield* control.setArchive("postgres:17", "/var/lib/postgresql/data", {
          stat: {
            name: "data",
            size: 4096,
            kind: "directory",
            mode: FileMode.fromStat(0o700),
            mtime: "",
            linkTarget: "",
          },
          chunks: [encoder.encode("tar-1"), encoder.encode("tar-2")],
        });
        const id = yield* engine.createContainer({
          name: "alloco.inst1.op_1.reader",
          kind: "helper",
          image: "postgres:17",
          user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
          resources: { cpuMillis: 100, memoryBytes: 64 * 1024 * 1024 },
          mounts: [
            { type: "volume", name: "alloco.inst1.data", target: "/var/lib/postgresql/data" },
          ],
          network: { mode: "none" },
        });
        const [created] = yield* control.created;
        assert.strictEqual(created?.body.HostConfig.NetworkMode, "none");

        const archive = yield* engine.readArchive(id, "/var/lib/postgresql/data");
        assert.strictEqual(archive.stat.kind, "directory");
        const tar = yield* Stream.runCollect(archive.tar);
        assert.deepStrictEqual(
          Arr.map(tar, (chunk) => decoder.decode(chunk)),
          ["tar-1", "tar-2"],
        );
        assert.strictEqual(
          (yield* Effect.flip(engine.readArchive(id, "/missing")))._tag,
          "EngineNotFound",
        );

        yield* control.setStats(id, {
          networks: { rxBytes: 10, txBytes: 20 },
          cpuUsageNanos: 5,
          memoryBytes: 7,
          pids: 3,
        });
        assert.deepStrictEqual((yield* engine.stats(id)).networks, { rxBytes: 10, txBytes: 20 });
      }),
    );

    it.effect("refuses a container whose image declares a VOLUME no mount covers", () =>
      Effect.gen(function* () {
        const engine = yield* Engine.Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage("postgres:17", { volumes: ["/var/lib/postgresql/data"] });
        const bare = { ...spec, image: "postgres:17" };
        const refused = yield* Effect.flip(engine.createContainer(bare));
        assert.strictEqual(refused._tag, "EngineBadRequest");
        assert.include(refused.message, "declares VOLUME /var/lib/postgresql/data");
        const none = yield* control.created;
        assert.deepStrictEqual(none, []);

        yield* engine.createContainer({
          ...bare,
          mounts: [
            { type: "volume", name: "alloco.inst1.vol_1", target: "/var/lib/postgresql/data" },
          ],
        });
        const one = yield* control.created;
        assert.lengthOf(one, 1);
      }),
    );

    it.effect("attaches a console: writes stdin and reads output", () =>
      Effect.gen(function* () {
        const engine = yield* Engine.Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage("nginx:1.27");
        const id = yield* engine.createContainer(spec);
        yield* engine.startContainer(id);
        const session = yield* engine.attach(id);
        yield* session.write(encoder.encode("say hi\n"));
        yield* control.writeOutput(id, {
          stream: "stdout",
          chunk: encoder.encode("[Server] hi\n"),
        });
        const read = yield* Stream.runCollect(Stream.take(session.output, 1));
        assert.deepStrictEqual(text(read), ["stdout:[Server] hi\n"]);
        const stdin = yield* control.stdinOf(id);
        assert.deepStrictEqual(
          Arr.map(stdin, (bytes) => decoder.decode(bytes)),
          ["say hi\n"],
        );
      }),
    );

    it.effect("reads the engine when a list runs, not when its effect was made", () =>
      Effect.gen(function* () {
        const engine = yield* Engine.Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage("nginx:1.27");
        const containers = engine.listContainers();
        const volumes = engine.listVolumes();
        const networks = engine.listNetworks();
        assert.deepStrictEqual(
          [(yield* containers).length, (yield* volumes).length, (yield* networks).length],
          [0, 0, 0],
        );
        yield* engine.createContainer(spec);
        yield* engine.createVolume({ name: "alloco.inst1.vol_1", kind: "volume" });
        yield* engine.createNetwork({ name: "alloco.inst1.prj_1", kind: "project-network" });
        assert.deepStrictEqual(
          [(yield* containers).length, (yield* volumes).length, (yield* networks).length],
          [1, 1, 1],
        );
      }),
    );

    it.effect("keeps project networks and volumes to their own labels", () =>
      Effect.gen(function* () {
        const engine = yield* Engine.Engine;
        const network = yield* engine.createNetwork({
          name: "alloco.inst1.prj_1",
          kind: "project-network",
          subnet: "10.88.1.0/24",
        });
        assert.deepStrictEqual((yield* engine.inspectNetwork(network)).subnets, ["10.88.1.0/24"]);
        assert.strictEqual(
          (yield* Effect.flip(
            engine.createNetwork({ name: "alloco.inst1.prj_1", kind: "project-network" }),
          ))._tag,
          "EngineConflict",
        );
        const volume = yield* engine.createVolume({
          name: "alloco.inst1.vol_1",
          kind: "volume",
          device: "/srv/alloco/volumes/vol_1.1",
        });
        assert.deepStrictEqual(volume.options, {
          type: "none",
          o: "bind",
          device: "/srv/alloco/volumes/vol_1.1",
        });
        assert.strictEqual(
          (yield* Effect.flip(
            engine.createVolume({ name: "alloco.inst1.vol_1", kind: "gateway-volume" }),
          ))._tag,
          "EngineConflict",
        );
        const elsewhere = yield* Effect.flip(
          engine.createVolume({
            name: "alloco.inst1.vol_1",
            kind: "volume",
            device: "/srv/alloco/volumes/vol_1.2",
          }),
        );
        assert.strictEqual(elsewhere._tag, "EngineConflict", "it holds another directory's files");
        const volumes = yield* engine.listVolumes();
        assert.lengthOf(volumes, 1);
        yield* engine.removeNetwork(network);
        const networks = yield* engine.listNetworks();
        assert.deepStrictEqual(networks, []);
      }),
    );
  },
);

layer(NodeFileSystem.layer, { buildPerTest: true })("engine/Live", (it) => {
  it.effect("pings and reads the daemon's facts", () =>
    Effect.gen(function* () {
      const { engine } = yield* against(rootful);
      yield* engine.ping;
      const info = yield* engine.info;
      assert.deepStrictEqual(info, {
        serverVersion: "29.10.0",
        apiVersion: "1.52",
        rootless: false,
        cgroupDriver: "cgroupfs",
        cgroupVersion: "2",
        securityOptions: ["name=apparmor", "name=seccomp,profile=builtin", "name=cgroupns"],
        loggingDriver: "json-file",
        ncpu: 8,
        memTotalBytes: 16 * 1024 ** 3,
        daemonStartedAt: "2026-12-04T01:47:42.604053843Z",
      });
    }),
  );

  it.effect("refuses a rootless daemon before touching anything", () =>
    Effect.gen(function* () {
      const { engine, seen } = yield* against(
        daemon(["name=seccomp,profile=builtin", "name=rootless"]),
      );
      const error = yield* Effect.flip(engine.createContainer(spec));
      assert.strictEqual(error._tag, "RootlessEngine");
      assert.deepStrictEqual(paths(seen), [
        "GET /v1.54/info",
        "GET /v1.54/version",
        "GET /v1.54/networks/bridge",
      ]);
    }),
  );

  it.effect("creates hardened, then inspects, starts, updates, stops and removes", () =>
    Effect.gen(function* () {
      const { engine, seen } = yield* against(
        either(rootful, (call) => {
          if (Str.startsWith("/v1.54/containers/create")(call.path))
            return { status: 201, json: { Id: "c1", Warnings: [] } };
          if (call.path === "/v1.54/containers/c1/json") return { json: inspectJson() };
          if (call.method === "POST" && Str.startsWith("/v1.54/containers/c1/")(call.path))
            return { status: 204 };
          if (call.method === "DELETE") return { status: 204 };
          return undefined;
        }),
      );
      const id = yield* engine.createContainer(spec);
      assert.strictEqual(id, "c1");
      const inspected = yield* engine.inspectContainer(id);
      assert.strictEqual(inspected.name, "alloco.inst1.unt_1");
      assert.include(inspected.state, { running: true, pid: 4242, finishedAt: null });
      assert.deepStrictEqual(inspected.networks, {
        "alloco.inst1.prj_1": { ipv4Address: "10.88.1.10", aliases: ["web"] },
      });
      assert.deepStrictEqual(inspected.mounts, [
        {
          type: "volume",
          name: "alloco.inst1.vol_1",
          source: "/srv/v",
          destination: "/data",
          readOnly: false,
        },
      ]);
      yield* engine.startContainer(id);
      yield* engine.updateContainer(id, { cpuMillis: 1000, memoryBytes: 512 * MiB });
      yield* engine.stopContainer(id);
      yield* engine.removeContainer(id);

      const create = Arr.findFirst(seen, (call) =>
        Str.startsWith("/v1.54/containers/create")(call.path),
      );
      assert.strictEqual(
        create._tag === "Some" ? create.value.path : "",
        "/v1.54/containers/create?name=alloco.inst1.unt_1",
      );
      assert.include(create._tag === "Some" ? create.value.body : "", '"MemorySwap":268435456');
      assert.include(
        create._tag === "Some" ? create.value.body : "",
        '"alloco.installation":"inst1"',
      );
      assert.include(create._tag === "Some" ? create.value.body : "", "apparmor=docker-default");
      const update = Arr.findFirst(seen, (call) => call.path === "/v1.54/containers/c1/update");
      assert.strictEqual(
        update._tag === "Some" ? update.value.body : "",
        '{"CpuPeriod":100000,"CpuQuota":100000,"Memory":536870912,"MemorySwap":536870912,"PidsLimit":512}',
      );
      assert.includeMembers(paths(seen), [
        "POST /v1.54/containers/c1/start",
        "POST /v1.54/containers/c1/stop?t=10",
        "DELETE /v1.54/containers/c1?force=false&v=true",
      ]);
    }),
  );

  it.effect("keeps Docker's OOM flag independent of exit code 137", () =>
    Effect.gen(function* () {
      const container = inspectJson();
      const { engine } = yield* against(
        either(rootful, (call) =>
          call.path === "/v1.54/containers/c1/json" ? { json: container } : undefined,
        ),
      );
      for (const oomKilled of [false, true]) {
        container.State = {
          ...container.State,
          Status: "exited",
          Running: false,
          Pid: 0,
          ExitCode: 137,
          OOMKilled: oomKilled,
          FinishedAt: "2026-11-22T10:00:01.000000000Z",
        };
        const found = yield* engine.inspectContainer(ContainerId.make("c1"));
        assert.include(found.state, { status: "exited", exitCode: 137, oomKilled });
      }
    }),
  );

  it.effect("refuses an uncovered image VOLUME before Docker could create anything", () =>
    Effect.gen(function* () {
      const { engine, seen } = yield* against(
        either(rootful, (call) =>
          call.path === "/v1.54/images/nginx%3A1.27/json"
            ? { json: { Id: "sha256:img", Config: { Volumes: { "/var/cache/nginx": {} } } } }
            : undefined,
        ),
      );
      const refused = yield* Effect.flip(engine.createContainer(spec));
      assert.include(refused, { _tag: "EngineBadRequest", operation: "create container" });
      assert.include(refused.message, "declares VOLUME /var/cache/nginx");
      assert.notInclude(paths(seen), "POST /v1.54/containers/create?name=alloco.inst1.unt_1");
    }),
  );

  it.effect("bounds control calls, gives a stop its grace and more, and lets a wait run", () =>
    Effect.gen(function* () {
      const list =
        "/v1.54/containers/json?all=true&filters=%7B%22label%22%3A%5B%22alloco.installation%3Dinst1%22%5D%7D";
      const stopPath = "/v1.54/containers/c1/stop?t=30";
      const waitPath = "/v1.54/containers/c1/wait?condition=not-running";
      const hooks = yield* Effect.forEach(
        [list, stopPath, waitPath],
        (path) => Effect.map(Deferred.make<void>(), (heard) => [path, heard] as const),
        { concurrency: 1 },
      );
      const asked = new Map(hooks);
      /** The daemon took the request: what the test clock then bounds is the wait for its answer. */
      const askedFor = (path: string) => {
        const heard = asked.get(path);
        return heard === undefined ? Effect.die(`no hook for ${path}`) : Deferred.await(heard);
      };
      const { engine } = yield* against(
        either(rootful, (call) => {
          const heard = asked.get(call.path);
          if (heard !== undefined) Deferred.doneUnsafe(heard, Exit.void);
          if (call.path === "/v1.54/containers/c1/json") return { json: inspectJson() };
          return { hang: true };
        }),
      );
      const id = ContainerId.make("c1");
      yield* engine.info;

      const inspect = yield* engine.listContainers().pipe(Effect.flip, Effect.forkChild);
      yield* askedFor(
        "/v1.54/containers/json?all=true&filters=%7B%22label%22%3A%5B%22alloco.installation%3Dinst1%22%5D%7D",
      );
      yield* TestClock.adjust("30 seconds");
      const listed = yield* Fiber.join(inspect);
      assert.include(listed, { _tag: "EngineOffline", operation: "list containers" });

      const stop = yield* engine
        .stopContainer(id, { timeoutSeconds: 30 })
        .pipe(Effect.flip, Effect.forkChild);
      yield* askedFor(stopPath);
      yield* TestClock.adjust("30 seconds");
      assert.isUndefined(stop.pollUnsafe(), "a stop has its grace and 15 s more");
      yield* TestClock.adjust("15 seconds");
      const stopped = yield* Fiber.join(stop);
      assert.include(stopped, {
        _tag: "EngineOffline",
        operation: "stop container",
      });

      const wait = yield* Effect.forkChild(engine.waitContainer(id));
      yield* askedFor(waitPath);
      yield* TestClock.adjust("1 hour");
      assert.isUndefined(wait.pollUnsafe(), "a wait lasts as long as the container runs");
      yield* Fiber.interrupt(wait);
    }),
  );

  it.effect("bounds an exec's startup, from the container check to Docker's answer", () =>
    Effect.gen(function* () {
      for (const stalled of ["/v1.54/containers/c1/json", "/v1.54/exec/e1/start"]) {
        const heard = yield* Deferred.make<void>();
        const { engine } = yield* against(
          either(rootful, (call) => {
            if (call.path === stalled) {
              Deferred.doneUnsafe(heard, Exit.void);
              return { hang: true };
            }
            if (call.path === "/v1.54/containers/c1/json") return { json: inspectJson() };
            if (call.path === "/v1.54/containers/c1/exec") {
              return { status: 201, json: { Id: "e1" } };
            }
            return undefined;
          }),
        );
        yield* engine.info;
        const exec = yield* Effect.scoped(
          engine.exec(ContainerId.make("c1"), { cmd: ["true"] }),
        ).pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(heard);
        yield* TestClock.adjust("29 seconds");
        assert.isUndefined(exec.pollUnsafe(), stalled);
        yield* TestClock.adjust("1 second");
        const failed = yield* Fiber.join(exec);
        assert.include(failed, { _tag: "EngineOffline", operation: "exec" });
      }
    }),
  );

  it.effect("fails a wait whose answer carries Docker's error, whatever its status code", () =>
    Effect.gen(function* () {
      const { engine } = yield* against(
        either(rootful, (call) => {
          if (call.path === "/v1.54/containers/c1/json") return { json: inspectJson() };
          if (call.path === "/v1.54/containers/c1/wait?condition=not-running") {
            return { json: { StatusCode: 0, Error: { Message: "container removal failed" } } };
          }
          return undefined;
        }),
      );
      const waited = yield* Effect.flip(engine.waitContainer(ContainerId.make("c1")));
      assert.include(waited, { _tag: "EngineError", detail: "container removal failed" });
    }),
  );

  it.effect("treats another installation's container as absent and never changes it", () =>
    Effect.gen(function* () {
      const { engine, seen } = yield* against(
        either(rootful, (call) =>
          call.path === "/v1.54/containers/c1/json"
            ? { json: inspectJson({ [Label.installation]: "other" }) }
            : undefined,
        ),
      );
      const error = yield* Effect.flip(engine.startContainer(ContainerId.make("c1")));
      assert.strictEqual(error._tag, "EngineNotFound");
      assert.notInclude(paths(seen), "POST /v1.54/containers/c1/start");
    }),
  );

  it.effect("maps 404, 409, 400 and 500 to typed failures, and a dead socket to offline", () =>
    Effect.gen(function* () {
      const refusal = (status: number, message: string): Reply => ({ status, json: { message } });
      const { engine } = yield* against(
        either(rootful, (call) => {
          if (call.path === "/v1.54/containers/c1/json") return { json: inspectJson() };
          if (Str.endsWith("/start")(call.path)) return refusal(409, "container is paused");
          if (Str.endsWith("/update")(call.path))
            return refusal(400, "Minimum memory limit allowed is 6MB");
          if (Str.endsWith("/kill?signal=SIGKILL")(call.path)) return refusal(500, "driver failed");
          return undefined;
        }),
      );
      const id = ContainerId.make("c1");
      const missing = yield* Effect.flip(engine.inspectContainer(ContainerId.make("nope")));
      assert.include(missing, { _tag: "EngineNotFound", kind: "container", id: "nope" });
      const startRefused = yield* Effect.flip(engine.startContainer(id));
      assert.include(startRefused, {
        _tag: "EngineConflict",
        detail: "container is paused",
      });
      const updateRefused = yield* Effect.flip(
        engine.updateContainer(id, { cpuMillis: 1, memoryBytes: 1 }),
      );
      assert.include(updateRefused, {
        _tag: "EngineBadRequest",
        detail: "Minimum memory limit allowed is 6MB",
      });
      const killRefused = yield* Effect.flip(engine.killContainer(id));
      assert.include(killRefused, {
        _tag: "EngineError",
        status: 500,
      });

      const fs = yield* FileSystem.FileSystem;
      const empty = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-engine-" });
      const offline = yield* liveEngine(`${empty}/missing.sock`);
      assert.strictEqual((yield* Effect.flip(offline.ping))._tag, "EngineOffline");
    }),
  );

  it.effect("never echoes a secret a refused create quoted back, and encodes every segment", () =>
    Effect.gen(function* () {
      const secret = "hunter2-but-longer";
      const { engine, seen } = yield* against(
        either(rootful, (call) => {
          if (Str.startsWith("/v1.54/containers/create")(call.path)) {
            return { status: 400, json: { message: `invalid env: TOKEN=${secret}` } };
          }
          if (call.path === "/v1.54/containers/c1/json") return { json: inspectJson() };
          if (call.method === "POST") return { status: 204 };
          return undefined;
        }),
      );
      const refused = yield* Effect.flip(
        engine.createContainer({
          ...spec,
          env: { TOKEN: { secret: Redacted.make(secret), version: "scv_1" } },
        }),
      );
      assert.include(refused, {
        _tag: "EngineBadRequest",
        detail: "invalid env: TOKEN=‹redacted›",
      });
      yield* engine.killContainer(ContainerId.make("c1"), "SIGKILL&force=1");
      assert.include(paths(seen), "POST /v1.54/containers/c1/kill?signal=SIGKILL%26force%3D1");
    }),
  );

  it.effect("sends every id as one encoded path segment, never a segment or query of its own", () =>
    Effect.gen(function* () {
      const { engine, seen } = yield* against(rootful);
      const hostile = ContainerId.make("c1/../../images/evil?force=1#x");
      const missing = yield* Effect.flip(engine.inspectContainer(hostile));
      yield* Effect.flip(engine.inspectVolume("../networks/prune"));
      const dots = yield* Effect.forEach(
        ["..", ".", ""],
        (id) => Effect.flip(engine.inspectContainer(ContainerId.make(id))),
        { concurrency: 1 },
      );

      assert.strictEqual(missing._tag, "EngineNotFound");
      assert.deepStrictEqual(
        Arr.map(dots, (error) => error._tag),
        ["EngineBadRequest", "EngineBadRequest", "EngineBadRequest"],
      );
      assert.notInclude(paths(seen), "GET /v1.54/json");
      assert.includeMembers(paths(seen), [
        "GET /v1.54/containers/c1%2F..%2F..%2Fimages%2Fevil%3Fforce%3D1%23x/json",
        "GET /v1.54/volumes/..%2Fnetworks%2Fprune",
      ]);
    }),
  );

  it.effect("reads an archive with its base64 path-stat header", () =>
    Effect.gen(function* () {
      const stat = {
        name: "data",
        size: 0,
        mode: 2 ** 27 + 0o777,
        mtime: "2026-11-22T10:00:00Z",
        linkTarget: "/elsewhere",
      };
      const { engine, seen } = yield* against(
        either(rootful, (call) => {
          if (call.path === "/v1.54/containers/c1/json") return { json: inspectJson() };
          if (Str.startsWith("/v1.54/containers/c1/archive")(call.path)) {
            return {
              headers: {
                "content-type": "application/x-tar",
                "x-docker-container-path-stat": Buffer.from(canonicalJson(stat)).toString("base64"),
              },
              chunks: ["tar-part-1", "tar-part-2"],
            };
          }
          return undefined;
        }),
      );
      const archive = yield* engine.readArchive(ContainerId.make("c1"), "/var/lib/data");
      assert.deepStrictEqual(archive.stat, { ...stat, kind: "symlink", mode: 0o777 });
      const tar = yield* Stream.runCollect(archive.tar);
      assert.strictEqual(
        Arr.join(
          Arr.map(tar, (chunk) => decoder.decode(chunk)),
          "",
        ),
        "tar-part-1tar-part-2",
      );
      assert.include(paths(seen), "GET /v1.54/containers/c1/archive?path=%2Fvar%2Flib%2Fdata");
    }),
  );

  it.effect("streams events line by line, filtered to this installation", () =>
    Effect.gen(function* () {
      const event = (action: string) =>
        canonicalJson({
          Type: "container",
          Action: action,
          Actor: { ID: "c1", Attributes: ownLabels },
          time: 1,
          timeNano: 1_000_000_001,
        });
      // Docker's nanoseconds pass 2^53: the digits on the wire, not a rounded JS number.
      const late = Str.replace("1000000001", "1763872496123456789")(event("die"));
      const wire = `${event("start")}\n${late}\n`;
      const { engine, seen } = yield* against(
        either(rootful, (call) =>
          Str.startsWith("/v1.54/events")(call.path)
            ? { chunks: [Str.slice(0, 40)(wire), Str.slice(40)(wire)] }
            : undefined,
        ),
      );
      const events = yield* engine
        .events({ type: ["container"] })
        .pipe(Stream.unwrap, Stream.take(2), Stream.runCollect);
      assert.deepStrictEqual(
        Arr.map(events, (found) => [found.action, found.timeNano]),
        [
          ["start", 1_000_000_001n],
          ["die", 1_763_872_496_123_456_789n],
        ],
      );
      const request = Arr.findFirst(seen, (call) => Str.startsWith("/v1.54/events")(call.path));
      const query = new URL(
        `http://docker${request._tag === "Some" ? request.value.path : ""}`,
      ).searchParams.get("filters");
      assert.strictEqual(query, '{"label":["alloco.installation=inst1"],"type":["container"]}');
    }),
  );

  it.effect("demultiplexes logs", () =>
    Effect.gen(function* () {
      const body = Buffer.concat([frame(1, "line one\n"), frame(2, "oops\n")]);
      const { engine } = yield* against(
        either(rootful, (call) => {
          if (call.path === "/v1.54/containers/c1/json") return { json: inspectJson() };
          if (Str.startsWith("/v1.54/containers/c1/logs")(call.path)) {
            return { chunks: [body.subarray(0, 11), body.subarray(11)] };
          }
          return undefined;
        }),
      );
      const logs = yield* Stream.runCollect(engine.logs(ContainerId.make("c1"), { tail: 100 }));
      assert.deepStrictEqual(text(logs), ["stdout:line one\n", "stderr:oops\n"]);
    }),
  );

  it.effect("attaches through the hijacked connection", () =>
    Effect.gen(function* () {
      const { engine } = yield* against(
        either(rootful, (call) =>
          call.path === "/v1.54/containers/c1/json" ? { json: inspectJson() } : undefined,
        ),
      );
      const session = yield* engine.attach(ContainerId.make("c1"));
      // The mock ends the connection after its echo, as dockerd does when the container exits:
      // the whole stream ends cleanly instead of failing as an engine gone offline.
      const output = yield* session.output.pipe(
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* session.write(encoder.encode("list\n"));
      const echoed = yield* Fiber.join(output);
      assert.deepStrictEqual(text(echoed), ["stdout:> ready\n", "stdout:echo list\n"]);
    }),
  );

  it.effect(
    "streams an image load, refuses Docker's error and unpack lines and removes only the requested tag",
    () =>
      Effect.gen(function* () {
        let loads = 0;
        const { engine, seen } = yield* against(
          either(rootful, (call) => {
            if (call.path === "/v1.54/images/load?quiet=1") {
              loads += 1;
              return {
                chunks:
                  loads === 1
                    ? ['{"stream":"Loaded image"}\n']
                    : loads === 2
                      ? ['{"errorDetail":{"message":"bad image"},"error":"bad image"}\n']
                      : [
                          '{"stream":"Loaded image: alloco.local/build:bld_test\\n"}\r\n',
                          '{"stream":"Error unpacking image alloco.local/build:bld_test: failed to extract layer sha256:1234: write /var/lib/docker/rootfs/x: no space left on device\\n"}\r\n',
                        ],
              };
            }
            if (
              call.path ===
              "/v1.54/images/alloco.local%2Fbuild%3Abld_test?force=false&noprune=false"
            )
              return { json: [] };
            return undefined;
          }),
        );
        yield* engine.loadImage(Stream.make(encoder.encode("tar-one"), encoder.encode("tar-two")));
        assert.strictEqual(seen.find((call) => call.method === "POST")?.body, "tar-onetar-two");
        const failed = yield* Effect.flip(engine.loadImage(Stream.make(encoder.encode("bad"))));
        assert.include(failed, {
          _tag: "EngineError",
          detail: "bad image",
        });
        // Docker 29's containerd store answers 200 and reports a failed unpack only in-band.
        const unpacked = yield* Effect.flip(engine.loadImage(Stream.make(encoder.encode("full"))));
        assert.include(unpacked, {
          _tag: "EngineError",
          detail:
            "Error unpacking image alloco.local/build:bld_test: failed to extract layer sha256:1234: write /var/lib/docker/rootfs/x: no space left on device",
        });
        yield* engine.removeImage("alloco.local/build:bld_test");
        assert.include(
          paths(seen),
          "DELETE /v1.54/images/alloco.local%2Fbuild%3Abld_test?force=false&noprune=false",
        );
      }),
  );

  it.effect("lets a builder nest namespaces with its capabilities still dropped", () =>
    Effect.gen(function* () {
      const { engine, seen } = yield* against(
        either(rootful, (call) =>
          call.path === "/v1.54/containers/create?name=builder"
            ? { status: 201, json: { Id: "builder1" } }
            : undefined,
        ),
      );
      yield* engine.createContainer({
        ...spec,
        name: "builder",
        kind: "builder",
        userNamespaces: true,
        capAdd: ["SETUID", "SETGID"],
      });
      const body = yield* decodeJson(seen.find((call) => call.method === "POST")?.body ?? "{}");
      assert.deepNestedPropertyVal(body, "HostConfig.SecurityOpt", [
        "seccomp=unconfined",
        "apparmor=unconfined",
      ]);
      assert.deepNestedPropertyVal(body, "HostConfig.MaskedPaths", []);
      assert.deepNestedPropertyVal(body, "HostConfig.ReadonlyPaths", []);
      assert.deepNestedPropertyVal(body, "HostConfig.CapAdd", ["SETUID", "SETGID"]);
      assert.deepNestedPropertyVal(body, "HostConfig.CapDrop", ["ALL"]);
      assert.nestedPropertyVal(body, "HostConfig.ReadonlyRootfs", true);
      assert.nestedPropertyVal(body, "HostConfig.Privileged", false);
    }),
  );

  it.effect("asks the registry what a tag names, passing its refusal on", () =>
    Effect.gen(function* () {
      const { engine, seen } = yield* against(
        either(rootful, (call) => {
          if (call.path === "/v1.54/distribution/registry.example%2Fapp%3A1/json") {
            return {
              json: {
                Descriptor: {
                  mediaType: "application/vnd.oci.image.index.v1+json",
                  digest: "sha256:abc",
                  size: 1609,
                },
                Platforms: [{ architecture: "amd64", os: "linux" }],
              },
            };
          }
          return { status: 401, json: { message: "unauthorized" } };
        }),
      );
      const digest = yield* engine.resolveImage("registry.example/app:1");
      assert.strictEqual(digest, "sha256:abc");
      assert.notInclude(
        paths(seen),
        "POST /v1.54/images/create?fromImage=registry.example%2Fapp%3A1",
      );
      const refused = yield* Effect.flip(engine.resolveImage("registry.example/private:1"));
      assert.include(refused, { _tag: "EngineError", status: 401 });
    }),
  );

  it.effect("signs resolves and pulls with padded URL-safe Base64, as Go's decoder needs", () =>
    Effect.gen(function* () {
      const { engine, seen } = yield* against(
        either(rootful, (call) => {
          if (call.path.startsWith("/v1.54/distribution/")) {
            return { json: { Descriptor: { digest: "sha256:abc" }, Platforms: [] } };
          }
          if (call.path.startsWith("/v1.54/images/create")) {
            return { chunks: ['{"status":"Downloaded newer image"}\n'] };
          }
          if (call.path.startsWith("/v1.54/images/")) {
            return { json: { Id: "sha256:img", RepoDigests: [], Config: {} } };
          }
          return undefined;
        }),
      );
      // Go's `base64.URLEncoding` refuses a header whose padding is missing or misplaced.
      const goDecode = (header: string) => {
        assert.match(header, /^[A-Za-z0-9_-]*={0,2}$/u);
        assert.strictEqual(header.length % 4, 0, header);
        return Buffer.from(header.replaceAll("-", "+").replaceAll("_", "/"), "base64").toString();
      };
      const remainders: Array<number> = [];
      for (const password of ["abc", "abcd", "abcde"]) {
        const auth = {
          username: "bot",
          password: Redacted.make(password),
          serveraddress: "ghcr.io",
        };
        const json = canonicalJson({ password, serveraddress: "ghcr.io", username: "bot" });
        remainders.push(Buffer.byteLength(json) % 3);
        seen.length = 0;
        yield* engine.resolveImage("ghcr.io/team/app:1", auth);
        yield* engine.pullImage("ghcr.io/team/app:1", auth);
        const headers = Arr.map(seen, (call) => call.headers?.["x-registry-auth"]);
        assert.lengthOf(
          Arr.filter(headers, (header) => header !== undefined),
          2,
          password,
        );
        for (const header of headers) {
          if (typeof header === "string") assert.strictEqual(goDecode(header), json, password);
        }
      }
      // Base64 pads one, two or no `=` by the payload's length modulo 3: each case is covered.
      assert.sameMembers(remainders, [0, 1, 2]);
    }),
  );

  it.effect(
    "blames a registry that outlasts the lookup's deadline, not an engine that answers",
    () =>
      Effect.gen(function* () {
        const { engine } = yield* against(
          either(rootful, (call) =>
            call.path.startsWith("/v1.54/distribution/") ? { hang: true } : undefined,
          ),
        );
        yield* engine.info;
        const lookup = yield* engine
          .resolveImage("registry.example/slow:1")
          .pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("2 minutes");
        const failure = yield* Fiber.join(lookup);
        assert.include(failure, { _tag: "EngineError", operation: "resolve image" });
        assert.include(failure.message, "the registry did not answer within 2 minutes");
      }),
  );

  it.effect("still blames the engine when it too stops answering during a lookup", () =>
    Effect.gen(function* () {
      const { engine } = yield* against(
        either(
          (call) =>
            call.path.startsWith("/v1.54/distribution/") || call.path === "/v1.54/_ping"
              ? { hang: true }
              : undefined,
          rootful,
        ),
      );
      yield* engine.info;
      const lookup = yield* engine
        .resolveImage("registry.example/slow:1")
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("2 minutes");
      yield* TestClock.adjust("30 seconds");
      const failure = yield* Fiber.join(lookup);
      assert.include(failure, { _tag: "EngineOffline", operation: "ping" });
    }),
  );

  it.effect("pulls, failing on an error line, and reads back what it pinned", () =>
    Effect.gen(function* () {
      const { engine } = yield* against(
        either(rootful, (call) => {
          if (call.path === "/v1.54/images/create?fromImage=nginx%3A1.27") {
            return {
              chunks: [
                '{"status":"Pulling from library/nginx"}\n',
                '{"status":"Downloaded newer image"}\n',
              ],
            };
          }
          if (Str.startsWith("/v1.54/images/create")(call.path)) {
            return {
              chunks: [
                '{"errorDetail":{"message":"manifest unknown"},"error":"manifest unknown"}\n',
              ],
            };
          }
          if (call.path === "/v1.54/images/nginx%3A1.27/json") {
            return {
              json: {
                Id: "sha256:img",
                RepoDigests: ["nginx@sha256:abc"],
                Config: {
                  User: "101",
                  Entrypoint: ["/docker-entrypoint.sh"],
                  Cmd: ["nginx"],
                  Volumes: { "/var/cache/nginx": {} },
                },
              },
            };
          }
          return undefined;
        }),
      );
      const pulled = yield* engine.pullImage("nginx:1.27");
      assert.deepStrictEqual(pulled, {
        id: "sha256:img",
        repoDigests: ["nginx@sha256:abc"],
        volumes: ["/var/cache/nginx"],
        user: "101",
        entrypoint: ["/docker-entrypoint.sh"],
        cmd: ["nginx"],
      });
      const pullRefused = yield* Effect.flip(engine.pullImage("nginx:nope"));
      assert.include(pullRefused, {
        _tag: "EngineError",
        detail: "manifest unknown",
      });
    }),
  );

  it.effect("refuses a volume name that exists without alloco's labels", () =>
    Effect.gen(function* () {
      const { engine } = yield* against(
        either(rootful, (call) =>
          call.path === "/v1.54/volumes/create"
            ? {
                status: 201,
                json: { Name: "alloco.inst1.vol_1", Labels: { owner: "someone" }, Options: null },
              }
            : undefined,
        ),
      );
      const volumeRefused = yield* Effect.flip(
        engine.createVolume({ name: "alloco.inst1.vol_1", kind: "volume" }),
      );
      assert.include(volumeRefused, {
        _tag: "EngineConflict",
      });
    }),
  );

  it.effect("filters installation-only and wrong-kind objects on live inspect and list", () =>
    Effect.gen(function* () {
      const { engine } = yield* against(
        either(rootful, (call) => {
          if (call.path === "/v1.54/containers/c-nokind/json") {
            return { json: inspectJson({ [Label.installation]: "inst1" }) };
          }
          if (call.path === "/v1.54/containers/c-wrong/json") {
            return { json: inspectJson({ [Label.installation]: "inst1", [Label.kind]: "volume" }) };
          }
          if (Str.startsWith("/v1.54/containers/json")(call.path)) {
            return {
              json: [
                {
                  Id: "c-nokind",
                  Names: ["/nokind"],
                  Image: "x",
                  State: "running",
                  Labels: { [Label.installation]: "inst1" },
                },
                {
                  Id: "c-wrong",
                  Names: ["/wrong"],
                  Image: "x",
                  State: "running",
                  Labels: { [Label.installation]: "inst1", [Label.kind]: "project-network" },
                },
                {
                  Id: "c-good",
                  Names: ["/good"],
                  Image: "x",
                  State: "running",
                  Labels: ownLabels,
                },
              ],
            };
          }
          if (Str.startsWith("/v1.54/volumes")(call.path)) {
            return {
              json: {
                Volumes: [
                  {
                    Name: "v-bad",
                    Labels: { [Label.installation]: "inst1", [Label.kind]: "server" },
                  },
                  {
                    Name: "v-ok",
                    Labels: { [Label.installation]: "inst1", [Label.kind]: "volume" },
                  },
                ],
              },
            };
          }
          return undefined;
        }),
      );
      const noKind = yield* Effect.flip(engine.inspectContainer(ContainerId.make("c-nokind")));
      const wrongKind = yield* Effect.flip(engine.inspectContainer(ContainerId.make("c-wrong")));
      assert.strictEqual(noKind._tag, "EngineNotFound");
      assert.strictEqual(wrongKind._tag, "EngineNotFound");
      const containers = yield* engine.listContainers();
      const volumes = yield* engine.listVolumes();
      assert.deepStrictEqual(
        Arr.map(containers, (c) => c.id),
        ["c-good"],
      );
      assert.deepStrictEqual(
        Arr.map(volumes, (v) => v.name),
        ["v-ok"],
      );
    }),
  );

  it.effect("invalidates rootless/LSM verdict on info refresh and reconnect", () =>
    Effect.gen(function* () {
      let nowRootless = false;
      const rootlessRoute = daemon(["name=rootless"]);
      const switching: Route = (seen) => (nowRootless ? rootlessRoute(seen) : rootful(seen));
      const { engine } = yield* against(
        either(switching, (call) =>
          Str.startsWith("/v1.54/containers/json")(call.path) ? { json: [] } : undefined,
        ),
      );
      const before = yield* engine.listContainers();
      assert.deepStrictEqual(before, []);

      // Swapped daemon becomes rootless; an explicit info() refresh invalidates the cached verdict.
      nowRootless = true;
      const refreshed = yield* engine.info;
      assert.isTrue(refreshed.rootless);
      const blocked = yield* Effect.flip(engine.listContainers());
      assert.strictEqual(blocked._tag, "RootlessEngine");

      // Separate reconnect check: stop first server, start rootless server on same socket path.
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-reconnect-" });
      const socketPath = `${dir}/docker.sock`;
      const makeServer = (route: Route) => {
        const srv = NodeHttp.createServer((req, res) => {
          const call = { method: req.method ?? "", path: req.url ?? "", body: "" };
          respond(res, route(call) ?? { status: 404, json: { message: "nope" } });
        });
        return {
          listen: Effect.callback<void>((resume) => {
            srv.listen(socketPath, () => resume(Effect.void));
          }),
          close: Effect.callback<void>((resume) => {
            srv.closeAllConnections();
            srv.close(() => resume(Effect.void));
          }),
        };
      };
      const first = makeServer(
        either(rootful, (call) =>
          Str.startsWith("/v1.54/containers/json")(call.path) ? { json: [] } : undefined,
        ),
      );
      yield* first.listen;
      const reconnecting = yield* liveEngine(socketPath);
      yield* reconnecting.listContainers();
      yield* first.close;
      yield* fs.remove(socketPath, { force: true });
      const offlineErr = yield* Effect.flip(reconnecting.ping);
      assert.strictEqual(offlineErr._tag, "EngineOffline");

      const second = makeServer(rootlessRoute);
      yield* second.listen;
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const afterReconnect = yield* Effect.flip(reconnecting.listContainers());
          assert.strictEqual(afterReconnect._tag, "RootlessEngine");
        }),
        second.close,
      );
    }),
  );
});
