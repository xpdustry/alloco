/**
 * The real-Docker qualification suite's fixture: the production assembly over the live engine,
 * host, Caddy and worker runner, driven over `/v1` in-process. `pnpm test:docker` runs it in
 * parallel DinD containers (`--host` runs directly as root with Docker 29 on a VM): the labs start
 * containers, bind 80/443 on the host network and chown volumes to uid 1000. The engine shares
 * this process's filesystem, so binds name the paths the labs see. Every image is pinned by id
 * before anything runs from it. `pnpm check` never runs them: `vitest.config.ts` leaves
 * `*.docker.test.ts` out.
 *
 * - `DOCKER_SOCKET`: the engine (`/var/run/docker.sock`).
 * - `ALLOCO_LAB_DIR`: where volumes, backups and node data go, bound into containers
 *   (`/srv/alloco-lab`).
 * - `ALLOCO_LAB_WORKER_IMAGE`: alloco's own image, which contained helpers, recipe install steps
 *   and the contained worker run; `CheckoutImages.ts` builds it from this checkout unless given.
 *   `ALLOCO_LAB_GATEWAY_IMAGE`: the managed gateway's, which `install.sh` installs; `Installed.ts`
 *   builds it from this checkout unless given.
 * - `ALLOCO_LAB_DOCKERD_CONTROL`: a command taking `restart` that restarts the engine's daemon
 *   where systemd does not run it (`docker/test.Dockerfile`'s `lab-dockerd`).
 * - `ALLOCO_LAB_TOOLS_IMAGE`: what the labs look into volumes with, and the echo recipe's
 *   runtime; without one, `alloco-lab/tools` is built from `alpine:3.21`.
 * - `ALLOCO_LAB_CADDY_IMAGE` (`caddy:2-alpine`), `ALLOCO_LAB_NODE_IMAGE` (`node:26-slim`) and
 *   `ALLOCO_LAB_BUILDER_IMAGE` (`moby/buildkit:v0.35.1-rootless`).
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the docker CLI builds and inspects images the engine API does not.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Caddy's admin socket, a panel stand-in and the node's own server, outside the node's own clients.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a client reaching Caddy as the internet does: SNI, its test issuer, any Host.
import * as NodeHttps from "node:https";

import { Catalog, Ids, Runtime } from "@alloco/contract";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { identity } from "effect/Function";
import { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import * as EffectLogger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import { CHEAP_PASSWORD_HASH } from "#access/TestAccess.ts";
import * as Router from "#api/Router.ts";
import { as } from "#api/TestHttp.ts";
import * as WebSocketTransport from "#api/WebSocketTransport.ts";
import * as BuildKit from "#builds/BuildKit.ts";
import * as AddressPool from "#catalog/AddressPool.ts";
import * as DnsCheck from "#catalog/DnsCheck.ts";
import * as GatewayLayer from "#catalog/GatewayLayer.ts";
import * as NodeIdentity from "#catalog/NodeIdentity.ts";
import { ConsoleBroker } from "#console/ConsoleBroker.ts";
import * as Crypto from "#crypto/Crypto.ts";
import * as FakeDiscord from "#discord/FakeDiscord.ts";
import * as Engine from "#engine/Engine.ts";
import * as FakeSelfContainers from "#engine/FakeSelfContainers.ts";
import { Label } from "#engine/Labels.ts";
import * as Caddy from "#gateway/Caddy.ts";
import * as CaddySync from "#gateway/CaddySync.ts";
import * as Cloudflare from "#gateway/Cloudflare.ts";
import * as FakeCloudflareDns from "#gateway/FakeCloudflareDns.ts";
import * as Host from "#host/Host.ts";
import type { HostShape, Ipv6Probe } from "#host/Results.ts";
import { logAt, Logger } from "#observability/Logger.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import * as ReadDb from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import * as TestStore from "#store/TestStore.ts";
import * as NodeSettings from "#system/NodeSettings.ts";
import * as TestSystem from "#system/TestSystem.ts";
import * as WorkerRunner from "#worker/WorkerRunner.ts";

import * as Assembly from "../Assembly.ts";
import * as TestNode from "../TestNode.ts";
import {
  ALPINE,
  LAB_DEFAULTS,
  labImageTag,
  PROBE_DOCKERFILE,
  REGISTRY_IMAGE,
  TOOLS_DOCKERFILE,
} from "./CheckoutImages.ts";

const MiB = 1024 * 1024;

export const settings = Config.all({
  socket: Config.String("DOCKER_SOCKET").pipe(Config.withDefault("/var/run/docker.sock")),
  dir: Config.String("ALLOCO_LAB_DIR").pipe(Config.withDefault("/srv/alloco-lab")),
  toolsImage: Config.option(Config.NonEmptyString("ALLOCO_LAB_TOOLS_IMAGE")),
  caddyImage: Config.String("ALLOCO_LAB_CADDY_IMAGE").pipe(Config.withDefault(LAB_DEFAULTS.caddy)),
  nodeImage: Config.String("ALLOCO_LAB_NODE_IMAGE").pipe(Config.withDefault(LAB_DEFAULTS.node)),
  builderImage: Config.String("ALLOCO_LAB_BUILDER_IMAGE").pipe(
    Config.withDefault(LAB_DEFAULTS.builder),
  ),
  workerImage: Config.NonEmptyString("ALLOCO_LAB_WORKER_IMAGE"),
});

class CommandFailed extends Schema.TaggedError<CommandFailed>()("CommandFailed", {
  command: Schema.String,
  args: Schema.Array(Schema.String),
  code: Schema.NullOr(Schema.Int),
  output: Schema.String,
}) {
  override get message() {
    return `${this.command} ${Arr.join(this.args, " ")} exited ${String(this.code)}: ${this.output}`;
  }
}

interface Ran {
  readonly code: number;
  readonly output: string;
}

const dockerEnv = Effect.map(settings, ({ socket }) => ({
  ...process.env,
  DOCKER_HOST: `unix://${socket}`,
}));

/**
 * `command args…` on the lab's host, stdout and stderr together, whatever it exits. Interrupted,
 * it kills the process: a `docker run` it started may still need removing.
 */
export const hostRun = Effect.fn("Lab.hostRun")(function* (
  command: string,
  args: ReadonlyArray<string>,
  input?: string,
) {
  const env = yield* dockerEnv;
  return yield* Effect.callback<Ran>((resume) => {
    const child = NodeChildProcess.execFile(
      command,
      args,
      { env, maxBuffer: 64 * MiB },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resume(Effect.succeed({ code, output: `${stdout}${stderr}` }));
      },
    );
    // A command that exits without reading its input closes the pipe first: EPIPE, not a failure.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input ?? "");
    return Effect.sync(() => child.kill("SIGKILL"));
  });
});

/** `command args…` on the lab's host, failing unless it exits 0; its trimmed output. */
export const host = Effect.fn("Lab.host")(function* (
  command: string,
  args: ReadonlyArray<string>,
  input?: string,
) {
  const ran = yield* hostRun(command, args, input);
  if (ran.code !== 0) {
    return yield* CommandFailed.make({
      command,
      args: [...args],
      code: ran.code,
      output: ran.output,
    });
  }
  return Str.trim(ran.output);
});

/** `docker args…` against the lab's engine, stdout and stderr together, whatever it exits. */
export const dockerRun = (args: ReadonlyArray<string>, input?: string) =>
  hostRun("docker", args, input);

/** `docker args…`, failing unless it exits 0; its trimmed output. */
export const docker = (args: ReadonlyArray<string>, input?: string) => host("docker", args, input);

/**
 * How this host restarts dockerd: `ALLOCO_LAB_DOCKERD_CONTROL restart` where the lab owns the
 * daemon (`docker/test.Dockerfile`'s `lab-dockerd`), `systemctl restart docker` under systemd.
 */
export const dockerdRestart = Effect.gen(function* () {
  const control = yield* Config.option(Config.NonEmptyString("ALLOCO_LAB_DOCKERD_CONTROL"));
  if (Option.isSome(control)) return Option.some({ command: control.value, args: ["restart"] });
  const systemd = yield* hostRun("systemctl", ["is-active", "--quiet", "docker"]);
  return systemd.code === 0
    ? Option.some({ command: "systemctl", args: ["restart", "docker"] })
    : Option.none();
});

/** The id `ref` names on the engine, pulled first when the engine lacks it. */
export const imageId = Effect.fn("Lab.imageId")(function* (ref: string) {
  const inspect = ["image", "inspect", ref, "--format", "{{.Id}}"];
  const found = yield* dockerRun(inspect);
  if (found.code === 0) return Str.trim(found.output);
  yield* docker(["pull", "--quiet", ref]);
  return yield* docker(inspect);
});

/**
 * The image `dockerfile` builds, tagged `<name>:<its hash>` and built only when no such tag exists
 * yet. Rebuilding moves the tag, and an engine on the containerd image store then drops the image
 * the old id named, which a running lab may still hold.
 */
export const build = Effect.fn("Lab.build")(function* (name: string, dockerfile: string) {
  const tag = labImageTag(name, dockerfile);
  const found = yield* dockerRun(["image", "inspect", tag, "--format", "{{.Id}}"]);
  if (found.code === 0) return Str.trim(found.output);
  // No build context: everything an image needs is in its Dockerfile.
  yield* docker(["build", "--quiet", "--tag", tag, "-"], dockerfile);
  return yield* imageId(tag);
});

export const toolsImage = Effect.gen(function* () {
  const { toolsImage: given } = yield* settings;
  if (given._tag === "Some") return yield* imageId(given.value);
  return yield* build("alloco-lab/tools", TOOLS_DOCKERFILE);
});

/** The registry on the lab's engine that its servers pull their images from. */
const LAB_REGISTRY = { container: "alloco-lab-registry", address: "localhost:5000" } as const;

const registryUp = Effect.gen(function* () {
  const state = yield* dockerRun([
    "inspect",
    "--format",
    "{{.State.Running}}",
    LAB_REGISTRY.container,
  ]);
  if (state.code === 0 && Str.trim(state.output) === "true") return;
  yield* state.code === 0
    ? docker(["start", LAB_REGISTRY.container])
    : docker([
        "run",
        "--detach",
        "--name",
        LAB_REGISTRY.container,
        "--restart",
        "always",
        "--publish",
        "127.0.0.1:5000:5000",
        REGISTRY_IMAGE,
      ]);
});

/**
 * `image`, a local image, published to the lab's registry as `repository`: alloco pins a server's
 * image at its registry and refuses image ids, so a lab's own images reach servers this way.
 */
export const served = Effect.fn("Lab.served")(function* (image: string, repository: string) {
  // Labs sharing an engine may race to start the registry: the loser finds it running next time.
  yield* eventually(registryUp, { within: "30 seconds", every: "500 millis" });
  const tag = Str.slice(0, 16)(Str.replace(/^sha256:/u, "")(image));
  const reference = `${LAB_REGISTRY.address}/${repository}:${tag}`;
  yield* docker(["tag", image, reference]);
  // A registry just started answers once it listens.
  yield* eventually(docker(["push", "--quiet", reference]), { within: "30 seconds" });
  return reference;
});

// Creating a unit resolves its tag at the registry even when Docker has the image.
// Publish the preloaded runtime locally so unit creation never needs Docker Hub.
export const alpineRuntime = Effect.flatMap(imageId(ALPINE), (id) =>
  served(id, "alloco-lab/alpine"),
);
export const nodeRuntime = Effect.gen(function* () {
  const { nodeImage } = yield* settings;
  const id = yield* imageId(nodeImage);
  return yield* served(id, "alloco-lab/node");
});

/** Alloco's own image, by id: what every contained helper and the contained worker run from. */
export const workerImage = Effect.flatMap(settings, (given) => imageId(given.workerImage));

/** Retries `effect` every `every` until it succeeds or `within` passes: the engine settles on its own time. */
export const eventually = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: { readonly within?: Duration.Input; readonly every?: Duration.Input } = {},
) =>
  effect.pipe(
    // A hung attempt must not outlast the budget.
    Effect.timeout("15 seconds"),
    // Out of time, the last attempt's failure says what never came.
    Effect.retry(
      Schedule.spaced(options.every ?? "250 millis").pipe(
        Schedule.upTo({ duration: options.within ?? "60 seconds" }),
      ),
    ),
  );

/** Runs `effect` every `every` until interrupted: a lab watching what the engine and host show. */
export const watch = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  every: Duration.Input = "100 millis",
) => Effect.asVoid(Effect.repeat(effect, Schedule.spaced(every)));

/** The TXT records the lab's resolver answers with, by name: its addresses always point here. */
export const txtRecords = new Map<string, ReadonlyArray<ReadonlyArray<string>>>();

/** What `docker inspect` says of a container, the fields the labs check. */
const Inspected = Schema.Struct({
  Image: Schema.String,
  Config: Schema.Struct({
    Env: Schema.Array(Schema.String),
    Cmd: Schema.Array(Schema.String).pipe(Schema.NullOr),
  }),
  HostConfig: Schema.Struct({
    CapAdd: Schema.Array(Schema.String).pipe(Schema.NullOr),
    NetworkMode: Schema.String,
    RestartPolicy: Schema.Struct({ Name: Schema.String }),
    Memory: Schema.Int,
    CpuQuota: Schema.Int,
    Binds: Schema.Array(Schema.String).pipe(Schema.NullOr, Schema.optionalKey),
    Mounts: Schema.Array(
      Schema.Struct({
        Type: Schema.String,
        Source: Schema.String,
        Target: Schema.String,
        BindOptions: Schema.Struct({
          CreateMountpoint: Schema.Boolean.pipe(Schema.optionalKey),
        }).pipe(Schema.optionalKey),
      }),
    ).pipe(Schema.NullOr, Schema.optionalKey),
  }),
  State: Schema.Struct({ Running: Schema.Boolean }),
});
const decodeInspected = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Inspected)));

export const inspect = Effect.fn("Lab.inspect")(function* (container: string) {
  const [found] = yield* Effect.flatMap(docker(["inspect", container]), decodeInspected);
  if (found === undefined) return yield* Effect.die(`docker inspect ${container} said nothing`);
  return found;
});

/** What `LockOrder` logs, then dies, on every acquisition out of rank. */
export const LOCK_ORDER_VIOLATION = "lock order violation";

const violations: Array<string> = [];

/** No lock-order violation was logged since the process started: `LockOrder` dies and logs first. */
export const noLockOrderViolations = Effect.sync(() => {
  assert.deepStrictEqual(violations, []);
});

const messageOf = (message: unknown) =>
  Array.isArray(message) ? Arr.join(Arr.map(message, String), " ") : String(message);

/** Warnings and errors to the console as JSON; every lock-order violation kept for the asserts. */
const watching = EffectLogger.make((options) => {
  const text = messageOf(options.message);
  if (Str.includes(LOCK_ORDER_VIOLATION)(text)) violations.push(text);
  if (options.logLevel === "Warn" || options.logLevel === "Error" || options.logLevel === "Fatal") {
    EffectLogger.consoleJson.log(options);
  }
});

/** The node's wide events, through the watched Effect loggers. */
export const logged = Layer.merge(
  Layer.succeed(
    Logger,
    Logger.of({
      emit: (event, fields, level = "info") =>
        logAt(level, event).pipe(Effect.annotateLogs(fields)),
    }),
  ),
  EffectLogger.layer([watching]),
);

/** A lab's scratch directory under `ALLOCO_LAB_DIR`, removed with the scope. */
export const scratch = Effect.fn("Lab.scratch")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const { dir } = yield* settings;
  yield* fs.makeDirectory(dir, { recursive: true });
  return yield* fs.makeTempDirectoryScoped({ directory: dir, prefix });
});

export const PROXY_TOKEN = "lab-proxy-token";
const PANEL_PORT = 4199;

export interface NodeDirs {
  readonly root: string;
  readonly adminSocket: string;
  readonly logDir: string;
  /** The operator's `gateway-overlay.json` in the node's data directory, read on every gateway sync. */
  readonly overlayFile: string;
}

/** Every build the installation's store records: its image carries no installation label. */
const builds = ReadDb.ReadDb.use((readDb) =>
  readDb.read(
    SqlClient.SqlClient.use((sql) => sql`SELECT id FROM build`).pipe(
      Rows.all(Schema.Struct({ id: Ids.BuildId })),
    ),
  ),
).pipe(
  Effect.map(Arr.map((row) => row.id)),
  Effect.orElseSucceed((): ReadonlyArray<Ids.BuildId> => []),
);

const CREATE_LANDS = Duration.seconds(2);

/**
 * Every container, network, volume and built image the installation made, gone: a lab leaves the
 * engine as it found it.
 */
export const teardown = Effect.fn("Lab.teardown")(function* (
  installation: string,
  built: ReadonlyArray<Ids.BuildId>,
) {
  const filter = ["--filter", `label=${Label.installation}=${installation}`];
  const ids = (args: ReadonlyArray<string>) =>
    Effect.map(docker([...args, "--quiet", ...filter]), (listed) =>
      Arr.filter(Str.split(listed, "\n"), Str.isNonEmpty),
    );
  const removeContainers = Effect.gen(function* () {
    const containers = yield* ids(["ps", "--all"]);
    if (containers.length > 0) yield* docker(["rm", "--force", "--volumes", ...containers]);
  });
  yield* removeContainers;
  // A create the node sent and was interrupted out of (a health probe's) still lands after the
  // first pass, with no node left to sweep it: once more, after the engine has answered it.
  yield* Effect.sleep(CREATE_LANDS);
  yield* removeContainers;
  // A tag a build never pushed is refused alone: every other still goes.
  if (built.length > 0) yield* dockerRun(["image", "rm", ...Arr.map(built, BuildKit.imageTag)]);
  const networks = yield* ids(["network", "ls"]);
  if (networks.length > 0) yield* docker(["network", "rm", ...networks]);
  const volumes = yield* ids(["volume", "ls"]);
  if (volumes.length > 0) yield* docker(["volume", "rm", "--force", ...volumes]);
});

/**
 * Where a node keeps everything, to boot again from after its process died: its own directories
 * and SQLite store under `root` and `store`, kept past the lab. `cgroupRoot` is where it reads
 * cgroups, `/sys/fs/cgroup` unless a lab blocks those reads.
 */
export interface Persisted {
  readonly root: string;
  readonly store: string;
  readonly cgroupRoot?: string;
  /** Leaves the engine objects in place when this boot ends well, as a node restart does. */
  readonly keep?: boolean;
}

/** What a lab changes about the node beyond its directories. */
export interface Overrides {
  /** Where alloco's Caddy client connects, when the lab puts something in front of the socket. */
  readonly caddyClientSocket?: string;
  /** How long a soft-quota disk usage walk stays cached, shortened by the soft-cap labs. */
  readonly diskUsageMaxAgeMs?: number;
  /** An image built from alloco's, for a lab whose git fetches must trust its own CA. */
  readonly workerImage?: string;
  /**
   * The node probes a public IPv6 address, as one on the internet does: its project networks get
   * IPv6 and published ports are also published on IPv6. The lab's own host has none.
   */
  readonly publicIpv6?: boolean;
}

const PUBLIC_IPV6: Ipv6Probe = { addresses: ["2001:db8::1"], defaultRoute: true };

/** `host` as a node with public IPv6 probes itself; everything else as it is. */
const withPublicIpv6 = <E, R>(host: Layer.Layer<Host.Host, E, R>) =>
  Layer.effect(
    Host.Host,
    Effect.map(Host.Host, (found): HostShape => ({
      ...found,
      probeIpv6: Effect.succeed(PUBLIC_IPV6),
      probeNode: (options) =>
        Effect.map(found.probeNode(options), (probe) => ({ ...probe, ipv6: PUBLIC_IPV6 })),
    })),
  ).pipe(Layer.provide(host));

const POOL_STRIDE = 8;
const leasedPools = new Set<number>();

/**
 * Gives each Vitest worker and concurrent `Lab.live` run a disjoint /16 IPv4 pool (and companion
 * ULA IPv6 /48) so parallel labs sharing an engine never collide. Released after teardown.
 */
const workerPool = Effect.acquireRelease(
  Effect.flatMap(Config.Int("VITEST_POOL_ID").pipe(Config.withDefault(1)), (id) => {
    const base = AddressPool.DEFAULT.b + (id - 1) * POOL_STRIDE;
    const free = Arr.findFirst(Arr.range(base, base + POOL_STRIDE - 1), (b) => !leasedPools.has(b));
    // A ninth concurrent lab would take the next worker's first pool.
    if (free._tag === "None") return Effect.die(`more than ${POOL_STRIDE} labs in worker ${id}`);
    leasedPools.add(free.value);
    return Effect.succeed<AddressPool.Pool>({ a: AddressPool.DEFAULT.a, b: free.value });
  }),
  (pool) =>
    Effect.sync(() => {
      leasedPools.delete(pool.b);
    }),
);

/**
 * The production assembly over the live engine, host and gateway, its background work started,
 * for the length of `test`. Caddy is the managed gateway container, with DNS answered here: every
 * name points at loopback. Scratch directories unless `persisted` names where they are.
 */
export const live = Effect.fn("Lab.live")(function* <A, E, R>(
  test: (dirs: NodeDirs) => Effect.Effect<A, E, R>,
  persisted?: Persisted,
  overrides: Overrides = {},
) {
  const { socket, caddyImage, builderImage } = yield* settings;
  const addressPool = yield* workerPool;
  const worker = overrides.workerImage ?? (yield* workerImage);
  const caddy = yield* imageId(caddyImage);
  const root = persisted?.root ?? (yield* scratch("node-"));
  const fs = yield* FileSystem.FileSystem;
  // In memory, as `alloco install` keeps it: /dev/shm is the tmpfs this engine also sees.
  const managedDir = `/dev/shm/alloco-lab-${Crypto.sha256Hex(root)}`;
  yield* Effect.addFinalizer((exit) =>
    persisted?.keep === true && Exit.isSuccess(exit)
      ? Effect.void
      : fs.remove(managedDir, { recursive: true, force: true }).pipe(Effect.orDie),
  );
  // The installer makes these; the node refuses to guess at a missing parent.
  yield* Effect.forEach(
    [`${root}/volumes`, managedDir, `${root}/backups`],
    (path) => fs.makeDirectory(path, { recursive: true }),
    { concurrency: 1, discard: true },
  );
  const store = persisted?.store ?? (yield* TestStore.dataDir);
  const dirs: NodeDirs = {
    root,
    adminSocket: `${root}/gateway/admin.sock`,
    logDir: `${root}/logs`,
    overlayFile: `${store}/gateway-overlay.json`,
  };
  const stored = TestNode.storeOf(store);
  const engine = Layer.unwrap(
    Effect.gen(function* () {
      const installation = yield* ReadDb.installationId;
      const readDb = yield* ReadDb.ReadDb;
      yield* Effect.addFinalizer((exit) =>
        persisted?.keep === true && Exit.isSuccess(exit)
          ? Effect.void
          : Effect.ignore(
              Effect.flatMap(Effect.provideService(builds, ReadDb.ReadDb, readDb), (built) =>
                teardown(installation, built),
              ),
            ),
      );
      return WorkerRunner.layer.pipe(
        Layer.provideMerge(Engine.layer({ installation, socketPath: socket })),
      );
    }),
  ).pipe(Layer.provide(stored));
  const publicHttp = Layer.fresh(NodeHttpClient.layerNodeHttp);
  // As `Boot.ts` reads it: through the host's own reader, from the node's data directory.
  const synced = Layer.unwrap(
    Effect.map(Effect.service(Host.Host), (host) =>
      GatewayLayer.layer({
        adminSocket: dirs.adminSocket,
        panelPort: PANEL_PORT,
        proxyToken: Redacted.make(PROXY_TOKEN),
        accessLog: `${dirs.logDir}/access.log`,
        cloudflareEvery: null,
        readOverlay: CaddySync.overlayIn(host.readFile, store),
      }),
    ),
  ).pipe(Layer.provide(Host.layer()));
  const gateway = synced.pipe(
    Layer.provideMerge(
      Caddy.layer({
        socketPath: overrides.caddyClientSocket ?? dirs.adminSocket,
        tlsLog: `${dirs.logDir}/tls.log`,
      }),
    ),
    Layer.provideMerge(Cloudflare.layer().pipe(Layer.provide(publicHttp))),
    Layer.provideMerge(NodeIdentity.layer({ name: "lab", addresses: ["127.0.0.1"] })),
    Layer.provideMerge(
      DnsCheck.layer({
        nodeAddresses: ["127.0.0.1"],
        connect: () => ({
          resolve4: () => Promise.resolve(["127.0.0.1"]),
          resolve6: () => Promise.resolve([]),
          resolveTxt: (name) => Promise.resolve(txtRecords.get(name) ?? []),
          resolveNs: () => Promise.resolve([]),
          resolveCname: () => Promise.resolve([]),
        }),
      }),
    ),
  );
  const domain = Assembly.buildDomain(
    {
      volumesDir: `${root}/volumes`,
      managedDir,
      cgroupRoot: persisted?.cgroupRoot ?? "/sys/fs/cgroup",
      usernsRemapOffset: 0,
      backupsDir: `${root}/backups`,
      consoleDir: `${root}/console`,
      workerImage: worker,
      addressPool,
      passwordHash: CHEAP_PASSWORD_HASH,
      gateway: { image: caddy, adminSocket: dirs.adminSocket, logDir: dirs.logDir },
    },
    {
      engine,
      host: (overrides.publicIpv6 === true ? withPublicIpv6 : identity)(
        Host.layer(
          overrides.diskUsageMaxAgeMs === undefined
            ? undefined
            : { diskUsageMaxAgeMs: overrides.diskUsageMaxAgeMs },
        ),
      ),
      gateway,
      httpClient: publicHttp,
      cloudflareDns: FakeCloudflareDns.layer(),
      buildKit: BuildKit.layer({
        builderImage,
      }),
      selfContainers: FakeSelfContainers.layer,
      releases: TestSystem.releaseFeed(TestSystem.RELEASE),
      discord: FakeDiscord.client.pipe(Layer.provide(FakeDiscord.layer)),
    },
  );
  const node = Assembly.background.pipe(
    Layer.provideMerge(domain),
    Layer.provideMerge(NodeSettings.defaults),
    Layer.provideMerge(stored),
    Layer.provideMerge(logged),
  );
  return yield* test(dirs).pipe(TestStore.boot(node));
});

/** A recipe whose server echoes every console line back, as `echo:<line>`. */
const echoRecipe = (image: string, managedTarget: string) => `
slug: echo
name: Echo
runtime:
  image: ${image}
  user: { uid: 1000, gid: 1000 }
  cmd: ["sh", "-c", "while IFS= read -r line; do printf 'echo:%s\\\\n' \\"$line\\"; done"]
  workingDir: /data
  console: true
  stopGraceSeconds: 1
volumes:
  - name: world
    target: /data
variables:
  RCON_PASSWORD: { secret: true, required: true }
managedFiles:
  - target: ${managedTarget}
    content: "eula=true"
install:
  - name: Install
    shell: { script: "printf installed > installed.txt" }
`;

export interface Scene extends TestNode.Node {
  /** `toolsImage` by id: the echo recipe runs it as `served` from the lab's registry. */
  readonly tools: string;
  readonly worker: string;
}

/**
 * Bootstrap → login → project → a uid-1000 volume prepared for mounting → the echo recipe, its
 * managed file at `managedTarget`, all over `/v1` and the real helpers.
 */
export const setUp = Effect.fn("Lab.setUp")(function* (managedTarget: string) {
  const tools = yield* toolsImage;
  const worker = yield* workerImage;
  const signed = yield* TestNode.signedIn("labs");
  const volume = yield* TestNode.volumeIn(signed, signed.project.id, "world", worker);
  const runtime = yield* served(tools, "alloco-lab/tools");
  const yaml = echoRecipe(runtime, managedTarget);
  const revision = yield* TestNode.recipeOf(signed, { slug: "echo", name: "Echo", yaml });
  const scene: Scene = { ...signed, volume, revision, tools, worker };
  return scene;
});

/** The echo game on the scene's volume, `RCON_PASSWORD` sealed, started: one create's body. */
export const echoGame = (scene: Scene) => ({
  name: "echo",
  kind: "game",
  recipeRevisionId: scene.revision,
  mounts: [{ volumeId: scene.volume.id, target: "/data" }],
  variables: [{ key: "RCON_PASSWORD", kind: "secret", value: "lab-secret-123" }],
  start: true,
});

/** Creates a server in the scene's project as one request and waits for its operation. */
export const created = (scene: Scene, json: unknown) => TestNode.created(scene, json);

/** Where the scene's volume lives on the host, and how far its preparation got. */
export const allocationOf = Effect.fn("Lab.allocationOf")(function* (scene: Scene) {
  const readDb = yield* ReadDb.ReadDb;
  const record = yield* readDb.read(VolumeRows.fetchVolume(scene.volume.id));
  if (record.allocation === null) return yield* Effect.die("the volume holds no allocation");
  return record.allocation;
});

export const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

interface Answer {
  readonly status: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

const collect = (
  response: NodeHttp.IncomingMessage,
  resume: (effect: Effect.Effect<Answer, Error>) => void,
) => {
  let body = "";
  response.setEncoding("utf8");
  response.on("data", (chunk: string) => {
    body += chunk;
  });
  response.on("end", () =>
    resume(Effect.succeed({ status: response.statusCode ?? 0, headers: response.headers, body })),
  );
  response.on("error", (error) => resume(Effect.fail(error)));
};

/** Reaches Caddy on the host's 443 as a client on the internet does: SNI and `Host` name `hostname`. */
const throughCaddy = (
  hostname: string,
  path: string,
  headers: Readonly<Record<string, string>>,
): NodeHttps.RequestOptions => ({
  hostname: "127.0.0.1",
  port: 443,
  servername: hostname,
  path,
  rejectUnauthorized: false,
  headers: { host: hostname, ...headers },
});

/** `GET https://<hostname><path>` through Caddy on the host's 443, as a client on the internet asks. */
export const httpsGet = (
  hostname: string,
  headers: Readonly<Record<string, string>> = {},
  path = "/",
) =>
  Effect.callback<Answer, Error>((resume) => {
    const request = NodeHttps.get(throughCaddy(hostname, path, headers), (response) =>
      collect(response, resume),
    );
    request.on("error", (error) => resume(Effect.fail(error)));
  });

export interface Streaming {
  readonly status: number;
  /** Everything the body said so far. */
  readonly text: () => string;
  /** Why the body stopped, once it did. */
  readonly ended: () => string | undefined;
}

/**
 * `GET https://<hostname><path>` through Caddy, its body read as it arrives (an SSE stream) until
 * the scope closes, which drops the connection.
 */
export const httpsStream = (
  hostname: string,
  path: string,
  headers: Readonly<Record<string, string>> = {},
) =>
  Effect.acquireRelease(
    Effect.callback<
      { readonly request: NodeHttp.ClientRequest; readonly streaming: Streaming },
      Error
    >((resume) => {
      let text = "";
      let ended: string | undefined;
      const stop = (why: string) => {
        ended ??= why;
      };
      const request = NodeHttps.get(throughCaddy(hostname, path, headers), (response) => {
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          text += chunk;
        });
        response.on("end", () => stop("ended"));
        response.on("error", (error) => stop(error.message));
        response.on("close", () => stop("closed"));
        const streaming: Streaming = {
          status: response.statusCode ?? 0,
          text: () => text,
          ended: () => ended,
        };
        resume(Effect.succeed({ request, streaming }));
      });
      request.on("error", (error) => {
        stop(error.message);
        resume(Effect.fail(error));
      });
    }),
    ({ request }) => Effect.sync(() => request.destroy()),
  ).pipe(Effect.map(({ streaming }) => streaming));

/** Stands in for the panel on its loopback port: answers every request with its headers, `name: value` a line. */
export const panelStandIn = Effect.acquireRelease(
  Effect.callback<NodeHttp.Server>((resume) => {
    const server = NodeHttp.createServer((request, response) => {
      const lines = Arr.map(
        Object.entries(request.headers),
        ([name, value]) => `${name}: ${String(value)}`,
      );
      response.end(Arr.join(lines, "\n"));
    });
    server.listen(PANEL_PORT, "127.0.0.1", () => resume(Effect.succeed(server)));
  }),
  (server) =>
    Effect.callback<void>((resume) => {
      server.closeAllConnections();
      server.close(() => resume(Effect.void));
    }),
);

/**
 * The node's own router on the panel's loopback port, as `Boot.ts` serves it, WebSockets and
 * all: what Caddy proxies the panel hostname to. Closed with the scope.
 */
export const panelServer = Layer.build(
  HttpRouter.serve(Assembly.buildRouter({ port: PANEL_PORT, origins: [] }), Router.SERVE).pipe(
    Layer.provide(
      NodeHttpServer.layer(NodeHttp.createServer, {
        host: "127.0.0.1",
        port: PANEL_PORT,
        websocket: WebSocketTransport.serverOptions,
      }),
    ),
  ),
);

/** Every container labelled `label` (`key=value`) gone, whatever it is named by now. */
export const removeLabelled = Effect.fn("Lab.removeLabelled")(function* (label: string) {
  const listed = yield* docker(["ps", "--all", "--quiet", "--filter", `label=${label}`]);
  const ids = Arr.filter(Str.split(listed, "\n"), Str.isNonEmpty);
  if (ids.length > 0) yield* docker(["rm", "--force", ...ids]);
});

interface Followed {
  /** The image the container was started from, as its start event named it. */
  readonly image: string;
  readonly text: string;
}

interface Logs {
  /** Follows `container`'s log from its first line, as the events do for every later start. */
  readonly follow: (container: string, image: string) => Effect.Effect<void>;
  /**
   * Once every follower has ended (stop the containers first) and its streams are drained, each
   * container's whole log by id. Dies if a follower or `docker events` failed, or one still runs.
   */
  readonly settled: Effect.Effect<ReadonlyMap<string, Followed>>;
}

interface Follower {
  readonly image: string;
  /** The latest follower's output: each one reads the log from its first line. */
  text: string;
  running: boolean;
  /** Started again while its follower still drained the stop before: follow once more after. */
  again: boolean;
}

/**
 * The logs of every container labelled `label` that starts while the scope is open, kept by id
 * after the container is gone: `docker events` names each start, and `docker logs --follow`
 * reads it, one follower per container at a time.
 */
export const containerLogs = Effect.fn("Lab.containerLogs")(function* (label: string) {
  const env = yield* dockerEnv;
  const followers = new Map<string, Follower>();
  const children = new Set<NodeChildProcess.ChildProcess>();
  const failures: Array<string> = [];
  const idle: Array<() => void> = [];
  let closing = false;
  const running = () => Arr.filter([...followers], ([, follower]) => follower.running);
  const spawn = (args: ReadonlyArray<string>) => {
    const child = NodeChildProcess.spawn("docker", args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    return child;
  };
  const followNow = (container: string, image: string) => {
    const known = followers.get(container);
    if (known?.running === true) {
      known.again = true;
      return;
    }
    const follower: Follower = { image, text: "", running: true, again: false };
    followers.set(container, follower);
    const child = spawn(["logs", "--follow", container]);
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      follower.text += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      follower.text += chunk;
    });
    // `close` comes after both streams ended: everything it printed is in `text` by then.
    child.on("close", (code, signal) => {
      children.delete(child);
      follower.running = false;
      if (!(closing && signal === "SIGKILL") && code !== 0) {
        failures.push(`docker logs --follow ${container} exited ${String(code ?? signal)}`);
      }
      if (follower.again && !closing) return followNow(container, image);
      if (running().length === 0) for (const done of idle.splice(0)) done();
    });
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const events = spawn([
        "events",
        "--filter",
        `label=${label}`,
        "--filter",
        "event=start",
        "--format",
        '{{.Actor.ID}} {{index .Actor.Attributes "image"}}',
      ]);
      let said = "";
      events.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        said += chunk;
      });
      events.on("close", (code) => {
        children.delete(events);
        if (!closing) failures.push(`docker events exited ${String(code)}: ${said}`);
      });
      let pending = "";
      events.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        const lines = Str.split(pending + chunk, "\n");
        pending = lines.pop() ?? "";
        for (const line of Arr.filter(lines, Str.isNonEmpty)) {
          const [id, image = ""] = Str.split(Str.trim(line), " ");
          followNow(id, image);
        }
      });
    }),
    () =>
      Effect.sync(() => {
        closing = true;
        for (const child of children) child.kill("SIGKILL");
      }),
  );
  const drained = Effect.callback<void>((resume) => {
    if (running().length === 0) return resume(Effect.void);
    idle.push(() => resume(Effect.void));
  }).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.die(
          `still following ${Arr.join(
            Arr.map(running(), ([id]) => id),
            ", ",
          )}`,
        ),
    }),
  );
  const logs: Logs = {
    follow: (container, image) => Effect.sync(() => followNow(container, image)),
    settled: drained.pipe(
      Effect.andThen(
        Effect.suspend(() =>
          failures.length === 0
            ? Effect.succeed(
                new Map(
                  Arr.map(
                    [...followers],
                    ([id, { image, text }]) => [id, { image, text }] as const,
                  ),
                ),
              )
            : Effect.die(Arr.join(failures, "; ")),
        ),
      ),
    ),
  };
  return logs;
});

const probeImage = build("alloco-lab/probe", PROBE_DOCKERFILE);

/** What `python3 -I - args…` prints, given `program` on standard input, from a probe on `network`. */
const probed = Effect.fn("Lab.probed")(function* (
  network: string,
  program: string,
  args: ReadonlyArray<string>,
) {
  const image = yield* probeImage;
  return yield* docker(
    ["run", "--rm", "-i", "--network", network, image, "python3", "-I", "-", ...args],
    program,
  );
});

/**
 * What `python3 -I - args…` prints, given `program` on standard input, from a probe sharing the
 * network of `container`: a client that reaches a server's private ports on 127.0.0.1.
 */
export const besideServer = (
  container: string,
  program: string,
  args: ReadonlyArray<string> = [],
) => probed(`container:${container}`, program, args);

/**
 * Reaches `host`:`port` as a player does: over TCP, whether a connection is held or answered,
 * or cut (`reset`, `closed`) the way Docker's proxy cuts one it cannot pass on; over UDP, whether
 * the datagram in hex is answered.
 */
const REACH = String.raw`
import socket, sys
host, port, protocol, payload = sys.argv[1], int(sys.argv[2]), sys.argv[3], bytes.fromhex(sys.argv[4])
family = socket.AF_INET6 if ":" in host else socket.AF_INET
if protocol == "tcp":
    sock = socket.socket(family, socket.SOCK_STREAM)
    sock.settimeout(5)
    try:
        sock.connect((host, port))
    except OSError as error:
        print("refused", type(error).__name__)
        sys.exit()
    sock.settimeout(2)
    try:
        print("answered" if sock.recv(1) else "closed")
    except socket.timeout:
        print("open")
    except OSError as error:
        print("reset", type(error).__name__)
else:
    sock = socket.socket(family, socket.SOCK_DGRAM)
    sock.settimeout(1.5)
    for _ in range(4):
        try:
            sock.sendto(payload, (host, port))
            sock.recvfrom(65535)
            print("answered")
            break
        except socket.timeout:
            continue
        except OSError as error:
            print("refused", type(error).__name__)
            break
    else:
        print("silent")
`;

/**
 * What `REACH` finds at `host`:`port`: from the host's network, as a player arriving from outside,
 * or from inside `container`'s own network when named.
 */
export const reach = (
  host: string,
  port: number,
  protocol: "tcp" | "udp",
  payload: string,
  container?: string,
) =>
  probed(container === undefined ? "host" : `container:${container}`, REACH, [
    host,
    String(port),
    protocol,
    payload,
  ]);

/**
 * What `python3 -I - args…` prints from a probe on the host's network: a client that reaches the
 * ports the node publishes, on 127.0.0.1 and [::1], as players arriving from outside do.
 */
export const fromOutside = (program: string, args: ReadonlyArray<string> = []) =>
  probed("host", program, args);

/**
 * The probe server, `python3 -c PROGRAM <name> <mode>`. `serve` greets every TCP connection on
 * 8080 with `hello from <name>` and answers console lines, one line back each: `ping`,
 * `fill <path> <bytes>` (1 MiB writes until done or refused, then fsync), `rm <path>`,
 * `connect <host> <port>` and `setproj <path>` (moves `path` to quota project 0). `stubborn`
 * serves too but ignores SIGTERM, its stop grace 30 s. `hog` allocates and touches 8 MiB at a
 * time until the kernel stops it.
 */
const PROBE_PROGRAM = `
import errno, fcntl, os, signal, socket, struct, sys, threading
name, mode = sys.argv[1], sys.argv[2]
if mode == "stubborn": signal.signal(signal.SIGTERM, signal.SIG_IGN)
def say(line):
    sys.stdout.write(line + "\\n")
    sys.stdout.flush()
def err(e):
    if isinstance(e, socket.gaierror): return "gaierror"
    if isinstance(e, OSError) and e.errno: return errno.errorcode.get(e.errno, str(e.errno))
    return type(e).__name__
if mode == "hog":
    say("hogging")
    held = []
    while True: held.append(b"x" * (8 << 20))
def serve():
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("0.0.0.0", 8080))
    listener.listen(16)
    while True:
        conn, _ = listener.accept()
        try: conn.sendall(("hello from " + name + "\\n").encode())
        except OSError: pass
        finally: conn.close()
threading.Thread(target=serve, daemon=True).start()
def fill(path, most):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
    chunk, total, outcome = b"\\1" * (1 << 20), 0, "ok"
    try:
        while total < most: total += os.write(fd, chunk[: min(len(chunk), most - total)])
    except OSError as e: outcome = err(e)
    try: os.fsync(fd)
    except OSError as e: outcome = err(e) if outcome == "ok" else outcome
    os.close(fd)
    return total, outcome
def setproj(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        attr = bytearray(28)
        fcntl.ioctl(fd, 0x801C581F, attr)
        struct.pack_into("I", attr, 12, 0)
        fcntl.ioctl(fd, 0x401C5820, bytes(attr))
        return "ok"
    except OSError as e: return err(e)
    finally: os.close(fd)
say("ready " + name)
for raw in sys.stdin:
    words = raw.split()
    if not words: continue
    try:
        if words[0] == "ping": say("pong " + name)
        elif words[0] == "fill":
            total, outcome = fill(words[1], int(words[2]))
            say("filled %s %d %s" % (words[1], total, outcome))
        elif words[0] == "rm":
            os.remove(words[1])
            say("removed " + words[1])
        elif words[0] == "connect":
            try:
                with socket.create_connection((words[1], int(words[2])), timeout=3) as conn:
                    conn.settimeout(3)
                    greeting = conn.recv(128).decode().strip().replace(" ", "_")
                say("connect %s %s ok %s" % (words[1], words[2], greeting))
            except Exception as e: say("connect %s %s fail %s" % (words[1], words[2], err(e)))
        elif words[0] == "setproj": say("setproj " + setproj(words[1]))
        else: say("unknown " + words[0])
    except Exception as e: say("error %s %s" % (words[0], err(e)))
`;

type ProbeMode = "serve" | "stubborn" | "hog";

/** A recipe running the probe server as uid 1000 with a console, its one volume on `/data`. */
const probeRecipe = Effect.fn("Lab.probeRecipe")(function* (
  image: string,
  slug: string,
  mode: ProbeMode,
  ipv4Only: boolean,
) {
  // A JSON array is a YAML flow sequence: the program needs no YAML escaping of its own.
  const cmd = yield* encodeJson(["python3", "-u", "-c", PROBE_PROGRAM, slug, mode]);
  return `
slug: ${slug}
name: ${slug}
runtime:
  image: ${image}
  user: { uid: 1000, gid: 1000 }
  cmd: ${cmd}
  workingDir: /data
  console: true
  stopGraceSeconds: ${mode === "stubborn" ? 30 : 1}
  ipv4Only: ${ipv4Only}
volumes:
  - name: data
    target: /data
install: []
`;
});

export interface ProbeServer {
  readonly unitId: Ids.UnitId;
  readonly name: string;
  readonly bridgeIp: string;
  /** Its server container, by id: Docker keeps the id across the container's runs. */
  readonly container: string;
}

export interface ProbeOptions {
  readonly name: string;
  /** The scene's project unless named. */
  readonly projectId?: Ids.ProjectId;
  readonly mode?: ProbeMode;
  readonly limits?: Catalog.UnitLimits;
  /** A volume of its project on `/data`; a new 64 MiB one without. */
  readonly volumeId?: Ids.VolumeId;
  readonly ports?: ReadonlyArray<{
    readonly containerPort: number;
    readonly protocol: "tcp" | "udp";
    readonly hostPort?: number;
  }>;
  readonly startsAfter?: ReadonlyArray<Ids.UnitId>;
  /** Started by its plan unless `false`. */
  readonly start?: boolean;
  /** Its recipe's `runtime.ipv4Only`; it listens on IPv4 only either way. */
  readonly ipv4Only?: boolean;
}

/** The unit as `GET /v1/units/:id` shows it. */
export const unitNow = (scene: Pick<TestNode.Node, "send" | "cookie">, unitId: Ids.UnitId) =>
  scene.send(`/v1/units/${unitId}`, { cookie: scene.cookie }).pipe(
    Effect.flatMap((sent) => as(Catalog.UnitSnapshot)(sent.json)),
    Effect.map((snapshot) => snapshot.unit),
  );

/** The unit's runs as `GET /v1/units/:id/runs` lists them, oldest first. */
export const runsOf = (scene: Pick<TestNode.Node, "send" | "cookie">, unitId: Ids.UnitId) =>
  scene.send(`/v1/units/${unitId}/runs`, { cookie: scene.cookie }).pipe(
    Effect.flatMap((sent) => as(Runtime.UnitRunList)(sent.json)),
    Effect.map((list) => Arr.reverse(list.runs)),
  );

/** The id of the unit's server container. */
export const serverOf = Effect.fn("Lab.serverOf")(function* (unitId: Ids.UnitId) {
  const engine = yield* Engine.Engine;
  const [server] = yield* engine.listContainers({ [Label.unit]: unitId, [Label.kind]: "server" });
  if (server === undefined) return yield* Effect.die(`the unit ${unitId} has no server container`);
  return server.id;
});

/** A probe server made by one plan over `/v1`, on its own recipe. */
export const probeServer = Effect.fn("Lab.probeServer")(function* (
  scene: TestNode.Node,
  options: ProbeOptions,
) {
  const image = yield* Effect.flatMap(probeImage, (id) => served(id, "alloco-lab/probe"));
  const revision = yield* TestNode.recipeOf(scene, {
    slug: options.name,
    name: options.name,
    yaml: yield* probeRecipe(
      image,
      options.name,
      options.mode ?? "serve",
      options.ipv4Only ?? false,
    ),
  });
  const unit = yield* TestNode.created(
    scene,
    {
      name: options.name,
      kind: "game",
      recipeRevisionId: revision,
      ...(options.limits === undefined ? {} : { limits: options.limits }),
      ...(options.ports === undefined ? {} : { ports: options.ports }),
      ...(options.startsAfter === undefined ? {} : { startsAfter: options.startsAfter }),
      mounts: [
        options.volumeId === undefined
          ? { create: { name: `${options.name}-data`, capBytes: 64 * MiB }, target: "/data" }
          : { volumeId: options.volumeId, target: "/data" },
      ],
      start: options.start ?? true,
    },
    options.projectId ?? scene.project.id,
  );
  const container = options.start === false ? "" : yield* serverOf(unit.id);
  const server: ProbeServer = {
    unitId: unit.id,
    name: options.name,
    bridgeIp: unit.bridgeIp,
    container,
  };
  return server;
});

/** Sends `line` to the unit's console and the first line back containing `answer`. */
export const ask = Effect.fn("Lab.ask")(function* (
  unitId: Ids.UnitId,
  line: string,
  answer: string,
) {
  const broker = yield* ConsoleBroker;
  const attached = yield* broker.awaitAttached(unitId, 20_000);
  assert.isTrue(attached, `the console of ${unitId} attached`);
  const sent = yield* broker.write(unitId, line);
  const said = yield* broker.waitForLine(unitId, answer, { afterSeq: sent, timeoutMs: 30_000 });
  return said.text;
});
