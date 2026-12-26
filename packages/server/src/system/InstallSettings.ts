import * as NodeNet from "node:net";

import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import type { BindMount } from "@alloco/runtime/engine/SelfObjects.ts";
import * as Record from "effect/Record";
import * as Result from "effect/Result";

import * as AddressPool from "#catalog/AddressPool.ts";
import * as GatewayPorts from "#domains/GatewayPorts.ts";

import type * as UpdateRecord from "./UpdateRecord.ts";

export const DEFAULT_ROOT = "/srv/alloco";
export const DEFAULT_NAME = "alloco";
export const DEFAULT_PORT = GatewayPorts.DEFAULT_PANEL;

/** Emptied at each boot, like everything the engine keeps in it. */
const STATE_DIR = "/run/alloco";

/** Raw `alloco install` flags with comma-separated list fields preserved. */
export interface Values {
  readonly root: string;
  readonly name: string;
  readonly port: number | undefined;
  readonly origins: string;
  readonly s3LoopbackOrigins: string;
  readonly nodeAddresses: string;
  /** `ALLOCO_ADDRESS_POOL`, or `""` for the node's default. */
  readonly addressPool: string;
  /** `ALLOCO_HTTP_PORT` and `ALLOCO_HTTPS_PORT`; `undefined` keeps the node's. */
  readonly httpPort: number | undefined;
  readonly httpsPort: number | undefined;
  readonly logDir: string | undefined;
}

const entriesOf = (list: string) => (list === "" ? [] : list.split(","));

const pathProblem = (flag: string, path: string) => {
  if (!path.startsWith("/") || path.endsWith("/")) {
    return `${flag} must be an absolute path without a trailing slash: ${path}`;
  }
  const segments = path.split("/").slice(1);
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return `${flag} must not hold ., .. or empty segments: ${path}`;
  }
  // `ctr --mount` splits on commas, and containerd reads a log's path as a URI.
  return /^[\w@+./-]+$/u.test(path)
    ? undefined
    : `${flag} may only use letters, digits and _ @ + . / -: ${path}`;
};

const within = (dir: string, path: string) => path === dir || path.startsWith(`${dir}/`);

/** A log directory is opened to other users: never the root, above it, or in it, which has its own. */
const logDirProblem = (root: string, logDir: string | undefined) => {
  if (logDir === undefined) return undefined;
  const malformed = pathProblem("--log-dir", logDir);
  if (malformed !== undefined) return malformed;
  return within(logDir, root) || within(root, logDir)
    ? `--log-dir must be outside --root: ${logDir}`
    : undefined;
};

const isContainerName = (name: string) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(name);

/**
 * Validates a bare `http(s)://host[:port][/]` origin for `ALLOCO_ORIGINS`.
 * Pre-validates the raw string because `URL` silently normalizes `http:host`, `/sub/..`,
 * backslashes, and surrounding whitespace.
 */
export const isOrigin = (text: string) => {
  if (!/^https?:\/\/[^/?#@\\\s]+\/?$/iu.test(text) || !URL.canParse(text)) return false;
  const bare = text.endsWith("/") ? text.slice(0, -1) : text;
  return new URL(text).port !== "0" && !bare.endsWith(":");
};

/** Accepts an IPv4 or IPv6 address valid in DNS answers (rejecting IPv6 zone IDs such as `%eth0`). */
export const isNodeAddress = (text: string) => NodeNet.isIP(text) !== 0 && !text.includes("%");

/** Empties a list that would otherwise keep the installed node's entries. */
const NO_ENTRIES = "none";

const listProblems = (
  flag: string,
  list: string,
  check: (entry: string) => boolean,
  wanted: string,
) =>
  (list === NO_ENTRIES ? [] : entriesOf(list))
    .filter((entry) => !check(entry))
    .map((entry) => `${flag}: '${entry}' is not ${wanted}`);

const isPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535;

const PORT_FLAGS = "--port, --http-port and --https-port";

const portProblems = ({ port, httpPort, httpsPort }: Values) => {
  const clash = GatewayPorts.clashOf({ panelPort: port, httpPort, httpsPort });
  return [
    ...[
      { flag: "--port", given: port },
      { flag: "--http-port", given: httpPort },
      { flag: "--https-port", given: httpsPort },
    ].flatMap(({ flag, given }) =>
      given === undefined || isPort(given) ? [] : [`${flag} is not a port: ${given}`],
    ),
    ...(clash === undefined ? [] : [`${PORT_FLAGS}: ${clash}`]),
  ];
};

export const problemsOf = (values: Values): ReadonlyArray<string> => [
  ...[pathProblem("--root", values.root), logDirProblem(values.root, values.logDir)].filter(
    (problem) => problem !== undefined,
  ),
  ...(isContainerName(values.name) ? [] : [`--name is not a container name: ${values.name}`]),
  ...portProblems(values),
  ...listProblems("--origins", values.origins, isOrigin, "an http:// or https:// origin"),
  ...listProblems(
    "--s3-loopback-origins",
    values.s3LoopbackOrigins,
    isOrigin,
    "an http:// or https:// origin",
  ),
  ...listProblems(
    "--node-addresses",
    values.nodeAddresses,
    isNodeAddress,
    "an IPv4 or IPv6 address",
  ),
  ...(values.addressPool === ""
    ? []
    : Result.match(AddressPool.parse(values.addressPool), {
        onFailure: (reason) => [`--address-pool: ${reason}`],
        onSuccess: () => [],
      })),
];

export interface Layout {
  readonly root: string;
  readonly dataDir: string;
  readonly launchFile: string;
  readonly volumesDir: string;
  readonly backupsDir: string;
  /** The engine's records of networks and volumes, and the servers' output. */
  readonly engineDir: string;
  /** In memory: sockets, managed files and network state. The node makes it at each start. */
  readonly stateDir: string;
  /** Holds the gateway's logs, `gateway`, and the node's output, `node`. */
  readonly logDir: string;
  readonly binDir: string;
  /** The `alloco` command on the host. */
  readonly binary: string;
}

export const layoutOf = (root: string, logDir?: string): Layout => ({
  root,
  dataDir: `${root}/data`,
  launchFile: `${root}/data/launch.json`,
  volumesDir: `${root}/volumes`,
  backupsDir: `${root}/backups`,
  engineDir: `${root}/engine`,
  stateDir:
    root === DEFAULT_ROOT ? STATE_DIR : `${STATE_DIR}-${Crypto.sha256Hex(root).slice(0, 20)}`,
  logDir: logDir ?? `${root}/logs`,
  binDir: `${root}/bin`,
  binary: `${root}/bin/alloco`,
});

const nodeLogs = (layout: Layout) => `${layout.logDir}/node`;

/**
 * Directories alloco owns, in creation order: private (0700) but for the `alloco` command and the
 * gateway's logs (0755), which a log shipper running as another user reads. A `--log-dir` of the operator's keeps its mode.
 */
export const ownDirectories = (layout: Layout) => [
  ...[layout.dataDir, layout.volumesDir, layout.backupsDir, layout.engineDir].map((path) => ({
    path,
    readable: false,
  })),
  { path: layout.binDir, readable: true },
  ...(layout.logDir === `${layout.root}/logs` ? [{ path: layout.logDir, readable: true }] : []),
  { path: nodeLogs(layout), readable: false },
  { path: `${layout.logDir}/gateway`, readable: true },
];

export interface Node {
  readonly layout: Layout;
  readonly name: string;
  readonly port: number;
  readonly containerdSocket: string;
  /** containerd's own directory, with images and root filesystems. */
  readonly storageDir: string;
  readonly builderImage: string | undefined;
  readonly gatewayImage: string | undefined;
  readonly nodeAddresses: string;
  readonly origins: string;
  readonly s3LoopbackOrigins: string;
  readonly addressPool: string;
  readonly httpPort?: number | undefined;
  readonly httpsPort?: number | undefined;
}

const definedOf = (env: Readonly<Record<string, string | undefined>>) =>
  Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== "",
    ),
  );

const RUN = "/run";

/**
 * Every path is the same inside as on the host: runc reads the ones the node gives it there. The
 * durable directories are mounted one by one, so the node does not start without its data disk.
 */
const mountsOf = ({ layout, containerdSocket, storageDir }: Node): ReadonlyArray<BindMount> => {
  const socketDir = containerdSocket.slice(0, containerdSocket.lastIndexOf("/"));
  const same = (path: string, readOnly = false) => ({ source: path, target: path, readOnly });
  return [
    ...[
      layout.dataDir,
      layout.volumesDir,
      layout.backupsDir,
      layout.engineDir,
      layout.logDir,
      storageDir,
      RUN,
      "/sys",
      ...(within(RUN, socketDir) ? [] : [socketDir]),
    ].map((path) => same(path)),
    same("/etc/hosts", true),
    same("/etc/resolv.conf", true),
  ];
};

/**
 * Builds `launch.json` from the installer's flags. Every env name set here, given or not, is the
 * installer's; any other name in `kept` (the current `launch.json`'s env) is the operator's and
 * stays as it is. What no flag names also stays as `kept` has it, and `none` empties a list: a
 * reconfiguration changes only what it is told to. Settings that moved into the app,
 * such as the gateway's limits, are no longer the installer's: the node imported them once.
 */
export const launchSettingsOf = (
  node: Node,
  kept: Readonly<Record<string, string>> = {},
): UpdateRecord.LaunchSettings => {
  const { layout } = node;
  const listOf = (given: string, name: string) => {
    if (given === NO_ENTRIES) return undefined;
    return given === "" ? kept[name] : given;
  };
  const owned: Record<string, string | undefined> = {
    ALLOCO_DATA_DIR: layout.dataDir,
    ALLOCO_PORT: String(node.port),
    ALLOCO_VOLUMES_DIR: layout.volumesDir,
    ALLOCO_BACKUPS_DIR: layout.backupsDir,
    ALLOCO_ENGINE_DIR: layout.engineDir,
    ALLOCO_STATE_DIR: layout.stateDir,
    ALLOCO_CONTAINERD_SOCKET: node.containerdSocket,
    ALLOCO_BUILDER_IMAGE: node.builderImage,
    ALLOCO_GATEWAY_IMAGE: node.gatewayImage,
    ALLOCO_GATEWAY_LOG_DIR: `${layout.logDir}/gateway`,
    ALLOCO_NODE_ADDRESSES: listOf(node.nodeAddresses, "ALLOCO_NODE_ADDRESSES"),
    ALLOCO_ORIGINS: listOf(node.origins, "ALLOCO_ORIGINS"),
    ALLOCO_S3_LOOPBACK_ORIGINS: listOf(node.s3LoopbackOrigins, "ALLOCO_S3_LOOPBACK_ORIGINS"),
    ALLOCO_ADDRESS_POOL: node.addressPool || kept["ALLOCO_ADDRESS_POOL"],
    [GatewayPorts.HTTP_VARIABLE]: node.httpPort?.toString() ?? kept[GatewayPorts.HTTP_VARIABLE],
    [GatewayPorts.HTTPS_VARIABLE]: node.httpsPort?.toString() ?? kept[GatewayPorts.HTTPS_VARIABLE],
  };
  const operator = Object.entries(kept).filter(([name]) => !Object.hasOwn(owned, name));
  return {
    name: node.name,
    env: { ...definedOf(owned), ...Object.fromEntries(operator) },
    mounts: mountsOf(node),
    logDir: nodeLogs(layout),
  };
};

/** The port and the log directory of an installed node, for a reconfiguration that names neither. */
export const keptPlaces = (env: Readonly<Record<string, string>> = {}) => ({
  port: Number(env["ALLOCO_PORT"] ?? DEFAULT_PORT),
  logDir: env["ALLOCO_GATEWAY_LOG_DIR"]?.replace(/\/gateway$/u, ""),
});

export const launchPorts = ({ env }: UpdateRecord.LaunchSettings) => {
  const portOf = (name: string, unset: number) => Number(env[name] ?? unset);
  return Result.mapError(
    GatewayPorts.parse({
      panelPort: portOf(GatewayPorts.PANEL_VARIABLE, DEFAULT_PORT),
      httpPort: portOf(GatewayPorts.HTTP_VARIABLE, GatewayPorts.DEFAULT.httpPort),
      httpsPort: portOf(GatewayPorts.HTTPS_VARIABLE, GatewayPorts.DEFAULT.httpsPort),
    }),
    (reason) => `${PORT_FLAGS}: ${reason}`,
  );
};

/** A release's gateway and builder images, set over the ones `settings` names; absent ones stay. */
export const withReleaseImages = (
  settings: UpdateRecord.LaunchSettings,
  images: {
    readonly gatewayImage?: string | undefined;
    readonly builderImage?: string | undefined;
  },
): UpdateRecord.LaunchSettings => ({
  ...settings,
  env: {
    ...settings.env,
    ...definedOf({
      ALLOCO_GATEWAY_IMAGE: images.gatewayImage,
      ALLOCO_BUILDER_IMAGE: images.builderImage,
    }),
  },
});

const isControl = (text: string) => {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
};

export const holdsControl = (settings: UpdateRecord.LaunchSettings) =>
  [
    settings.name,
    ...settings.mounts.map((mount) => mount.source),
    ...Object.keys(settings.env),
    ...Object.values(settings.env),
  ].some(isControl);

export const shellQuote = (word: string) =>
  /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

const COMMAND_ENV = new Set([
  "ALLOCO_DATA_DIR",
  "ALLOCO_PORT",
  "ALLOCO_VOLUMES_DIR",
  "ALLOCO_BACKUPS_DIR",
  "ALLOCO_SYSTEM_BACKUPS_DIR",
  "ALLOCO_ENGINE_DIR",
  "ALLOCO_STATE_DIR",
  "ALLOCO_CONTAINERD_SOCKET",
]);

/** What `alloco` commands on the host need to know about their node. */
export const commandEnvOf = ({ name, env }: UpdateRecord.LaunchSettings) => ({
  ALLOCO_CONTAINER: name,
  ...Record.filter(env, (_, key) => COMMAND_ENV.has(key)),
});

const rootAround = (dataDir: string) => /^(.+)\/data\/*$/u.exec(dataDir)?.[1];

const layoutAround = (dataDir: string) =>
  layoutOf(rootAround(dataDir) ?? dataDir.slice(0, dataDir.lastIndexOf("/")));

/** The directory of the host's `alloco`, beside the node's data directory. */
export const binDirOf = (dataDir: string) => layoutAround(dataDir).binDir;

/** The host's `alloco`, which knows its node without flags and may not be on the PATH. */
const binaryOf = (dataDir: string) => layoutAround(dataDir).binary;

/** The host's `alloco` as a shell takes it. A node that `alloco install` did not make has none beside it. */
export const hostCommandOf = (dataDir: string) =>
  rootAround(dataDir) === undefined ? "alloco" : shellQuote(binaryOf(dataDir));

/** Formats copy-pasteable operator commands for accessing, updating, and recovering the node. */
export const closingWords = (
  node: { readonly layout: Layout; readonly name: string; readonly port: number },
  bootstrapCode?: string,
) => {
  const { layout, name, port } = node;
  const codeFile = `${layout.dataDir}/bootstrap.code`;
  const firstAdmin =
    bootstrapCode !== undefined && bootstrapCode !== ""
      ? [
          `  First admin: ssh -L ${port}:127.0.0.1:${port} root@<this host>, then open`,
          `               http://127.0.0.1:${port}/bootstrap#code=${encodeURIComponent(bootstrapCode)}`,
          `               (single-use, also in ${codeFile}; rotates every 12 hours until used)`,
        ]
      : [
          `  First admin: ssh -L ${port}:127.0.0.1:${port} root@<this host>, then open`,
          `               http://127.0.0.1:${port}/bootstrap with the code in ${codeFile}`,
          "               (the node writes a fresh one every 12 hours until it is used)",
        ];
  return [
    "",
    `alloco runs as container ${name} on 127.0.0.1:${port}.`,
    "",
    ...firstAdmin,
    `  Commands:    ${layout.binary}, the same version as the node`,
    `  Stopped:     a crash or a reboot restarts it; after \`alloco node stop\`: alloco node start`,
    `  Logs:        alloco recover logs`,
    `  An update:   \`alloco update status\` says where it stands and what is next`,
    "  Updates:     Node › System in the panel, or with a release's manifest.json:",
    `               cp manifest.json ${layout.dataDir}/manifest.json`,
    `               alloco update run --container ${name} --manifest ${layout.dataDir}/manifest.json`,
    `  Recovery:    alloco recover doctor`,
  ];
};
