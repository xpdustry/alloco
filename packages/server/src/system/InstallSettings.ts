import * as NodeNet from "node:net";

import { Ownership } from "@alloco/contract";
import * as Result from "effect/Result";

import * as AddressPool from "#catalog/AddressPool.ts";
import * as Crypto from "#crypto/Crypto.ts";
import * as GatewayLimits from "#gateway/Limits.ts";
import { HOST_SUBORDINATE_IDS } from "#host/NodeInspection.ts";

import type * as UpdateRecord from "./UpdateRecord.ts";

export const DEFAULT_ROOT = "/srv/alloco";
export const DEFAULT_NAME = "alloco";
export const DEFAULT_PORT = 4180;

const CGROUP_ROOT = "/host/sys/fs/cgroup";
const DOCKER_SOCKET_MOUNT = "/host/docker-sock";
/** Where the node sees the gateway's socket and log directories, whatever `--root` is: `sun_path` stays short. */
const RUN_MOUNT = "/run/alloco";
const LOG_MOUNT = "/var/log/alloco";
/** Beside `RUN_MOUNT`, not in it: the node sees it at the host's own path, for Docker to bind. */
const MANAGED_DIR = "/run/alloco-managed";
/** Docker's default seccomp profile allows `quotactl_fd` (used for project quotas) only with `SYS_ADMIN`. */
const CAPABILITIES = ["SYS_ADMIN"];

/** Raw `alloco install` flags with comma-separated list fields preserved. */
export interface Values {
  readonly root: string;
  readonly name: string;
  readonly port: number;
  readonly origins: string;
  readonly s3LoopbackOrigins: string;
  readonly nodeAddresses: string;
  /** `ALLOCO_ADDRESS_POOL`, or `""` for the node's default. */
  readonly addressPool: string;
  readonly usernsOffset: string | undefined;
  readonly logDir: string | undefined;
  readonly gatewayCpuMillis: string | undefined;
  readonly gatewayMemoryMib: string | undefined;
}

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const dirname = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

const entriesOf = (list: string) => (list === "" ? [] : list.split(","));

const pathProblem = (flag: string, path: string) => {
  if (!path.startsWith("/") || path.endsWith("/")) {
    return `${flag} must be an absolute path without a trailing slash: ${path}`;
  }
  const segments = path.split("/").slice(1);
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return `${flag} must not hold ., .. or empty segments: ${path}`;
  }
  // Docker's --volume syntax splits on colons.
  if (path.includes(":")) return `${flag} must not hold a colon: ${path}`;
  return undefined;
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

const listProblems = (
  flag: string,
  list: string,
  check: (entry: string) => boolean,
  wanted: string,
) =>
  entriesOf(list)
    .filter((entry) => !check(entry))
    .map((entry) => `${flag}: '${entry}' is not ${wanted}`);

export const problemsOf = (values: Values): ReadonlyArray<string> => [
  ...[pathProblem("--root", values.root), logDirProblem(values.root, values.logDir)].filter(
    (problem) => problem !== undefined,
  ),
  ...(isContainerName(values.name) ? [] : [`--name is not a container name: ${values.name}`]),
  ...(Number.isInteger(values.port) && values.port >= 1 && values.port <= 65535
    ? []
    : [`--port is not a port: ${values.port}`]),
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
  ...(values.usernsOffset === undefined || isUsernsOffset(values.usernsOffset)
    ? []
    : [`--userns-offset is not a subordinate id whose range fits 32 bits: ${values.usernsOffset}`]),
  ...limitProblems("--gateway-cpu-millis", GATEWAY_LIMITS.cpuMillis, values.gatewayCpuMillis),
  ...limitProblems("--gateway-memory-mib", GATEWAY_LIMITS.memoryMib, values.gatewayMemoryMib),
];

/** The gateway limits `alloco install` takes, with the bounds boot enforces. */
export const GATEWAY_LIMITS = {
  cpuMillis: GatewayLimits.CPU_MILLIS,
  memoryMib: GatewayLimits.MEMORY_MIB,
} as const;

const limitProblems = (flag: string, limit: GatewayLimits.Limit, value: string | undefined) =>
  value === undefined || GatewayLimits.allows(limit, value)
    ? []
    : [`${flag} is not a whole number from ${limit.minimum} to ${limit.maximum}: ${value}`];

export const isUsernsOffset = (text: string) =>
  /^\d+$/u.test(text) && Ownership.isUsernsOffset(Number(text));

export interface Layout {
  readonly root: string;
  readonly dataDir: string;
  readonly launchFile: string;
  readonly volumesDir: string;
  /**
   * Read-only bind sources for files outside volumes. Docker recreates this directory under
   * the host's /run after a reboot, and Alloco renders the files at the next start.
   */
  readonly managedDir: string;
  readonly backupsDir: string;
  /** Holds the gateway's admin socket directory, `gateway`. */
  readonly runDir: string;
  /** Holds the gateway's logs, `gateway`; `${root}/logs` unless `--log-dir` names another. */
  readonly logDir: string;
}

export const layoutOf = (root: string, logDir?: string): Layout => ({
  root,
  dataDir: `${root}/data`,
  launchFile: `${root}/data/launch.json`,
  volumesDir: `${root}/volumes`,
  managedDir:
    root === DEFAULT_ROOT ? MANAGED_DIR : `${MANAGED_DIR}-${Crypto.sha256Hex(root).slice(0, 20)}`,
  backupsDir: `${root}/backups`,
  runDir: `${root}/run`,
  logDir: logDir ?? `${root}/logs`,
});

/**
 * Directories alloco owns, in creation order: private (0700) but for the gateway's logs (0755),
 * which a log shipper running as another user reads. A `--log-dir` of the operator's keeps its mode.
 * The managed directory is not among them: it is in memory, made at each start of the node.
 */
export const ownDirectories = (layout: Layout) => [
  ...[
    layout.dataDir,
    layout.volumesDir,
    layout.backupsDir,
    layout.runDir,
    `${layout.runDir}/gateway`,
  ].map((path) => ({ path, readable: false })),
  ...(layout.logDir === `${layout.root}/logs` ? [{ path: layout.logDir, readable: true }] : []),
  { path: `${layout.logDir}/gateway`, readable: true },
];

export interface Node {
  readonly layout: Layout;
  readonly name: string;
  readonly port: number;
  readonly dockerSocket: string;
  readonly builderImage: string | undefined;
  readonly gatewayImage: string | undefined;
  readonly nodeAddresses: string;
  readonly origins: string;
  readonly s3LoopbackOrigins: string;
  readonly addressPool: string;
  readonly usernsOffset: string | undefined;
  readonly gatewayCpuMillis: string | undefined;
  readonly gatewayMemoryMib: string | undefined;
  /** Which of the host's `/etc/subuid` and `/etc/subgid` exist, for Node › Health to read. */
  readonly subordinateIds: { readonly uid: boolean; readonly gid: boolean };
}

const definedOf = (env: Readonly<Record<string, string | undefined>>) =>
  Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== "",
    ),
  );

/**
 * Builds `launch.json` from the installer's flags. Every env name set here, given or not, is the
 * installer's; any other name in `kept` (the current `launch.json`'s env) is the operator's and
 * stays as it is. The address pool and the gateway's limits also stay as `kept` has them when no
 * flag names them: a reinstall that dropped the pool would move new projects to another subnet.
 */
export const launchSettingsOf = (
  node: Node,
  kept: Readonly<Record<string, string>> = {},
): UpdateRecord.LaunchSettings => {
  const { layout } = node;
  const owned: Record<string, string | undefined> = {
    ALLOCO_DATA_DIR: "/data",
    ALLOCO_PORT: String(node.port),
    ALLOCO_VOLUMES_DIR: layout.volumesDir,
    ALLOCO_MANAGED_DIR: layout.managedDir,
    ALLOCO_BACKUPS_DIR: layout.backupsDir,
    ALLOCO_CGROUP_ROOT: CGROUP_ROOT,
    ALLOCO_DOCKER_SOCKET: `${DOCKER_SOCKET_MOUNT}/${basename(node.dockerSocket)}`,
    ALLOCO_BUILDER_IMAGE: node.builderImage,
    ALLOCO_GATEWAY_IMAGE: node.gatewayImage,
    ALLOCO_GATEWAY_SOCKET_DIR: `${layout.runDir}/gateway`,
    ALLOCO_GATEWAY_LOG_DIR: `${layout.logDir}/gateway`,
    ALLOCO_NODE_ADDRESSES: node.nodeAddresses,
    ALLOCO_ORIGINS: node.origins,
    ALLOCO_S3_LOOPBACK_ORIGINS: node.s3LoopbackOrigins,
    ALLOCO_ADDRESS_POOL: node.addressPool || kept["ALLOCO_ADDRESS_POOL"],
    ALLOCO_USERNS_OFFSET: node.usernsOffset,
    [GATEWAY_LIMITS.cpuMillis.variable]:
      node.gatewayCpuMillis ?? kept[GATEWAY_LIMITS.cpuMillis.variable],
    [GATEWAY_LIMITS.memoryMib.variable]:
      node.gatewayMemoryMib ?? kept[GATEWAY_LIMITS.memoryMib.variable],
  };
  const operator = Object.entries(kept).filter(([name]) => !Object.hasOwn(owned, name));
  return {
    name: node.name,
    env: { ...definedOf(owned), ...Object.fromEntries(operator) },
    binds: [
      `${layout.dataDir}:/data`,
      `${layout.volumesDir}:${layout.volumesDir}`,
      `${layout.managedDir}:${layout.managedDir}`,
      `${layout.backupsDir}:${layout.backupsDir}`,
      `${layout.runDir}:${RUN_MOUNT}`,
      `${layout.logDir}:${LOG_MOUNT}`,
      `/sys/fs/cgroup:${CGROUP_ROOT}:ro`,
      // dockerd on unix:// unlinks and recreates its socket at every start (only systemd's fd:// keeps
      // it): binding the parent directory, not the socket file, reaches a restarted daemon again.
      `${dirname(node.dockerSocket)}:${DOCKER_SOCKET_MOUNT}:ro`,
      // Only files that exist: Docker would make a missing bind source a directory.
      ...(node.subordinateIds.uid ? [`/etc/subuid:${HOST_SUBORDINATE_IDS.uid}:ro`] : []),
      ...(node.subordinateIds.gid ? [`/etc/subgid:${HOST_SUBORDINATE_IDS.gid}:ro`] : []),
    ],
    networkMode: "host",
    usernsMode: "host",
    capAdd: CAPABILITIES,
  };
};

/** Only migrate the installer’s original bind. The updater keeps the old settings for rollback. */
export const migrateManagedBind = (
  settings: UpdateRecord.LaunchSettings,
): UpdateRecord.LaunchSettings => {
  const volumes = settings.env["ALLOCO_VOLUMES_DIR"];
  if (volumes === undefined || !volumes.endsWith("/volumes")) return settings;
  const root = volumes.slice(0, -"/volumes".length);
  const old = `${root}/managed`;
  const bind = `${old}:${old}`;
  if (settings.env["ALLOCO_MANAGED_DIR"] !== old || !settings.binds.includes(bind)) return settings;
  const { managedDir } = layoutOf(root);
  return {
    ...settings,
    env: { ...settings.env, ALLOCO_MANAGED_DIR: managedDir },
    binds: settings.binds.map((entry) => (entry === bind ? `${managedDir}:${managedDir}` : entry)),
  };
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
    ...settings.binds,
    ...Object.keys(settings.env),
    ...Object.values(settings.env),
  ].some(isControl);

export const shellQuote = (word: string) =>
  /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

export const logsCommand = (layout: Layout, image: string) =>
  `docker run --rm -v ${shellQuote(`${layout.dataDir}:/data:ro`)} ${shellQuote(image)} alloco recover logs --data-dir /data --tail 200`;

/**
 * Formats copy-pasteable operator commands for accessing, updating, and recovering the node.
 * The updater replaces the node container, so it runs in its own container from the new release
 * image rather than via `docker exec`.
 */
export const closingWords = (
  node: { readonly layout: Layout; readonly name: string; readonly port: number },
  dockerSocket: string,
  image: string,
  bootstrapCode?: string,
) => {
  const { layout, name, port } = node;
  const q = shellQuote;
  const socketDir = dirname(dockerSocket);
  const socket = `${DOCKER_SOCKET_MOUNT}/${basename(dockerSocket)}`;
  const offline = [
    `docker run --rm --network host --userns host -v ${q(`${layout.dataDir}:/data`)} \\`,
    `                 -v ${q(`${socketDir}:${DOCKER_SOCKET_MOUNT}:ro`)} \\`,
    `                 -e ${q(`ALLOCO_DOCKER_SOCKET=${socket}`)} \\`,
  ];
  const firstAdmin =
    bootstrapCode !== undefined && bootstrapCode !== ""
      ? [
          `  First admin: ssh -L ${port}:127.0.0.1:${port} root@<this host>, then open`,
          `               http://127.0.0.1:${port}/bootstrap#code=${encodeURIComponent(bootstrapCode)}`,
          `               (single-use, also in ${q(`${layout.dataDir}/bootstrap.code`)}; rotates every 12 hours until used)`,
        ]
      : [
          `  First admin: ssh -L ${port}:127.0.0.1:${port} root@<this host>, then open`,
          `               http://127.0.0.1:${port}/bootstrap with the code in ${q(`${layout.dataDir}/bootstrap.code`)}`,
          "               (the node writes a fresh one every 12 hours until it is used)",
        ];
  return [
    "",
    `alloco runs as container ${name} on 127.0.0.1:${port}.`,
    "",
    ...firstAdmin,
    `  Stopped:     a crash or a reboot restarts it; after \`docker stop\` or \`kill\`: docker start ${q(name)}`,
    `  Logs:        docker logs ${q(name)}; if entries are missing, read the node's own log:`,
    `               ${logsCommand(layout, image)}`,
    "  An update:   `alloco update status`, run as below, says where it stands and what is next",
    "  Updates:     manifest=/path/to/manifest.json image='REPLACE_WITH_ITS_IMAGES_ALLOCO'",
    `               ${offline.join("\n")}`,
    `                 -v "$manifest:/manifest.json:ro" "$image" \\`,
    `                 alloco update run --container ${q(name)} --manifest /manifest.json`,
    // Bind each directory at its host path so doctor's suggested fixes print real host paths and volume checks see the mounted roots.
    `  Recovery:    docker run --rm -i --network host --userns host \\`,
    `                 -v ${q(`${layout.dataDir}:${layout.dataDir}`)} -e ${q(`ALLOCO_DATA_DIR=${layout.dataDir}`)} \\`,
    `                 -v ${q(`${layout.backupsDir}:${layout.backupsDir}`)} -e ${q(`ALLOCO_BACKUPS_DIR=${layout.backupsDir}`)} \\`,
    `                 -v ${q(`${layout.volumesDir}:${layout.volumesDir}:ro`)} -e ${q(`ALLOCO_VOLUMES_DIR=${layout.volumesDir}`)} \\`,
    // Mount the engine socket so doctor can inspect the node container's restart policy and Docker logs.
    `                 -v ${q(`${socketDir}:${DOCKER_SOCKET_MOUNT}:ro`)} -e ${q(`ALLOCO_DOCKER_SOCKET=${socket}`)} \\`,
    `                 ${q(image)} alloco recover doctor`,
  ];
};
