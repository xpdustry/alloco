import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { FileMode, Ids, Ownership, System } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import * as OciSpec from "@alloco/runtime/engine/containerd/OciSpec.ts";
import * as UserNamespace from "@alloco/runtime/engine/containerd/UserNamespace.ts";
import * as Policy from "@alloco/runtime/engine/ContainerPolicy.ts";
import type { ContainerCreateSpec } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import * as Specs from "@alloco/runtime/worker/WorkerSpecs.ts";
import * as BuildKit from "@alloco/server/builds/BuildKit.ts";
import * as FetchScript from "@alloco/server/builds/GitFetch.ts";
import * as CaddyContainer from "@alloco/server/domains/CaddyContainer.ts";
import type * as OpsSteps from "@alloco/server/ops/StepDefinitions.ts";
import * as Parser from "@alloco/server/recipes/format/Parser.ts";
import * as StepCompiler from "@alloco/server/recipes/StepCompiler.ts";
import sharePermissions from "@alloco/server/shell/share-permissions.sh" with { type: "text" };
import * as ContainerSpec from "@alloco/server/units/ContainerSpec.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

/**
 * What runc is told to run and the `alloco.spec` label, for every kind of container the node
 * creates. A changed hash recreates every running container of that kind on upgrade.
 *
 * The specs come from production's own builders wherever one is a function a test can call:
 * servers (`units/ContainerSpec.ts` `build`), the recipe test server, install step and hand-over
 * (`recipes/StepCompiler.ts`), the Git fetch (`builds/FetchScript.ts`), BuildKit (`builds/BuildKit.ts`),
 * the gateway (`domains/CaddyContainer.ts`), and every worker request through
 * `@alloco/runtime/worker/WorkerSpecs.ts` `buildWorkerCreateSpec`. Some requests are built inside effectful closures that
 * reach the database or the engine: those are copied here field for field, with production's own
 * constants, from the line named at each. The last few cases cover options no builder reaches.
 */
const FIXTURE = NodePath.join(import.meta.dirname, "PolicyGolden.json");

const MiB = 1024 * 1024;
const INSTALLATION = "inst1";
const apparmor: Policy.NodeContext = { installation: INSTALLATION, lsm: "apparmor" };
const selinux: Policy.NodeContext = { installation: INSTALLATION, lsm: "selinux" };
const noLsm: Policy.NodeContext = { installation: INSTALLATION, lsm: "none" };

const ORG = Ids.OrgId.make("org_01jz0000000000000000000000");
const PROJECT = Ids.ProjectId.make("prj_01jz0000000000000000000000");
const UNIT = Ids.UnitId.make("unt_01jz0000000000000000000000");
const SPEC = Ids.SpecId.make("spc_01jz0000000000000000000000");
const VOLUME = Ids.VolumeId.make("vol_01jz0000000000000000000000");
const SHARED = Ids.VolumeId.make("vol_01jz0000000000000000000001");
const OPERATION = Ids.OperationId.make("op_01jz0000000000000000000000");
const BUILD = Ids.BuildId.make("bld_01jz0000000000000000000000");
const VERSION = Ids.SecretVersionId.make("scv_01jz0000000000000000000000");
const WORKER = "alloco/alloco@sha256:abc";
const owner = { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) };
const secret = (value: string) => ({ secret: Redacted.make(value), version: "scv_1" });

const built = <A, E extends { readonly message: string }>(result: Result.Result<A, E>): A => {
  if (Result.isFailure(result)) throw new Error(result.failure.message);
  return result.success;
};

// --- Servers, as `units/ContainerSpec.ts` builds them ---

const unitSpec: ContainerSpec.UnitSpec = {
  image: "itzg/minecraft-server:latest",
  user: owner,
  groupAdd: [2001],
  capAdd: ["NET_BIND_SERVICE"],
  entrypoint: ["/start"],
  cmd: ["--bind", "0.0.0.0", "--port", "25565"],
  workingDir: "/data",
  env: { JAVA_HOME: "/opt/java" },
  tmpfs: [
    {
      path: "/run/mysqld",
      sizeBytes: 16 * MiB,
      mode: FileMode.tmpfsOf({
        owner: { r: true, w: true, x: true },
        group: { r: true, x: true },
        other: { r: true, x: true },
      }),
    },
  ],
  shmSizeBytes: 128 * MiB,
  console: true,
  stopSignal: "SIGINT",
  ipv4Only: true,
};

const inputsOf = (
  spec: ContainerSpec.UnitSpec,
  extra: Partial<ContainerSpec.SpecInputs> = {},
): ContainerSpec.SpecInputs => ({
  unit: {
    facts: {
      unitId: UNIT,
      projectId: PROJECT,
      organisationId: ORG,
      desiredSpecId: SPEC,
      appliedSpecId: null,
      appliedContainerId: null,
    },
    name: "survival",
    projectName: "Games",
    organisationName: "Acme",
    bridgeIp: "10.88.1.10",
    subnet: "10.88.1.0/24",
    limits: { cpuMillis: 1500, memoryMiB: 3072, pidsLimit: 1024 },
  },
  specId: SPEC,
  specHash: "unused",
  imageDigest: "itzg/minecraft-server@sha256:abc",
  spec,
  // Out of target order: the builder sorts them, parents first.
  mounts: [
    {
      volumeId: VOLUME,
      target: "/data",
      readOnly: false,
      preparation: {},
      shareGroupGid: null,
    },
    {
      volumeId: SHARED,
      target: "/backups",
      readOnly: true,
      preparation: { engineVolume: "alloco.inst1.shared", handOver: true, permissions: "skipped" },
      shareGroupGid: 2002,
    },
  ],
  ports: [
    { container_port: 25565, protocol: "tcp", host_port: 25565 },
    { container_port: 19132, protocol: "udp", host_port: 19132 },
    { container_port: 8123, protocol: "tcp", host_port: null },
  ],
  variables: [],
  environment: { own: [], project: [] },
  ...extra,
});

const MANAGED = [
  { type: "file", source: "/srv/alloco/files/unt_1/ops.json", target: "/data/ops.json" },
  {
    type: "file",
    source: "/srv/alloco/files/unt_1/server.properties",
    target: "/data/server.properties",
  },
] as const;

const serverOf = (inputs: ContainerSpec.SpecInputs, ipv6: boolean) =>
  ContainerSpec.build(inputs, {
    installation: INSTALLATION,
    managed: MANAGED,
    env: { EULA: "TRUE", RCON_PASSWORD: secret("hunter2") },
    ipv6,
  });

const server = serverOf(inputsOf(unitSpec), true);
const ipv4Server = serverOf(inputsOf(unitSpec), false);
const bareServer = ContainerSpec.build(
  inputsOf(
    { image: "nginx:1", user: owner },
    {
      mounts: [],
      ports: [],
      unit: {
        ...inputsOf(unitSpec).unit,
        limits: { cpuMillis: 1, memoryMiB: 1, pidsLimit: 10_000 },
      },
    },
  ),
  { installation: INSTALLATION, managed: [], env: {}, ipv6: false },
);
/** A server whose own tmpfs replaces the defaults, with and without a trailing slash. */
const tmpfsServer = serverOf(
  inputsOf({
    image: "nginx:1",
    user: owner,
    tmpfs: [
      { path: "/tmp", sizeBytes: 32 * MiB },
      { path: "/var/tmp/", sizeBytes: 8 * MiB },
      { path: "/run", sizeBytes: 4 * MiB },
    ],
  }),
  false,
);
/** An empty entrypoint and command are kept as empty lists, which the engine merges with the image's. */
const emptyArgvServer = serverOf(inputsOf({ ...unitSpec, entrypoint: [], cmd: [] }), true);

// --- Recipes, as `recipes/StepCompiler.ts` compiles them ---

const RECIPE = built(
  Parser.parse(`
slug: golden
name: Golden
runtime:
  image: eclipse-temurin:21-jre
  user: { uid: 1000, gid: 1000 }
  cmd: [java, -jar, server.jar, --host, 0.0.0.0]
  workingDir: /data
  console: true
  stopSignal: SIGINT
limits: { cpuMillis: 2000, memoryMiB: 2048 }
ports:
  - { name: game, containerPort: 25565 }
volumes:
  - name: data
    target: /data
    shareGroup: { name: minecraft, gid: 5000 }
tmpfs:
  - { path: /run/golden, sizeMiB: 8, mode: "0755" }
variables:
  TOKEN: { required: true, secret: true }
install:
  - name: Download
    shell:
      script: curl -fsSL -o server.jar https://example.com/server.jar
`),
).recipe;

const recipeValues = built(StepCompiler.resolveValues(RECIPE, { TOKEN: "hunter2" }, "v1"));
const recipeVolumes = [{ name: "data", engineVolume: "alloco.inst1.op_1.data" }];

const recipeServer = built(
  StepCompiler.runtimeSpec(RECIPE, {
    name: objectName(INSTALLATION, "recipe-test"),
    image: "eclipse-temurin@sha256:abc",
    volumes: recipeVolumes,
    values: recipeValues,
    network: { mode: "bridge", network: "bridge" },
    ports: [{ containerPort: 25565, protocol: "tcp", hostIp: "127.0.0.1", hostPort: 40001 }],
  }),
);

/** Every worker request becomes a container the way `@alloco/runtime/worker/WorkerRunner.ts` makes it. */
const workerOf = (request: Specs.WorkerRequest | OpsSteps.StepWorkerRequest) =>
  built(
    Specs.buildWorkerCreateSpec({ operationId: OPERATION, stepIdx: 2, ...request }, INSTALLATION),
  );

const first = <A>(items: ReadonlyArray<A>): A => {
  const [item] = items;
  if (item === undefined) throw new Error("the builder made nothing");
  return item;
};

const installStep = first(
  built(
    StepCompiler.compile(RECIPE, "install", {
      images: { installer: "debian@sha256:abc", runtime: "eclipse-temurin@sha256:abc" },
      volumes: recipeVolumes,
      values: recipeValues,
      network: { mode: "bridge", network: "bridge" },
      unit: UNIT,
    }),
  ),
);
const recipeHandOver = first(built(StepCompiler.handOverSteps(RECIPE, recipeVolumes, WORKER)));

// --- Builds ---

const gitFetch = FetchScript.fetchRequest(
  {
    buildId: BUILD,
    repository: "https://github.com/acme/app",
    ref: "v1.2",
    context: ".",
    dockerfile: "Dockerfile",
  },
  "alpine/git@sha256:abc",
  "/srv/alloco/volumes/.builds/scratch/bld",
  "alloco.inst1.builds",
  { url: "https://github.com/acme", secret: Redacted.make("robot:hunter2"), version: VERSION },
);

const buildKit = BuildKit.buildRequest(
  {
    buildId: BUILD,
    scratch: "/srv/alloco/volumes/.builds/scratch/bld",
    cache: "/srv/alloco/volumes/.builds/cache/prj",
    pipe: "/run/alloco/builds/bld",
    network: "alloco.inst1.builds",
    context: ".",
    dockerfile: "Dockerfile",
    limits: System.DEFAULT_BUILD_SETTINGS,
    args: [
      { name: "VERSION", plain: "1.0" },
      { name: "NPM_TOKEN", secret: Redacted.make("npm-secret"), version: VERSION },
    ],
    registries: { "ghcr.io": { username: "bot", password: Redacted.make("ghcr-pass") } },
  },
  "moby/buildkit:rootless@sha256:abc",
);

// --- Worker requests built inside closures, copied field for field ---

const room = { bytes: 1024 * MiB, inodes: 65_536, blockBytes: 4096 };

/** `storage/VolumeProvisioner.ts` `seed`. */
const seed: Specs.WorkerRequest = {
  operationId: OPERATION,
  stepIdx: 2,
  kind: "seed",
  image: WORKER,
  entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
  command: AllocoWorker.commandOf("seed", {
    image: "/image",
    path: "/var/lib/postgresql/data",
    volume: "/v",
    optional: false,
    room,
    owner: { uid: 999, gid: 999 },
  }),
  mounts: [
    { type: "volume", name: "alloco.inst1.vol", target: "/v" },
    { type: "image", source: "postgres@sha256:abc", target: "/image" },
  ],
  limits: AllocoWorker.ARCHIVE_LIMITS,
  volume: VOLUME,
};

/** `storage/VolumeProvisioner.ts` `handOver`. */
const handOver: Specs.WorkerRequest = {
  operationId: OPERATION,
  stepIdx: 2,
  kind: "hand-over",
  image: WORKER,
  command: ["chown", "-R", "-h", "1000:2002", "/v"],
  mounts: [{ type: "volume", name: "alloco.inst1.vol", target: "/v" }],
  volume: VOLUME,
};

/** `storage/VolumeProvisioner.ts` `permissions`. */
const permissions: Specs.WorkerRequest = {
  operationId: OPERATION,
  stepIdx: 2,
  kind: "permissions",
  image: WORKER,
  command: ["sh", "-c", sharePermissions, "share-permissions", "2002"],
  user: owner,
  groupAdd: [2002],
  mounts: [{ type: "volume", name: "alloco.inst1.vol", target: "/v" }],
  volume: VOLUME,
};

const check = {
  volume: "/v",
  archive: "/in/restore.archive",
  source: "backup" as const,
  sha256: "0".repeat(64),
  room,
  exclude: [],
};

/** `backups/BackupSteps.ts` the copy in `snapshotCopy`. */
const backupCopy: Specs.WorkerRequest = {
  operationId: OPERATION,
  stepIdx: 2,
  kind: "backup-copy",
  image: WORKER,
  entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
  command: AllocoWorker.commandOf("backup", {
    volume: "/v",
    archive: "/out/archive.tar.zst",
    exclude: [],
    leaveOut: [".alloco-scratch"],
    maxBytes: 1024 * MiB,
    maxReadBytes: null,
    snapshot: "/out/snapshot.tar",
  }),
  mounts: [
    { type: "volume", name: "alloco.inst1.vol", target: "/v", readOnly: true },
    { type: "folder", source: "/srv/alloco/volumes/.backups/bkp", target: "/out" },
  ],
  limits: AllocoWorker.COPY_LIMITS,
  volume: VOLUME,
};

/** `backups/BackupSteps.ts` `pack`. */
const backupPack: Specs.WorkerRequest = {
  operationId: OPERATION,
  stepIdx: 2,
  kind: "backup-pack",
  image: WORKER,
  entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
  command: AllocoWorker.commandOf("pack", {
    snapshot: "/out/snapshot.tar",
    archive: "/out/archive.tar.zst",
    maxBytes: 1024 * MiB,
  }),
  mounts: [{ type: "folder", source: "/srv/alloco/volumes/.backups/bkp", target: "/out" }],
  limits: AllocoWorker.COPY_LIMITS,
};

/** `backups/BackupSteps.ts` the check before a restore. */
const restoreCheck: Specs.WorkerRequest = {
  operationId: OPERATION,
  stepIdx: 2,
  kind: "restore-check",
  image: WORKER,
  entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
  command: AllocoWorker.commandOf("check", check),
  user: owner,
  mounts: [
    { type: "folder", source: "/srv/alloco/volumes/.restores/rst", target: "/in", readOnly: true },
  ],
  limits: AllocoWorker.ARCHIVE_LIMITS,
  volume: VOLUME,
};

/** `backups/BackupSteps.ts` the restore itself, as the owner or, shared, as root. */
const restoreOf = (shared: boolean): Specs.WorkerRequest => ({
  operationId: OPERATION,
  stepIdx: 2,
  kind: shared ? "restore-shared" : "restore",
  image: WORKER,
  entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
  command: AllocoWorker.commandOf("restore", {
    ...check,
    shared: shared ? { ownerUid: 1000, shareGid: 2002 } : null,
  }),
  ...(shared ? {} : { user: owner }),
  mounts: [
    { type: "volume", name: "alloco.inst1.vol", target: "/v" },
    { type: "folder", source: "/srv/alloco/volumes/.restores/rst", target: "/in", readOnly: true },
  ],
  limits: AllocoWorker.ARCHIVE_LIMITS,
  volume: VOLUME,
});

/** `storage/files/WorkerSteps.ts` `runContained`, compressing. */
const fileHelper: Specs.WorkerRequest = {
  operationId: OPERATION,
  stepIdx: 2,
  kind: "file-helper",
  image: WORKER,
  entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
  command: AllocoWorker.commandOf("compress", {
    volume: "/v",
    sources: ["world"],
    archive: "world.zip",
    format: "zip",
    maxBytes: null,
    exclude: [],
    replace: false,
  }),
  env: { TOKEN: { secret: Redacted.make("00ff"), version: "1" } },
  user: owner,
  groupAdd: [2002],
  mounts: [{ type: "volume", name: "alloco.inst1.vol", target: "/v", readOnly: false }],
  limits: AllocoWorker.ARCHIVE_LIMITS,
  volume: VOLUME,
};

/** `units/ImageUser.ts` `resolveUser`. */
const resolveUser: Specs.WorkerRequest = {
  operationId: OPERATION,
  stepIdx: 2,
  kind: "resolve-user",
  image: WORKER,
  entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
  command: AllocoWorker.commandOf("resolve-user", { image: "/image", user: "postgres" }),
  mounts: [{ type: "image", source: "postgres@sha256:abc", target: "/image" }],
};

// --- Containers the engine is asked for directly ---

/** `builds/BuildKit.ts` `probeSpec`: a nested builder on no network. */
const builderProbe: ContainerCreateSpec = {
  name: objectName(INSTALLATION, "builder-probe"),
  kind: "builder",
  image: "moby/buildkit:rootless@sha256:abc",
  user: BuildKit.BUILDER_USER,
  userNamespaces: true,
  capAdd: Specs.KIND_DEFAULTS.buildkit.capabilities,
  entrypoint: ["buildctl-daemonless.sh"],
  cmd: ["debug", "workers"],
  env: { HOME: "/tmp", TMPDIR: "/tmp" },
  tmpfs: [{ path: "/home/user/.local/share/buildkit", sizeBytes: 64 * MiB }],
  resources: Specs.SMALL_LIMITS,
  network: { mode: "none" },
};

/** `system/NodeProbe.ts` `probeIn`: the seccomp guard. */
const nodeProbe: ContainerCreateSpec = {
  name: objectName(INSTALLATION, "seccomp-probe", "run_1", "1700000000000", "1"),
  kind: "helper",
  image: WORKER,
  user: owner,
  entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
  cmd: ["probe"],
  resources: Specs.SMALL_LIMITS,
  mounts: [],
  network: { mode: "none" },
};

/** `recipes/cli/Runner.ts` `exportVolumes`: `tar` over a recipe test's volume. */
const recipeReader: ContainerCreateSpec = {
  name: objectName(INSTALLATION, OPERATION, "out-data"),
  kind: "helper",
  labels: { [Label.operation]: OPERATION },
  image: "eclipse-temurin@sha256:abc",
  user: { uid: Ownership.containerUid(0), gid: Ownership.containerGid(0) },
  capAdd: ["DAC_READ_SEARCH"],
  cmd: ["tar", "--create", "--directory=/v", "--numeric-owner", "."],
  streamsOutput: true,
  resources: Specs.SMALL_LIMITS,
  mounts: [{ type: "volume", name: "alloco.inst1.op_1.data", target: "/v", readOnly: true }],
  network: { mode: "none" },
};

const gateway = CaddyContainer.specOf(INSTALLATION, {
  image: "alloco/caddy@sha256:abc",
  adminSocket: "/run/alloco/gateway/admin.sock",
  logDir: "/var/log/alloco/gateway",
});

const sizedGateway = CaddyContainer.specOf(INSTALLATION, {
  image: "alloco/caddy@sha256:abc",
  adminSocket: "/run/alloco/gateway/admin.sock",
  logDir: "/var/log/alloco/gateway",
  resources: CaddyContainer.resourcesOf({ gatewayCpuMillis: 4000, gatewayMemoryMib: 512 }),
});

// --- Options no builder reaches ---

const bridged = (network: Extract<ContainerCreateSpec["network"], { readonly mode: "bridge" }>) =>
  ({ ...server, network }) as const;

const SERVER_BASE = "server (apparmor)";
const WORKER_BASE = "volume hand-over (apparmor)";
const BASELINES = [SERVER_BASE, WORKER_BASE] as const;
const BASELINE_SET: ReadonlySet<string> = new Set(BASELINES);

const CASES: ReadonlyArray<
  readonly [string, ContainerCreateSpec, ReadonlyArray<Policy.NodeContext>, string | null]
> = [
  ["server", server, [apparmor, selinux, noLsm], null],
  ["server on an IPv4-only node", ipv4Server, [apparmor], SERVER_BASE],
  ["bare server under the smallest limits", bareServer, [apparmor], SERVER_BASE],
  ["server with its own tmpfs", tmpfsServer, [apparmor], SERVER_BASE],
  ["server with an empty entrypoint and command", emptyArgvServer, [apparmor], SERVER_BASE],
  ["recipe test server", recipeServer, [noLsm], SERVER_BASE],
  ["install step", workerOf(installStep.request), [apparmor], WORKER_BASE],
  ["recipe hand-over", workerOf(recipeHandOver.request), [apparmor], WORKER_BASE],
  ["volume seed", workerOf(seed), [apparmor], WORKER_BASE],
  ["volume hand-over", workerOf(handOver), [apparmor], null],
  ["volume permissions", workerOf(permissions), [apparmor], WORKER_BASE],
  ["backup copy", workerOf(backupCopy), [apparmor], WORKER_BASE],
  ["backup pack", workerOf(backupPack), [apparmor], WORKER_BASE],
  ["restore check", workerOf(restoreCheck), [apparmor], WORKER_BASE],
  ["restore", workerOf(restoreOf(false)), [apparmor], WORKER_BASE],
  ["shared restore", workerOf(restoreOf(true)), [apparmor], WORKER_BASE],
  ["file helper", workerOf(fileHelper), [apparmor], WORKER_BASE],
  ["image user", workerOf(resolveUser), [apparmor], WORKER_BASE],
  ["git fetch", workerOf(gitFetch), [apparmor, selinux, noLsm], WORKER_BASE],
  ["buildkit", workerOf(buildKit), [apparmor, selinux, noLsm], WORKER_BASE],
  ["builder probe", builderProbe, [apparmor, selinux, noLsm], WORKER_BASE],
  ["node probe", nodeProbe, [apparmor, noLsm], WORKER_BASE],
  ["recipe volume reader", recipeReader, [apparmor], WORKER_BASE],
  ["gateway", gateway, [apparmor, selinux, noLsm], WORKER_BASE],
  ["gateway with its own limits", sizedGateway, [apparmor], "gateway (apparmor)"],
  ["server with output streamed", { ...server, streamsOutput: true }, [apparmor], SERVER_BASE],
  [
    "server with only a bridge address",
    bridged({ mode: "bridge", network: "alloco.inst1.prj", ipv4Address: "10.88.1.11" }),
    [apparmor],
    SERVER_BASE,
  ],
  [
    "server with only aliases",
    bridged({ mode: "bridge", network: "alloco.inst1.prj", aliases: ["survival", "smp"] }),
    [apparmor],
    SERVER_BASE,
  ],
];

const ID = "0123456789abcdef".repeat(4);
const HOST_BASE = Option.getOrThrow(UserNamespace.free([]));

const configOf = (resolved: Policy.Resolved) =>
  OciSpec.make({
    id: ID,
    resolved,
    image: { Entrypoint: ["image-entrypoint"], Cmd: ["image-command"], Env: ["PATH=/image/bin"] },
    mounts: Arr.flatMap(resolved.mounts, ({ kind, source, target, readOnly }) =>
      kind === "image"
        ? []
        : [{ source: kind === "volume" ? `/volumes/${source}` : source, target, readOnly }],
    ),
    etc: [{ source: "/run/alloco/etc/hosts", target: "/etc/hosts", readOnly: true }],
    images: Arr.flatMap(resolved.mounts, ({ kind, source, target }) =>
      kind === "image"
        ? [{ target, type: "overlay", source: "overlay", options: [`lowerdir=/${source}`] }]
        : [],
    ),
    hostBase: UserNamespace.mapsUsers(resolved) ? HOST_BASE : null,
    initPath: "/usr/bin/catatonit",
    architecture: "amd64",
  });

/** The seccomp profile is thousands of lines, so its digest stands in for it. */
const record = (spec: ContainerCreateSpec, node: Policy.NodeContext) => {
  const { linux, ...config } = configOf(Policy.resolve(spec, node));
  const { seccomp, ...confined } = linux;
  const profile =
    seccomp === undefined ? null : `sha256:${Crypto.sha256Hex(canonicalJson(seccomp))}`;
  const normalized = { ...config, linux: { ...confined, seccomp: profile } };
  return {
    specHash: Policy.specHash(spec),
    ociSha256: `sha256:${Crypto.sha256Hex(canonicalJson(normalized))}`,
    config: normalized,
  };
};

type Recorded = ReturnType<typeof record>;
type Config = Recorded["config"];
type Mount = Config["mounts"][number];

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const flatDiff = (
  base: unknown,
  target: unknown,
  prefix: string,
  out: Record<string, unknown>,
): Record<string, unknown> => {
  if (canonicalJson(base) === canonicalJson(target)) return out;
  if (!isPlainObject(base) || !isPlainObject(target)) {
    out[prefix] = target;
    return out;
  }
  const keys = new Set([...Object.keys(base), ...Object.keys(target)]);
  for (const key of keys) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (!(key in target)) out[path] = null;
    else if (!(key in base)) out[path] = target[key];
    else flatDiff(base[key], target[key], path, out);
  }
  return out;
};

const summarizeMounts = (baseMounts: Config["mounts"], targetMounts: Config["mounts"]) => {
  const byDest = (mounts: Config["mounts"]) =>
    new Map(mounts.map((mount) => [mount.destination, mount] as const));
  const baseByDest = byDest(baseMounts);
  const targetByDest = byDest(targetMounts);
  const added: Array<Mount> = [];
  const changed: Array<Mount> = [];
  for (const [dest, mount] of targetByDest) {
    const prev = baseByDest.get(dest);
    if (prev === undefined) added.push(mount);
    else if (canonicalJson(prev) !== canonicalJson(mount)) changed.push(mount);
  }
  const removed = [...baseByDest.keys()].filter((dest) => !targetByDest.has(dest));
  const summary: {
    added?: ReadonlyArray<Mount>;
    removed?: ReadonlyArray<string>;
    changed?: ReadonlyArray<Mount>;
  } = {};
  if (added.length > 0) summary.added = added;
  if (removed.length > 0) summary.removed = removed;
  if (changed.length > 0) summary.changed = changed;
  return summary;
};

const deltaOf = (baseConfig: Config, targetConfig: Config): Record<string, unknown> => {
  const delta = flatDiff(baseConfig, targetConfig, "", {});
  if ("mounts" in delta) {
    delta["mounts"] = summarizeMounts(baseConfig.mounts, targetConfig.mounts);
  }
  if ("linux.namespaces" in delta) {
    delta["linux.namespaces"] = targetConfig.linux.namespaces.map((ns) => ns.type);
  }
  return delta;
};

const recordAll = () => {
  const raw = new Map<string, { readonly recorded: Recorded; readonly base: string | null }>(
    Arr.flatMap(CASES, ([name, spec, nodes, explicitBase]) =>
      Arr.map(nodes, (node) => {
        const key = `${name} (${node.lsm})`;
        const apparmorPeer = `${name} (apparmor)`;
        const hasApparmorPeer = node.lsm !== "apparmor" && nodes.some((n) => n.lsm === "apparmor");
        const base = hasApparmorPeer ? apparmorPeer : explicitBase;
        return [key, { recorded: record(spec, node), base }] as const;
      }),
    ),
  );
  const baselines: Record<string, Recorded> = {};
  for (const name of BASELINES) {
    const entry = raw.get(name);
    if (entry === undefined) throw new Error(`Missing baseline ${name}`);
    baselines[name] = entry.recorded;
  }
  const variants: Record<
    string,
    {
      readonly base: string;
      readonly specHash: string;
      readonly ociSha256: string;
      readonly delta: Record<string, unknown>;
    }
  > = {};
  for (const [name, { recorded, base }] of raw) {
    if (BASELINE_SET.has(name)) continue;
    if (base === null) throw new Error(`Variant ${name} must name a baseline`);
    const baseEntry = raw.get(base);
    if (baseEntry === undefined) throw new Error(`Missing base ${base}`);
    variants[name] = {
      base,
      specHash: recorded.specHash,
      ociSha256: recorded.ociSha256,
      delta: deltaOf(baseEntry.recorded.config, recorded.config),
    };
  }
  return { baselines, variants };
};

describe("labs/containerd/PolicyGolden", () => {
  it("tells runc to run every kind of container as recorded", () => {
    // oxlint-disable-next-line effecttsgo/global-json -- a fixture this repository commits.
    const recorded: unknown = JSON.parse(NodeFS.readFileSync(FIXTURE, "utf8"));
    const actual = recordAll();
    assert.strictEqual(
      Object.keys(actual.baselines).length + Object.keys(actual.variants).length,
      39,
    );
    assert.deepStrictEqual(actual, recorded);
  });
});
