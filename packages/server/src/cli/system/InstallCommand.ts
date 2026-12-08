import { Command, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Str from "effect/String";

import { SelfContainers } from "#engine/SelfContainers.ts";
import * as SelfContainersLayer from "#engine/SelfContainers.ts";
import * as Host from "#host/Host.ts";
import { hostGid, hostUid } from "#host/Ownership.ts";
import * as Installer from "#system/Installer.ts";
import * as InstallSettings from "#system/InstallSettings.ts";
import * as Manifest from "#system/Manifest.ts";

import { usage } from "./Failure.ts";
import { valued } from "./Flags.ts";
import { type InitCommand, liveInit, refuseInsideNode } from "./Init.ts";

const fromEnv = (name: string, metavar: string, description: string, variable: string) =>
  valued(name, metavar, `${description} (or ${variable})`).pipe(
    Flag.withFallbackConfig(Config.String(variable)),
    Flag.optional,
    Flag.map(Option.filter(Str.isNonEmpty)),
  );

const listFromEnv = (name: string, description: string, variable: string) =>
  fromEnv(name, "LIST", `${description}, comma-separated`, variable).pipe(
    Flag.map(Option.getOrElse(() => "")),
  );

const flags = {
  image: fromEnv("image", "IMAGE", "alloco image (wins over the manifest's)", "ALLOCO_IMAGE"),
  manifest: fromEnv("manifest", "FILE", "Release manifest naming the images", "ALLOCO_MANIFEST"),
  builderImage: fromEnv(
    "builder-image",
    "IMAGE",
    "Rootless BuildKit image for Git builds; pull a private one on the host first",
    "ALLOCO_BUILDER_IMAGE",
  ),
  gatewayImage: fromEnv(
    "gateway-image",
    "IMAGE",
    "Gateway image for the managed gateway; pull a private one on the host first",
    "ALLOCO_GATEWAY_IMAGE",
  ),
  nodeAddresses: listFromEnv(
    "node-addresses",
    "Public addresses domains resolve to",
    "ALLOCO_NODE_ADDRESSES",
  ),
  origins: listFromEnv("origins", "Panel origins besides loopback", "ALLOCO_ORIGINS"),
  s3LoopbackOrigins: listFromEnv(
    "s3-loopback-origins",
    "S3 origins on loopback or a Docker bridge that backups may reach",
    "ALLOCO_S3_LOOPBACK_ORIGINS",
  ),
  addressPool: fromEnv(
    "address-pool",
    "CIDR",
    "Private IPv4 /16 new projects' networks come from (default: 10.42.0.0/16)",
    "ALLOCO_ADDRESS_POOL",
  ).pipe(Flag.map(Option.getOrElse(() => ""))),
  usernsOffset: fromEnv(
    "userns-offset",
    "N",
    "userns-remap subordinate id start",
    "ALLOCO_USERNS_OFFSET",
  ),
  gatewayCpuMillis: fromEnv(
    "gateway-cpu-millis",
    "N",
    `Gateway CPU limit in thousandths of a CPU (default: ${InstallSettings.GATEWAY_LIMITS.cpuMillis.fallback})`,
    InstallSettings.GATEWAY_LIMITS.cpuMillis.variable,
  ),
  gatewayMemoryMib: fromEnv(
    "gateway-memory-mib",
    "N",
    `Gateway memory limit in MiB (default: ${InstallSettings.GATEWAY_LIMITS.memoryMib.fallback})`,
    InstallSettings.GATEWAY_LIMITS.memoryMib.variable,
  ),
  root: valued("root", "DIR", `Node data root (default: ${InstallSettings.DEFAULT_ROOT})`).pipe(
    Flag.withDefault(InstallSettings.DEFAULT_ROOT),
  ),
  logDir: valued(
    "log-dir",
    "DIR",
    "Where the gateway's logs go, in DIR/gateway, readable by any user (default: ROOT/logs)",
  ).pipe(Flag.optional),
  name: valued(
    "name",
    "NAME",
    `Node container name (default: ${InstallSettings.DEFAULT_NAME})`,
  ).pipe(Flag.withDefault(InstallSettings.DEFAULT_NAME)),
  port: Flag.Int("port").pipe(
    Flag.withDescription(`Loopback port (default: ${InstallSettings.DEFAULT_PORT})`),
    Flag.withMetavar("PORT"),
    Flag.withDefault(InstallSettings.DEFAULT_PORT),
  ),
  reconfigure: Flag.Boolean("reconfigure").pipe(
    Flag.withDescription("Replace launch.json and the node container"),
    Flag.withDefault(false),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Change nothing: launch.json on stdout, steps on stderr"),
    Flag.withDefault(false),
  ),
  hostPrefix: valued(
    "host-prefix",
    "DIR",
    "Where the host's paths are bound (set by install.sh)",
  ).pipe(Flag.withDefault("")),
  dockerSocket: valued(
    "docker-socket",
    "PATH",
    "The Docker socket's host path (set by install.sh; default: /var/run/docker.sock, resolved)",
  ).pipe(Flag.optional),
};

type Args = Command.Command.Config.Infer<typeof flags>;

export type Platform = (socketPath: string) => Layer.Layer<Host.Host | SelfContainers>;

const live: Platform = (socketPath) =>
  Layer.mergeAll(Host.layer(), SelfContainersLayer.layer({ socketPath }));

const DEFAULT_SOCKET = "/var/run/docker.sock";

/** Resolves the real socket path so binding its parent directory never pins the container to a stale symlink. */
const socketOf = Effect.fn("InstallCommand.socketOf")(function* (args: Args) {
  if (Option.isSome(args.dockerSocket)) return args.dockerSocket.value;
  if (args.hostPrefix !== "") return DEFAULT_SOCKET;
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(DEFAULT_SOCKET).pipe(Effect.orElseSucceed(() => DEFAULT_SOCKET));
});

const manifestOf = Effect.fn("InstallCommand.manifestOf")(function* (file: Option.Option<string>) {
  if (Option.isNone(file)) return undefined;
  const manifest = yield* Manifest.read(file.value).pipe(
    Effect.catchTags({ ManifestUnreadable: (error) => usage(error.message) }),
  );
  yield* Console.error(`manifest ${manifest.version}: ${file.value}`);
  return manifest;
});

const runInstall = Effect.fn("InstallCommand.runInstall")(function* (
  args: Args,
  platform: Platform,
  init: InitCommand,
) {
  yield* refuseInsideNode(init, "alloco install");
  const problems = InstallSettings.problemsOf({
    ...args,
    usernsOffset: Option.getOrUndefined(args.usernsOffset),
    logDir: Option.getOrUndefined(args.logDir),
    gatewayCpuMillis: Option.getOrUndefined(args.gatewayCpuMillis),
    gatewayMemoryMib: Option.getOrUndefined(args.gatewayMemoryMib),
  });
  if (problems.length > 0) return yield* usage(problems.join("\n"));
  const manifest = yield* manifestOf(args.manifest);
  const image = Option.getOrUndefined(args.image) ?? manifest?.images.alloco;
  if (image === undefined) {
    return yield* usage("--image or --manifest (or ALLOCO_IMAGE or ALLOCO_MANIFEST) is required");
  }
  const gatewayImage =
    Option.getOrUndefined(args.gatewayImage) ?? Manifest.imageOf(manifest?.images.gateway);
  // Domain DNS checks require every A/AAAA record to match node addresses or Cloudflare ranges.
  if (gatewayImage !== undefined && args.nodeAddresses === "") {
    yield* Console.error(
      "warning: a gateway image without --node-addresses: a domain not proxied by Cloudflare never passes its DNS check; give this host's public addresses",
    );
  }
  const dockerSocket = yield* socketOf(args);
  const launch = yield* Installer.install({
    ...args,
    image,
    manifest,
    gatewayImage,
    builderImage:
      Option.getOrUndefined(args.builderImage) ?? Manifest.imageOf(manifest?.images.builder),
    usernsOffset: Option.getOrUndefined(args.usernsOffset),
    logDir: Option.getOrUndefined(args.logDir),
    gatewayCpuMillis: Option.getOrUndefined(args.gatewayCpuMillis),
    gatewayMemoryMib: Option.getOrUndefined(args.gatewayMemoryMib),
    dockerSocket,
    owner: { uid: hostUid(process.getuid?.() ?? 0), gid: hostGid(process.getgid?.() ?? 0) },
  }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the engine socket is a flag.
    Effect.provide(platform(`${args.hostPrefix}${dockerSocket}`)),
  );
  if (args.dryRun) yield* Console.log(launch);
});

export const installCommand = (platform: Platform = live, init: InitCommand = liveInit) =>
  Command.make("install", flags, (args) => runInstall(args, platform, init)).pipe(
    Command.withDescription(
      "Install or reconfigure the node on this Docker host (install.sh runs this)",
    ),
  );
