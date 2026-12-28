// oxlint-disable-next-line effecttsgo/node-builtin-import -- Caddy's admin socket, a panel stand-in and the node's own server, outside the node's own clients.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a client reaching Caddy as the internet does: SNI, its test issuer, any Host.
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";

import { Catalog, Ids, Runtime } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { logAt, Logger } from "@alloco/core/observability/Logger.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import * as Engine from "@alloco/runtime/engine/Engine.ts";
import type { EngineFailure } from "@alloco/runtime/engine/EngineErrors.ts";
import { ContainerId, type EngineEvent } from "@alloco/runtime/engine/EngineTypes.ts";
import * as FakeSelfContainers from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as EngineLive from "@alloco/runtime/engine/LiveEngine.ts";
import { NodeArchitecture } from "@alloco/runtime/host/Architecture.ts";
import * as Host from "@alloco/runtime/host/Host.ts";
import type { HostShape, Ipv6Probe } from "@alloco/runtime/host/HostResults.ts";
import * as WorkerRunner from "@alloco/runtime/worker/WorkerRunner.ts";
import { CHEAP_PASSWORD_HASH } from "@alloco/server/access/TestAccess.ts";
import * as Router from "@alloco/server/api/Router.ts";
import { as } from "@alloco/server/api/TestHttp.ts";
import * as WebSocketTransport from "@alloco/server/api/WebSocketTransport.ts";
import * as Assembly from "@alloco/server/app/Assembly.ts";
import * as BuildKit from "@alloco/server/builds/BuildKit.ts";
import * as ServerSecrets from "@alloco/server/catalog/UnitSecrets.ts";
import * as Caddy from "@alloco/server/domains/Caddy.ts";
import * as CaddySync from "@alloco/server/domains/CaddySync.ts";
import * as CloudflareIps from "@alloco/server/domains/CloudflareIps.ts";
import * as DnsCheck from "@alloco/server/domains/DnsCheck.ts";
import * as DomainsLayer from "@alloco/server/domains/DomainsLayer.ts";
import * as FakeCloudflareDns from "@alloco/server/domains/FakeCloudflareDns.ts";
import * as GatewayPorts from "@alloco/server/domains/GatewayPorts.ts";
import * as NodeIdentity from "@alloco/server/domains/NodeIdentity.ts";
import * as VolumeQuota from "@alloco/server/storage/VolumeQuota.ts";
import * as VolumeRows from "@alloco/server/storage/VolumeRows.ts";
import { CommitCoordinator } from "@alloco/server/store/Commit.ts";
import * as ReadDb from "@alloco/server/store/ReadDb.ts";
import { ReadSql } from "@alloco/server/store/ReadSql.ts";
import * as Rows from "@alloco/server/store/Rows.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import * as FakeDiscord from "@alloco/server/system/discord/FakeDiscord.ts";
import * as NodeEngine from "@alloco/server/system/NodeEngine.ts";
import * as NodeSettings from "@alloco/server/system/NodeSettings.ts";
import * as TestSystem from "@alloco/server/system/TestSystem.ts";
import { EngineWatcher } from "@alloco/server/units/EngineWatcher.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { identity } from "effect/Function";
import { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import * as EffectLogger from "effect/Logger";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import * as TestNode from "#TestNode.ts";

import {
  ALPINE,
  buildctlArgs,
  LAB_DEFAULTS,
  labImageTag,
  PROBE_DOCKERFILE,
  REGISTRY_IMAGE,
  TOOLS_DOCKERFILE,
} from "./CheckoutImages.ts";
import * as LabPlace from "./LabPlace.ts";

const MiB = 1024 * 1024;

export const platform = Layer.merge(TestStore.platform, BunServices.layer);

export const settings = Config.all({
  dir: Config.String("ALLOCO_LAB_DIR").pipe(Config.withDefault("/srv/alloco/lab")),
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

export const hostRun = Effect.fn("Lab.hostRun")(
  function* (command: string, args: ReadonlyArray<string>, input = "") {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(command, args, {
        env: { CONTAINERD_NAMESPACE: "alloco" },
        extendEnv: true,
        stdin: Stream.encodeText(Stream.make(input)),
        killSignal: "SIGKILL",
      }),
    );
    const text = (output: typeof child.stdout) => Stream.mkString(Stream.decodeText(output));
    const [stdout, stderr, code] = yield* Effect.all(
      [text(child.stdout), text(child.stderr), child.exitCode],
      { concurrency: 3 },
    );
    const ran: Ran = { code, output: `${stdout}${stderr}` };
    return ran;
  },
  Effect.scoped,
  Effect.catch((error) => Effect.succeed({ code: 1, output: error.message })),
);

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

const ctrRun = (args: ReadonlyArray<string>, input?: string) => hostRun("ctr", args, input);

export const ctr = (args: ReadonlyArray<string>, input?: string) => host("ctr", args, input);

const inContainer = (container: string, args: ReadonlyArray<string>) => [
  "tasks",
  "exec",
  `--exec-id=lab-${Crypto.randomHex(8)}`,
  container,
  ...args,
];

export const exec = (container: string, args: ReadonlyArray<string>) =>
  Effect.suspend(() => ctr(inContainer(container, args)));

export const execRun = (container: string, args: ReadonlyArray<string>) =>
  Effect.suspend(() => ctrRun(inContainer(container, args)));

interface ByHand {
  readonly name: string;
  readonly image: string;
  /** Without one, the container has a network of its own, with loopback only. */
  readonly network?: ReadonlyArray<string>;
  readonly user?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly mounts?: ReadonlyArray<{ readonly source: string; readonly target: string }>;
  readonly options?: ReadonlyArray<string>;
}

const runArgs = ({ name, image, network, user, env, mounts, options }: ByHand) => [
  ...(network ?? []),
  ...(user === undefined ? [] : [`--user=${user}`]),
  ...Object.entries(env ?? {}).map(([key, value]) => `--env=${key}=${value}`),
  ...(mounts ?? []).map(
    ({ source, target }) => `--mount=type=bind,src=${source},dst=${target},options=rbind:rw`,
  ),
  ...(options ?? []),
  familiar(image),
  name,
];

/** What `args…` prints in a container of its own, which alloco does not know. */
export const once = Effect.fn("Lab.once")(function* (
  container: Omit<ByHand, "name">,
  args: ReadonlyArray<string>,
) {
  const name = `lab-once-${Crypto.randomHex(8)}`;
  yield* imageId(container.image);
  return yield* ctr(["run", "--rm", ...runArgs({ ...container, name }), ...args]);
});

/** Removes a container that `ctr` made or alloco lost, whatever state it is in. */
export const removeByHand = Effect.fn("Lab.removeByHand")(function* (container: string) {
  yield* ctrRun(["tasks", "rm", "--force", container]);
  yield* ctrRun(["containers", "rm", container]);
});

/** A container someone started with `ctr`, for the scope. */
export const byHand = Effect.fn("Lab.byHand")(function* (
  container: ByHand,
  args: ReadonlyArray<string>,
) {
  yield* imageId(container.image);
  yield* Effect.acquireRelease(
    ctr(["run", "--detach", "--null-io", ...runArgs(container), ...args]),
    () => removeByHand(container.name),
  );
});

/** Whether containerd runs a process for `container`. */
export const runs = Effect.fn("Lab.runs")(function* (container: string) {
  const { output } = yield* ctrRun(["tasks", "ls"]);
  return Str.split(output, "\n").some(
    (line) => line.startsWith(`${container} `) && line.includes("RUNNING"),
  );
});

/** Everything the engine kept of `container`'s output. */
export const logsOf = Effect.fn("Lab.logsOf")(function* (container: string) {
  const engine = yield* Engine.Engine;
  const decoder = new TextDecoder();
  const chunks = yield* Stream.runCollect(engine.logs(ContainerId.make(container)));
  return Arr.join(
    Arr.map(chunks, ({ chunk }) => decoder.decode(chunk)),
    "",
  );
});

/** Freezes `container` from outside alloco. */
export const pause = (container: string) => ctr(["tasks", "pause", container]);

/** Ends `container`'s process from outside alloco, as `kill` on the host does. */
export const kill = (container: string) => ctr(["tasks", "kill", "--signal=SIGKILL", container]);

const familiar = (ref: string) => {
  const [host = ""] = ref.split("/");
  const local = ref.includes("/") && (/[.:]/u.test(host) || host === "localhost");
  return local ? ref : `docker.io/${ref.includes("/") ? "" : "library/"}${ref}`;
};

const storedId = Effect.fnUntraced(function* (ref: string) {
  const listed = yield* ctr(["images", "ls", `name==${familiar(ref)}`]);
  return Option.fromNullishOr(/sha256:[0-9a-f]{64}/u.exec(listed)?.[0]);
});

/** The id `ref` names on the engine, pulled first when the engine lacks it. */
export const imageId = Effect.fn("Lab.imageId")(function* (ref: string) {
  if (Str.startsWith("sha256:")(ref)) return ref;
  const found = yield* storedId(ref);
  if (Option.isSome(found)) return found.value;
  yield* ctr(["images", "pull", "--hosts-dir", "/etc/containerd/certs.d", familiar(ref)]);
  return yield* Effect.flatMap(storedId(ref), Effect.fromOption);
});

/** The image `dockerfile` builds, tagged by its hash and built only when no such tag exists yet. */
export const build = Effect.fn("Lab.build")(function* (name: string, dockerfile: string) {
  const tag = labImageTag(name, dockerfile);
  const stored = yield* storedId(tag);
  if (Option.isNone(stored)) {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-lab-build-" });
    yield* fs.writeFileString(`${dir}/Dockerfile`, dockerfile);
    const args = { image: tag, context: dir, dockerfiles: dir, filename: "Dockerfile" };
    yield* host("buildctl", buildctlArgs(args));
  }
  return yield* imageId(tag);
}, Effect.scoped);

export const TOOLS_TAG = labImageTag("alloco-lab/tools", TOOLS_DOCKERFILE);

/** A name of the image, which `ctr run` and `FROM` need. */
export const imageName = Effect.fn("Lab.imageName")(function* (id: string) {
  const names = yield* ctr(["images", "ls", "-q", `target.digest==${id}`]);
  const [name] = Str.split(names, "\n");
  if (name === "") return yield* Effect.die(`the engine has no image ${id}`);
  return name;
});

export const removeImage = Effect.fn("Lab.removeImage")(function* (id: string) {
  const names = yield* ctr(["images", "ls", "-q", `target.digest==${id}`]);
  yield* ctrRun(["images", "rm", ...Arr.filter(Str.split(names, "\n"), Str.isNonEmpty)]);
});

export const toolsImage = Effect.gen(function* () {
  const { toolsImage: given } = yield* settings;
  if (given._tag === "Some") return yield* imageId(given.value);
  return yield* build("alloco-lab/tools", TOOLS_DOCKERFILE);
});

/** The registry on the lab's engine that its servers pull their images from. */
const LAB_REGISTRY = { container: "alloco-lab-registry", address: "localhost:5000" } as const;

const registryUp = Effect.gen(function* () {
  const { container, address } = LAB_REGISTRY;
  const image = familiar(REGISTRY_IMAGE);
  yield* imageId(REGISTRY_IMAGE);
  yield* host("flock", [
    `/run/${container}.lock`,
    "sh",
    "-ec",
    `ctr tasks ls | grep -q "^${container} .*RUNNING" && exit
ctr tasks rm --force ${container} || true
ctr containers rm ${container} || true
ctr run --detach --null-io --net-host --env=REGISTRY_HTTP_ADDR=${address} ${image} ${container}`,
  ]);
});

/**
 * `image`, a local image, published to the lab's registry as `repository`: alloco pins a server's
 * image at its registry and refuses image ids, so a lab's own images reach servers this way.
 */
export const served = Effect.fn("Lab.served")(function* (image: string, repository: string) {
  yield* registryUp;
  const tag = Str.slice(0, 16)(Str.replace(/^sha256:/u, "")(image));
  const reference = `${LAB_REGISTRY.address}/${repository}:${tag}`;
  const name = yield* imageName(image);
  const architecture = yield* NodeArchitecture;
  // An index names other platforms, whose blobs are not here to push. containerd's garbage collector
  // may take a converted image before it has its name, and a registry just started may not listen yet.
  yield* eventually(
    Effect.andThen(
      ctr(["images", "convert", `--platform=linux/${architecture}`, name, reference]),
      ctr(["images", "push", "--plain-http", reference]),
    ),
    { within: "30 seconds" },
  );
  return reference;
});

// Creating a unit resolves its tag at the registry even when containerd has the image.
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

/** Restarts containerd, as an upgrade of its package does. */
export const restartContainerd = Effect.gen(function* () {
  yield* host("systemctl", ["restart", "containerd"]);
  yield* eventually(ctr(["version"]), { within: "30 seconds" });
});

/** The TXT records the lab's resolver answers with, by name: its addresses always point here. */
export const txtRecords = new Map<string, ReadonlyArray<ReadonlyArray<string>>>();

const Described = Schema.fromJsonString(
  Schema.Struct({
    Image: Schema.String,
    Labels: Schema.Record(Schema.String, Schema.String),
    Spec: Schema.Struct({
      process: Schema.Struct({
        args: Schema.Array(Schema.String),
        env: Schema.Array(Schema.String),
        cwd: Schema.String,
        user: Schema.Struct({ uid: Schema.Int, gid: Schema.Int }),
        noNewPrivileges: Schema.optionalKey(Schema.Boolean),
        apparmorProfile: Schema.optionalKey(Schema.String),
        capabilities: Schema.optionalKey(
          Schema.Struct({
            bounding: Schema.optionalKey(Schema.Array(Schema.String)),
            effective: Schema.optionalKey(Schema.Array(Schema.String)),
          }),
        ),
      }),
      root: Schema.Struct({ path: Schema.String, readonly: Schema.optionalKey(Schema.Boolean) }),
      mounts: Schema.Array(
        Schema.Struct({
          type: Schema.optionalKey(Schema.String),
          source: Schema.optionalKey(Schema.String),
          destination: Schema.String,
          options: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
        }),
      ),
      linux: Schema.Struct({
        cgroupsPath: Schema.String,
        namespaces: Schema.Array(
          Schema.Struct({ type: Schema.String, path: Schema.optionalKey(Schema.String) }),
        ),
        maskedPaths: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
        readonlyPaths: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
        seccomp: Schema.optionalKey(Schema.Struct({ defaultAction: Schema.String })),
        resources: Schema.optionalKey(
          Schema.Struct({
            memory: Schema.optionalKey(Schema.Struct({ limit: Schema.Int, swap: Schema.Int })),
            cpu: Schema.optionalKey(Schema.Struct({ quota: Schema.Int, period: Schema.Int })),
            pids: Schema.optionalKey(Schema.Struct({ limit: Schema.Int })),
          }),
        ),
      }),
    }),
  }),
);
const decodeDescribed = Schema.decodeUnknownEffect(Described);

/** What containerd keeps of a container: its labels and the OCI spec runc runs. */
export const inspect = Effect.fn("Lab.inspect")(function* (container: string) {
  return yield* Effect.flatMap(ctr(["containers", "info", container]), decodeDescribed);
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

export interface NodeDirs {
  readonly root: string;
  readonly adminSocket: string;
  readonly logDir: string;
  /** The operator's `gateway-overlay.json` in the node's data directory, read on every gateway sync. */
  readonly overlayFile: string;
  readonly gatewayPorts: GatewayPorts.GatewayPorts;
}

/** Every image the installation's store says it built: an image has no installation label. */
const builds = ReadDb.ReadDb.use((readDb) =>
  readDb.read(
    ReadSql.use((sql) => sql`SELECT id FROM build`).pipe(
      Rows.all(Schema.Struct({ id: Ids.BuildId })),
    ),
  ),
).pipe(
  Effect.map(Arr.map((row) => row.id)),
  Effect.orElseSucceed((): ReadonlyArray<Ids.BuildId> => []),
);

const gone = { EngineNotFound: () => Effect.void } as const;

/** Removes every container, network, volume and built image the installation made. */
export const teardown = Effect.fn("Lab.teardown")(function* (
  built: ReadonlyArray<Ids.BuildId> = [],
) {
  const engine = yield* Engine.Engine;
  for (const { id } of yield* engine.listContainers()) {
    yield* engine.removeContainer(id, { force: true }).pipe(Effect.catchTags(gone));
  }
  for (const id of built) {
    yield* engine.removeImage(BuildKit.imageTag(id)).pipe(Effect.catchTags(gone));
  }
  for (const { id } of yield* engine.listNetworks({ [Label.installation]: engine.installation })) {
    yield* engine.removeNetwork(id).pipe(Effect.catchTags(gone));
  }
  for (const { name } of yield* engine.listVolumes({ [Label.installation]: engine.installation })) {
    yield* engine.removeVolume(name).pipe(Effect.catchTags(gone));
  }
});

/** The engine of a node that keeps everything under `root`, as `alloco install` lays it out. */
export const engineIn = (installation: string, root: string, gatewayPorts = GatewayPorts.DEFAULT) =>
  EngineLive.layer({
    installation,
    engineDir: `${root}/engine`,
    stateDir: stateDirOf(root),
    initPath: "/usr/bin/catatonit",
    hostPorts: GatewayPorts.listenersOf(gatewayPorts),
  });

/** In memory, and short: a socket's path has at most 107 bytes. */
export const stateDirOf = (root: string) =>
  `/run/alloco-lab/${Crypto.sha256Hex(root).slice(0, 16)}`;

/** Removes what a node kept in memory, with the mount it makes where the host's /run is noexec. */
export const removeState = Effect.fn("Lab.removeState")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const managed = NodeEngine.managedDirOf(stateDir);
  const { code } = yield* hostRun("mountpoint", ["-q", managed]);
  if (code === 0) yield* host("umount", ["--lazy", managed]);
  yield* fs.remove(stateDir, { recursive: true, force: true });
});

/**
 * Where a node keeps everything, to boot again from after its process died: its own directories
 * and SQLite store under `root` and `store`, kept past the lab.
 */
export interface Persisted {
  readonly root: string;
  readonly store: string;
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
  /** What alloco hears of containerd's events, for a lab that loses or delays some. */
  readonly heard?: (events: Events) => Events;
}

type Events = Stream.Stream<EngineEvent, EngineFailure>;

const hearing = <E, R>(
  heard: (events: Events) => Events,
  layer: Layer.Layer<Engine.Engine, E, R>,
) =>
  Layer.effect(
    Engine.Engine,
    Effect.map(Engine.Engine, (engine) =>
      Engine.Engine.of({
        ...engine,
        events: (filters) => Effect.map(engine.events(filters), heard),
      }),
    ),
  ).pipe(Layer.provideMerge(layer));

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

const reserveQuotaProjects = (first: number) =>
  CommitCoordinator.use((commits) =>
    commits.commit(Effect.as(VolumeQuota.reserveQuotaProjectsBelow(first), { result: undefined })),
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
  const { caddyImage, builderImage } = yield* settings;
  const place = yield* Layer.build(LabPlace.layer);
  const { addressPool, gatewayPorts, panelPort, firstQuotaProject } = Context.get(
    place,
    LabPlace.LabPlace,
  );
  const worker = overrides.workerImage ?? (yield* workerImage);
  const caddy = yield* imageId(caddyImage);
  const root = persisted?.root ?? (yield* scratch("node-"));
  const fs = yield* FileSystem.FileSystem;
  const stateDir = stateDirOf(root);
  const managedDir = NodeEngine.managedDirOf(stateDir);
  yield* Effect.addFinalizer((exit) =>
    persisted?.keep === true && Exit.isSuccess(exit)
      ? Effect.void
      : removeState(stateDir).pipe(Effect.orDie),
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
    adminSocket: `${NodeEngine.gatewaySocketDirOf(stateDir)}/admin.sock`,
    logDir: `${root}/logs`,
    overlayFile: `${store}/gateway-overlay.json`,
    gatewayPorts,
  };
  const stored = TestNode.storeOf(store);
  const engine = Layer.unwrap(
    Effect.gen(function* () {
      const installation = yield* ReadDb.installationId;
      const readDb = yield* ReadDb.ReadDb;
      const emptied = Layer.effectDiscard(
        Effect.gen(function* () {
          const engine = yield* Engine.Engine;
          yield* Effect.addFinalizer((exit) =>
            persisted?.keep === true && Exit.isSuccess(exit)
              ? Effect.void
              : Effect.flatMap(Effect.provideService(builds, ReadDb.ReadDb, readDb), teardown).pipe(
                  Effect.provideService(Engine.Engine, engine),
                  Effect.ignore({ log: "Warn", message: "the lab left objects on the engine" }),
                ),
          );
        }),
      );
      return Layer.merge(WorkerRunner.layer, emptied).pipe(
        Layer.provideMerge(
          hearing(overrides.heard ?? identity, engineIn(installation, root, gatewayPorts)),
        ),
      );
    }),
  ).pipe(Layer.provide(ServerSecrets.layer), Layer.provide(stored), Layer.provide(logged));
  const publicHttp = Layer.fresh(Client.layer);
  // As `Boot.ts` reads it: through the host's own reader, from the node's data directory.
  const synced = Layer.unwrap(
    Effect.map(Effect.service(Host.Host), (host) =>
      DomainsLayer.layer({
        adminSocket: dirs.adminSocket,
        panelPort,
        gatewayPorts,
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
        httpsPort: gatewayPorts.httpsPort,
      }),
    ),
    Layer.provideMerge(CloudflareIps.layer().pipe(Layer.provide(publicHttp))),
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
      backupsDir: `${root}/backups`,
      consoleDir: `${root}/console`,
      engineDir: `${root}/engine`,
      workerImage: worker,
      addressPool,
      gatewayPorts,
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
    Layer.provideMerge(Layer.succeedContext(place)),
  );
  return yield* Effect.flatMap(EngineWatcher, (watcher) => watcher.onEngineBack).pipe(
    Effect.andThen(reserveQuotaProjects(firstQuotaProject)),
    Effect.andThen(test(dirs)),
    TestStore.boot(node),
  );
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

export const echoGame = (scene: Scene) => ({
  name: "echo",
  kind: "game",
  recipeRevisionId: scene.revision,
  mounts: [{ volumeId: scene.volume.id, target: "/data" }],
  variables: [{ key: "RCON_PASSWORD", kind: "secret", value: "lab-secret-123" }],
  start: true,
});

export const created = (scene: Scene, json: unknown) => TestNode.created(scene, json);

export const allocationOf = Effect.fn("Lab.allocationOf")(function* (scene: Scene) {
  const readDb = yield* ReadDb.ReadDb;
  const record = yield* readDb.read(VolumeRows.fetchVolume(scene.volume.id));
  if (record.allocation === null)
    return yield* Effect.die("the volume does not have an allocation");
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

const throughCaddy = (
  { httpsPort }: GatewayPorts.GatewayPorts,
  hostname: string,
  path: string,
  headers: Readonly<Record<string, string>>,
): NodeHttps.RequestOptions => ({
  hostname: "127.0.0.1",
  port: httpsPort,
  servername: hostname,
  path,
  rejectUnauthorized: false,
  headers: { host: hostname, ...headers },
});

export const httpsGet = (
  hostname: string,
  headers: Readonly<Record<string, string>> = {},
  path = "/",
) =>
  Effect.flatMap(LabPlace.LabPlace, ({ gatewayPorts }) =>
    Effect.callback<Answer, Error>((resume) => {
      const request = NodeHttps.get(
        throughCaddy(gatewayPorts, hostname, path, headers),
        (response) => collect(response, resume),
      );
      request.on("error", (error) => resume(Effect.fail(error)));
    }),
  );

export const httpGet = (hostname: string, path = "/") =>
  Effect.flatMap(LabPlace.LabPlace, ({ gatewayPorts: { httpPort } }) =>
    Effect.callback<Answer, Error>((resume) => {
      const request = NodeHttp.get(
        {
          hostname: "127.0.0.1",
          port: httpPort,
          path,
          headers: { host: `${hostname}:${httpPort}` },
        },
        (response) => collect(response, resume),
      );
      request.on("error", (error) => resume(Effect.fail(error)));
    }),
  );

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
    Effect.flatMap(LabPlace.LabPlace, ({ gatewayPorts }) =>
      Effect.callback<
        { readonly request: NodeHttp.ClientRequest; readonly streaming: Streaming },
        Error
      >((resume) => {
        let text = "";
        let ended: string | undefined;
        const stop = (why: string) => {
          ended ??= why;
        };
        const request = NodeHttps.get(
          throughCaddy(gatewayPorts, hostname, path, headers),
          (response) => {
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
          },
        );
        request.on("error", (error) => {
          stop(error.message);
          resume(Effect.fail(error));
        });
      }),
    ),
    ({ request }) => Effect.sync(() => request.destroy()),
  ).pipe(Effect.map(({ streaming }) => streaming));

/** Stands in for the panel on its loopback port: answers every request with its headers, `name: value` a line. */
export const panelStandIn = Effect.acquireRelease(
  Effect.flatMap(LabPlace.LabPlace, ({ panelPort }) =>
    Effect.callback<NodeHttp.Server>((resume) => {
      const server = NodeHttp.createServer((request, response) => {
        const lines = Arr.map(
          Object.entries(request.headers),
          ([name, value]) => `${name}: ${String(value)}`,
        );
        response.end(Arr.join(lines, "\n"));
      });
      server.listen(panelPort, "127.0.0.1", () => resume(Effect.succeed(server)));
    }),
  ),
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
  Layer.unwrap(
    Effect.map(LabPlace.LabPlace, ({ panelPort }) =>
      HttpRouter.serve(Assembly.buildRouter({ port: panelPort, origins: [] }), Router.SERVE).pipe(
        Layer.provide(WebSocketTransport.layer(panelPort)),
      ),
    ),
  ),
);

const probeImage = build("alloco-lab/probe", PROBE_DOCKERFILE);

/** What `program` prints as Python, given `args`, in the given network. */
const probed = Effect.fn("Lab.probed")(function* (
  network: ReadonlyArray<string>,
  program: string,
  args: ReadonlyArray<string>,
) {
  yield* probeImage;
  const image = labImageTag("alloco-lab/probe", PROBE_DOCKERFILE);
  return yield* once({ image, network }, ["python3", "-I", "-c", program, ...args]);
});

const NETWORK_OF_HOST = ["--net-host"];

/** `ctr run`'s arguments to share the network of a running container. */
const networkOf = Effect.fnUntraced(function* (container: string) {
  const listed = yield* ctr(["tasks", "ls"]);
  const line = Arr.findFirst(Str.split(listed, "\n"), Str.startsWith(container));
  const pid = Option.flatMapNullishOr(line, (found) => found.split(/\s+/u)[1]);
  if (Option.isNone(pid)) return yield* Effect.die(`${container} does not run`);
  return [`--with-ns=network:/proc/${pid.value}/ns/net`];
});

/**
 * What `program` prints as Python, given `args`, from a probe sharing the network of `container`: a client that reaches a server's private ports on 127.0.0.1.
 */
export const besideServer = (
  container: string,
  program: string,
  args: ReadonlyArray<string> = [],
) => Effect.flatMap(networkOf(container), (network) => probed(network, program, args));

/**
 * Reaches `host`:`port` as a player does: over TCP, whether a connection is held or answered,
 * or cut (`reset`, `closed`); over UDP, whether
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
  Effect.flatMap(
    container === undefined ? Effect.succeed(NETWORK_OF_HOST) : networkOf(container),
    (network) => probed(network, REACH, [host, String(port), protocol, payload]),
  );

/**
 * A TCP connection to `port` on 127.0.0.1, open until the scope closes: `closed` tells whether the
 * server ended it, and `exchange` sends `bytes` and gives what the server says next on it.
 */
export const connected = Effect.fn("Lab.connected")(function* (port: number) {
  const socket = yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Socket>((resume) => {
      const opened = NodeNet.connect({ host: "127.0.0.1", port }, () =>
        resume(Effect.succeed(opened)),
      );
      opened.on("error", (error) => resume(Effect.die(error)));
    }),
    (opened) => Effect.sync(() => opened.destroy()),
  );
  let ended = false;
  for (const event of ["end", "close"] as const) {
    socket.on(event, () => {
      ended = true;
    });
  }
  const closed = Effect.sync(() => ended);
  const exchange = (bytes: ReadonlyArray<number>) =>
    Effect.callback<ReadonlyArray<number>>((resume) => {
      socket.once("data", (chunk) => resume(Effect.succeed([...Buffer.from(chunk)])));
      socket.write(Uint8Array.from(bytes));
    }).pipe(Effect.timeout("20 seconds"), Effect.orDie);
  return { closed, exchange };
});

/**
 * What `program` prints as Python, given `args`, from a probe on the host's network: a client that reaches the
 * ports the node publishes, on 127.0.0.1 and [::1], as players arriving from outside do.
 */
export const fromOutside = (program: string, args: ReadonlyArray<string> = []) =>
  probed(NETWORK_OF_HOST, program, args);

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
  /** Its server container, by id. */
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
