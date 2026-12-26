import * as SelfContainers from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import * as Host from "@alloco/runtime/host/Host.ts";
import { hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import { Command, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Str from "effect/String";

import * as GatewayPorts from "#domains/GatewayPorts.ts";

import * as Installer from "../Installer.ts";
import * as InstallSettings from "../InstallSettings.ts";
import * as Manifest from "../Manifest.ts";
import { usage } from "./Failure.ts";
import { socket, valued } from "./Flags.ts";
import { refuseInsideNode } from "./Init.ts";

const fromEnv = (name: string, metavar: string, description: string, variable: string) =>
  valued(name, metavar, `${description} (or ${variable})`).pipe(
    Flag.withFallbackConfig(Config.String(variable)),
    Flag.optional,
    Flag.map(Option.filter(Str.isNonEmpty)),
  );

const listFromEnv = (name: string, description: string, variable: string) =>
  fromEnv(
    name,
    "LIST",
    `${description}, comma-separated, or none (default: the installed node's)`,
    variable,
  ).pipe(Flag.map(Option.getOrElse(() => "")));

const portFromEnv = (name: string, description: string, variable: string) =>
  Flag.Int(name).pipe(
    Flag.withDescription(`${description} (or ${variable})`),
    Flag.withMetavar("PORT"),
    Flag.withFallbackConfig(Config.Int(variable)),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  );

const flags = {
  image: fromEnv(
    "image",
    "IMAGE",
    "alloco image (wins over the manifest's; default: the installed node's)",
    "ALLOCO_IMAGE",
  ),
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
    "S3 origins on loopback or a server's network that backups may reach",
    "ALLOCO_S3_LOOPBACK_ORIGINS",
  ),
  addressPool: fromEnv(
    "address-pool",
    "CIDR",
    "Private IPv4 /16 new projects' networks come from (default: the installed node's, or 10.42.0.0/16)",
    "ALLOCO_ADDRESS_POOL",
  ).pipe(Flag.map(Option.getOrElse(() => ""))),
  httpPort: portFromEnv(
    "http-port",
    `Host port the gateway serves HTTP on; the installed node's, or ${GatewayPorts.DEFAULT.httpPort}, unless given`,
    GatewayPorts.HTTP_VARIABLE,
  ),
  httpsPort: portFromEnv(
    "https-port",
    `Host port the gateway serves HTTPS on; the installed node's, or ${GatewayPorts.DEFAULT.httpsPort}, unless given`,
    GatewayPorts.HTTPS_VARIABLE,
  ),
  root: valued("root", "DIR", `Node data root (default: ${InstallSettings.DEFAULT_ROOT})`).pipe(
    Flag.withFallbackConfig(
      Config.NonEmptyString("ALLOCO_ROOT").pipe(Config.withDefault(InstallSettings.DEFAULT_ROOT)),
    ),
  ),
  logDir: valued(
    "log-dir",
    "DIR",
    "Where logs go: the gateway's in DIR/gateway, readable by any user, and the node's in DIR/node (default: the installed node's, or ROOT/logs)",
  ).pipe(Flag.optional),
  name: valued(
    "name",
    "NAME",
    `Node container name (default: ${InstallSettings.DEFAULT_NAME})`,
  ).pipe(
    Flag.withFallbackConfig(
      Config.NonEmptyString("ALLOCO_CONTAINER").pipe(
        Config.withDefault(InstallSettings.DEFAULT_NAME),
      ),
    ),
  ),
  port: Flag.Int("port").pipe(
    Flag.withDescription(
      `Loopback port (default: the installed node's, or ${InstallSettings.DEFAULT_PORT})`,
    ),
    Flag.withMetavar("PORT"),
    Flag.withFallbackConfig(Config.Int("ALLOCO_PORT")),
    Flag.optional,
    Flag.map(Option.getOrUndefined),
  ),
  reconfigure: Flag.Boolean("reconfigure").pipe(
    Flag.withDescription("Replace launch.json and the node container"),
    Flag.withDefault(false),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Change nothing: launch.json on stdout, steps on stderr"),
    Flag.withDefault(false),
  ),
  socket,
};

type Args = Command.Command.Config.Infer<typeof flags>;

export type Platform = (
  socketPath: string,
) => Layer.Layer<Host.Host | SelfContainers.SelfContainers>;

const live: Platform = (socketPath) =>
  Layer.mergeAll(Host.layer(), SelfContainers.layer({ socketPath }));

/** The node mounts the socket's directory, which a link could leave without it. */
const socketOf = Effect.fn("InstallCommand.socketOf")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(path).pipe(Effect.orElseSucceed(() => path));
});

const manifestOf = Effect.fn("InstallCommand.manifestOf")(function* (file: Option.Option<string>) {
  if (Option.isNone(file)) return undefined;
  const manifest = yield* Manifest.read(file.value).pipe(
    Effect.catchTags({ ManifestUnreadable: (error) => usage(error.message) }),
  );
  yield* Console.error(`manifest ${manifest.version}: ${file.value}`);
  return manifest;
});

/** The image of the node called `name`, which a reconfiguration without an image keeps. */
const runningImage = Effect.fn("InstallCommand.runningImage")(function* (name: string) {
  const containers = yield* SelfContainers.SelfContainers;
  const node = yield* containers.inspect(name);
  return Option.getOrUndefined(Option.map(node, ({ imageId }) => imageId));
});

const runInstall = Effect.fn("InstallCommand.runInstall")(function* (
  args: Args,
  platform: Platform,
) {
  yield* refuseInsideNode("install", "install.sh");
  const problems = InstallSettings.problemsOf({
    ...args,
    logDir: Option.getOrUndefined(args.logDir),
  });
  if (problems.length > 0) return yield* usage(problems.join("\n"));
  const manifest = yield* manifestOf(args.manifest);
  const containerdSocket = yield* socketOf(args.socket);
  const given = Option.getOrUndefined(args.image) ?? manifest?.images.alloco;
  const image =
    given ??
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the engine socket is a flag.
    (yield* runningImage(args.name).pipe(Effect.provide(platform(containerdSocket))));
  if (image === undefined) {
    return yield* usage(
      `--image or --manifest (or ALLOCO_IMAGE or ALLOCO_MANIFEST) is required: no container is named ${args.name}`,
    );
  }
  const gatewayImage =
    Option.getOrUndefined(args.gatewayImage) ?? Manifest.imageOf(manifest?.images.gateway);
  // Domain DNS checks require every A/AAAA record to match node addresses or Cloudflare ranges.
  if (gatewayImage !== undefined && args.nodeAddresses === "" && !args.reconfigure) {
    yield* Console.error(
      "warning: a gateway image without --node-addresses: a domain not proxied by Cloudflare never passes its DNS check; give this host's public addresses",
    );
  }
  const launch = yield* Installer.install({
    ...args,
    image,
    keepsImage: given === undefined,
    manifest,
    gatewayImage: Option.getOrUndefined(args.gatewayImage),
    builderImage: Option.getOrUndefined(args.builderImage),
    logDir: Option.getOrUndefined(args.logDir),
    containerdSocket,
    owner: { uid: hostUid(process.getuid?.() ?? 0), gid: hostGid(process.getgid?.() ?? 0) },
  }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the engine socket is a flag.
    Effect.provide(platform(containerdSocket)),
  );
  if (args.dryRun) yield* Console.log(launch);
});

export const installCommand = (platform: Platform = live) =>
  Command.make("install", flags, (args) => runInstall(args, platform)).pipe(
    Command.withDescription(
      "Install or reconfigure the node on this containerd host (install.sh runs this)",
    ),
  );
