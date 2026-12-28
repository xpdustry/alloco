import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

import { containerCgroup } from "../Cgroups.ts";
import * as Policy from "../ContainerPolicy.ts";
import { prefixEperm } from "../Seccomp.ts";
import * as AppArmor from "./AppArmor.ts";
import type { ContainerConfig } from "./Oci.ts";
import * as OciSeccomp from "./OciSeccomp.ts";
import * as UserNamespace from "./UserNamespace.ts";

export const DEFAULT_PATH = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const INIT_TARGET = "/dev/init";
const HOSTNAME_LENGTH = 12;
const hostnameOf = (id: string) => id.slice(0, HOSTNAME_LENGTH);

const MASKED_PATHS = [
  "/proc/acpi",
  "/proc/asound",
  "/proc/interrupts",
  "/proc/kcore",
  "/proc/keys",
  "/proc/latency_stats",
  "/proc/sched_debug",
  "/proc/scsi",
  "/proc/timer_list",
  "/proc/timer_stats",
  "/sys/devices/virtual/powercap",
  "/sys/firmware",
];
const READONLY_PATHS = ["/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"];

const Mapping = Schema.Struct({
  containerID: Schema.Int,
  hostID: Schema.Int,
  size: Schema.Int,
});

const Mount = Schema.Struct({
  destination: Schema.String,
  type: Schema.String,
  source: Schema.String,
  options: Schema.Array(Schema.String),
  uidMappings: Schema.optionalKey(Schema.Array(Mapping)),
  gidMappings: Schema.optionalKey(Schema.Array(Mapping)),
});
type Mount = typeof Mount.Type;

export const Resources = Schema.Struct({
  devices: Schema.optionalKey(
    Schema.Array(Schema.Struct({ allow: Schema.Boolean, access: Schema.String })),
  ),
  memory: Schema.Struct({ limit: Schema.Int, swap: Schema.Int }),
  cpu: Schema.Struct({ quota: Schema.Int, period: Schema.Int }),
  pids: Schema.Struct({ limit: Schema.Int }),
});
export type Resources = typeof Resources.Type;

export const Process = Schema.Struct({
  terminal: Schema.Boolean,
  user: Schema.Struct({
    uid: Schema.Int,
    gid: Schema.Int,
    additionalGids: Schema.Array(Schema.Int),
  }),
  args: Schema.Array(Schema.String),
  env: Schema.Array(Schema.String),
  cwd: Schema.String,
  capabilities: Schema.Struct({
    bounding: Schema.Array(Schema.String),
    effective: Schema.Array(Schema.String),
    permitted: Schema.Array(Schema.String),
  }),
  rlimits: Schema.Array(Schema.Struct({ type: Schema.String, hard: Schema.Int, soft: Schema.Int })),
  noNewPrivileges: Schema.Boolean,
  oomScoreAdj: Schema.Int,
  apparmorProfile: Schema.optionalKey(Schema.String),
});
export type Process = typeof Process.Type;

/** The part of the OCI runtime spec (v1.2) alloco writes, and reads back to update a container. */
export const Spec = Schema.Struct({
  ociVersion: Schema.String,
  process: Process,
  root: Schema.Struct({ path: Schema.String, readonly: Schema.Boolean }),
  hostname: Schema.String,
  mounts: Schema.Array(Mount),
  linux: Schema.Struct({
    cgroupsPath: Schema.String,
    resources: Resources,
    namespaces: Schema.Array(
      Schema.Struct({ type: Schema.String, path: Schema.optionalKey(Schema.String) }),
    ),
    uidMappings: Schema.optionalKey(Schema.Array(Mapping)),
    gidMappings: Schema.optionalKey(Schema.Array(Mapping)),
    sysctl: Schema.Record(Schema.String, Schema.String),
    seccomp: Schema.optionalKey(Schema.Unknown),
    maskedPaths: Schema.Array(Schema.String),
    readonlyPaths: Schema.Array(Schema.String),
  }),
});
export type Spec = typeof Spec.Type;

export interface HostMount {
  readonly source: string;
  readonly target: string;
  readonly readOnly: boolean;
}

/** A mount of an image's layers, as the snapshotter describes it. */
export interface ImageMount {
  readonly target: string;
  readonly type: string;
  readonly source: string;
  readonly options: ReadonlyArray<string>;
}

export interface Parts {
  readonly id: string;
  readonly resolved: Policy.Resolved;
  readonly image: ContainerConfig;
  readonly mounts: ReadonlyArray<HostMount>;
  /** The container's `/etc/hosts` and the like, which its users can read and cannot write. */
  readonly etc: ReadonlyArray<HostMount>;
  readonly images: ReadonlyArray<ImageMount>;
  readonly hostBase: UserNamespace.HostBase | null;
  readonly initPath: string;
  readonly architecture: string;
}

/** Moby's `merge` (`daemon/commit.go`), as `Policy.Process` documents it. */
export const argsOf = (
  process: Policy.Process,
  image: Pick<ContainerConfig, "Entrypoint" | "Cmd">,
): ReadonlyArray<string> => {
  const entrypoint = process.entrypoint ?? image.Entrypoint ?? [];
  const given = process.cmd ?? [];
  const isImageCommand = (process.entrypoint ?? []).length === 0 && given.length === 0;
  return [...entrypoint, ...(isImageCommand ? (image.Cmd ?? []) : given)];
};

const nameOf = (line: string) => line.split("=", 1)[0] ?? line;

export const mergeEnv = (...lines: ReadonlyArray<string>): ReadonlyArray<string> =>
  Array.from(new Map(Arr.map(lines, (line) => [nameOf(line), line] as const)).values());

export const resourcesOf = (limits: Policy.Limits): Resources => ({
  memory: { limit: limits.memoryBytes, swap: limits.memoryBytes + limits.swapBytes },
  cpu: { quota: limits.cpuQuotaMicros, period: limits.cpuPeriodMicros },
  pids: { limit: limits.pids },
});

const capabilityName = (name: string) => (name.startsWith("CAP_") ? name : `CAP_${name}`);

// An image without a `WORKDIR` leaves it out, or empty.
const workingDirOf = (own: string | undefined, image: string | undefined) => {
  const dir = own ?? image ?? "";
  return dir === "" ? "/" : dir;
};

const processOf = ({ id, resolved, image }: Parts): Process => {
  const capabilities = Arr.map(resolved.capabilities, capabilityName);
  const { user, process, lsm } = resolved;
  const args = argsOf(process, image);
  const held = user.uid === 0 ? capabilities : [];
  return {
    terminal: false,
    user: { ...user, additionalGids: resolved.groups },
    args: resolved.init ? [INIT_TARGET, "--", ...args] : args,
    env: mergeEnv(
      DEFAULT_PATH,
      `HOSTNAME=${hostnameOf(id)}`,
      ...(image.Env ?? []),
      ...Policy.envLines(process),
    ),
    cwd: workingDirOf(process.workingDir, image.WorkingDir),
    capabilities: { bounding: capabilities, effective: held, permitted: held },
    rlimits: [{ type: "RLIMIT_NOFILE", soft: 1024, hard: 524_288 }],
    noNewPrivileges: resolved.noNewPrivileges,
    // Unset, a container keeps its shim's -998, and the host's OOM killer spares it.
    oomScoreAdj: 0,
    ...(lsm.module === "apparmor" && lsm.profile === "default"
      ? { apparmorProfile: AppArmor.PROFILE }
      : {}),
  };
};

export const BASE_SYSTEM_MOUNTS: ReadonlyArray<{
  readonly destination: string;
  readonly type: string;
  readonly source: string;
  readonly options: ReadonlyArray<string>;
}> = [
  { destination: "/proc", type: "proc", source: "proc", options: ["nosuid", "noexec", "nodev"] },
  {
    destination: "/dev",
    type: "tmpfs",
    source: "tmpfs",
    options: ["nosuid", "strictatime", "mode=755", "size=65536k"],
  },
  {
    destination: "/dev/pts",
    type: "devpts",
    source: "devpts",
    options: ["nosuid", "noexec", "newinstance", "ptmxmode=0666", "mode=0620", "gid=5"],
  },
  {
    destination: "/dev/shm",
    type: "tmpfs",
    source: "shm",
    options: ["nosuid", "noexec", "nodev", "mode=1777", "size=64m"],
  },
];

const systemMounts = ({ resolved }: Parts): ReadonlyArray<Mount> => [
  ...BASE_SYSTEM_MOUNTS.slice(0, 3),
  {
    destination: "/sys",
    type: "sysfs",
    source: "sysfs",
    options: ["nosuid", "noexec", "nodev", "ro"],
  },
  {
    destination: "/sys/fs/cgroup",
    type: "cgroup",
    source: "cgroup",
    options: ["ro", "nosuid", "noexec", "nodev"],
  },
  {
    destination: "/dev/mqueue",
    type: "mqueue",
    source: "mqueue",
    options: ["nosuid", "noexec", "nodev"],
  },
  {
    destination: "/dev/shm",
    type: "tmpfs",
    source: "shm",
    options: ["nosuid", "noexec", "nodev", "mode=1777", `size=${resolved.shmBytes}`],
  },
];

const tmpfsMount = ({ path, bytes, mode, exec }: Policy.Tmpfs): Mount => ({
  destination: path,
  type: "tmpfs",
  source: "tmpfs",
  options: [
    "rw",
    exec ? "exec" : "noexec",
    "nosuid",
    "nodev",
    `size=${bytes}`,
    `mode=${mode.toString(8)}`,
  ],
});

/** A host path, whose files keep their owners on both sides of the user namespace. */
const bindMount =
  (hostBase: UserNamespace.HostBase | null) =>
  ({ source, target, readOnly }: HostMount): Mount => ({
    destination: target,
    type: "bind",
    source,
    options: ["rbind", "rprivate", readOnly ? "ro" : "rw"],
    ...(hostBase === null
      ? {}
      : {
          uidMappings: UserNamespace.mappingsOf(hostBase),
          gidMappings: UserNamespace.mappingsOf(hostBase),
        }),
  });

const imageMount = ({ target, type, source, options }: ImageMount): Mount => ({
  destination: target,
  type,
  source,
  options: [...options, "ro"],
});

const depth = (path: string) => Policy.withoutTrailingSlash(path).split("/").length;
const parentsFirst = Order.mapInput(Order.Number, (mount: Mount) => depth(mount.destination));

const namespacesOf = ({ resolved, hostBase }: Parts) => [
  ...Arr.map(["mount", "pid", "ipc", "uts", "cgroup"], (type) => ({ type })),
  ...(resolved.network.mode === "host" ? [] : [{ type: "network" }]),
  ...(hostBase === null ? [] : [{ type: "user" }]),
];

export const make = (parts: Parts): Spec => {
  const { id, resolved, hostBase } = parts;
  const bound = Arr.map(parts.mounts, bindMount(hostBase));
  const masked = resolved.systemPaths === "masked";
  return {
    ociVersion: "1.2.0",
    process: processOf(parts),
    root: { path: "rootfs", readonly: resolved.rootfs.readOnly },
    hostname: hostnameOf(id),
    mounts: [
      ...systemMounts(parts),
      ...(resolved.init
        ? [bindMount(null)({ source: parts.initPath, target: INIT_TARGET, readOnly: true })]
        : []),
      ...Arr.map(parts.etc, bindMount(null)),
      ...Arr.sort(
        [...Arr.map(resolved.tmpfs, tmpfsMount), ...bound, ...Arr.map(parts.images, imageMount)],
        parentsFirst,
      ),
    ],
    linux: {
      cgroupsPath: containerCgroup(id),
      resources: {
        devices: [{ allow: false, access: "rwm" }],
        ...resourcesOf(resolved.limits),
      },
      namespaces: namespacesOf(parts),
      ...(hostBase === null
        ? {}
        : {
            uidMappings: UserNamespace.mappingsOf(hostBase),
            gidMappings: UserNamespace.mappingsOf(hostBase),
          }),
      sysctl: resolved.sysctls,
      ...(resolved.seccomp === "unconfined"
        ? {}
        : {
            seccomp: OciSeccomp.resolve(prefixEperm, {
              architecture: parts.architecture,
              capabilities: Arr.map(resolved.capabilities, capabilityName),
            }),
          }),
      maskedPaths: masked ? MASKED_PATHS : [],
      readonlyPaths: masked ? READONLY_PATHS : [],
    },
  };
};
