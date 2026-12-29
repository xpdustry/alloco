/** The OCI runtime specs (v1.2) runc runs: of the containers alloco makes, and of the node's own. */
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";

import { containerCgroup, nodeCgroup } from "../Cgroups.ts";
import * as Policy from "../ContainerPolicy.ts";
import { profileFor } from "../Seccomp.ts";
import type { SelfSpec } from "../SelfObjects.ts";
import * as AppArmor from "./AppArmor.ts";
import type { Mount as SnapshotMount } from "./ContainerdMessages.ts";
import type { ContainerConfig } from "./Oci.ts";
import * as UserNamespace from "./UserNamespace.ts";

const VERSION = "1.2.0";
const DEFAULT_PATH = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const INIT_TARGET = "/dev/init";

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

/**
 * What the node needs on its host: `SYS_ADMIN` for quotas and namespaces, `NET_ADMIN` and `NET_RAW`
 * for networks, `SYS_PTRACE` for the namespaces of other processes, `MAC_ADMIN` for the AppArmor
 * profile, and the file capabilities for volumes, whose owners are other users.
 */
const NODE_CAPABILITIES = [
  "CAP_AUDIT_WRITE",
  "CAP_CHOWN",
  "CAP_DAC_OVERRIDE",
  "CAP_DAC_READ_SEARCH",
  "CAP_FOWNER",
  "CAP_FSETID",
  "CAP_KILL",
  "CAP_LINUX_IMMUTABLE",
  "CAP_MAC_ADMIN",
  "CAP_MKNOD",
  "CAP_NET_ADMIN",
  "CAP_NET_BIND_SERVICE",
  "CAP_NET_RAW",
  "CAP_SETFCAP",
  "CAP_SETGID",
  "CAP_SETPCAP",
  "CAP_SETUID",
  "CAP_SYS_ADMIN",
  "CAP_SYS_CHROOT",
  "CAP_SYS_PTRACE",
  "CAP_SYS_RESOURCE",
];
const NODE_OPEN_FILES = 1_048_576;

export interface HostMount {
  readonly source: string;
  readonly target: string;
  readonly readOnly: boolean;
}

/** Merges the image's process in as Moby does (`daemon/commit.go`, `merge`). */
export const argsOf = (
  { entrypoint, cmd = [] }: Pick<Policy.Process, "entrypoint" | "cmd">,
  image: Pick<ContainerConfig, "Entrypoint" | "Cmd">,
): ReadonlyArray<string> => {
  const isImageCommand = (entrypoint ?? []).length === 0 && cmd.length === 0;
  return [...(entrypoint ?? image.Entrypoint ?? []), ...(isImageCommand ? (image.Cmd ?? []) : cmd)];
};

/** The last value of a variable wins. */
export const mergeEnv = (...lines: ReadonlyArray<string>): ReadonlyArray<string> =>
  Array.from(new Map(Arr.map(lines, (line) => [line.split("=", 1)[0], line] as const)).values());

export const resourcesOf = (limits: Policy.Limits) => ({
  memory: { limit: limits.memoryBytes, swap: limits.memoryBytes + limits.swapBytes },
  cpu: { quota: limits.cpuQuotaMicros, period: limits.cpuPeriodMicros },
  pids: { limit: limits.pids },
});

const mount = (type: string, destination: string, options: string, source = type) => ({
  destination,
  type,
  source,
  options: options.split(","),
});

const PROC = mount("proc", "/proc", "nosuid,noexec,nodev");
const DEV = mount("tmpfs", "/dev", "nosuid,strictatime,mode=755,size=65536k");
const PTS = mount("devpts", "/dev/pts", "nosuid,noexec,newinstance,ptmxmode=0666,mode=0620,gid=5");
const shm = (size: string) =>
  mount("tmpfs", "/dev/shm", `nosuid,noexec,nodev,mode=1777,size=${size}`, "shm");
const tmpfs = ({ path, bytes, mode, exec }: Policy.Tmpfs) =>
  mount(
    "tmpfs",
    path,
    `rw,${exec ? "exec" : "noexec"},nosuid,nodev,size=${bytes},mode=${mode.toString(8)}`,
  );
const bind = ({ source, target, readOnly }: HostMount, propagation = "rprivate") =>
  mount("bind", target, `rbind,${propagation},${readOnly ? "ro" : "rw"}`, source);

const parentsFirst = Order.mapInput(
  Order.Number,
  ({ destination }: { readonly destination: string }) =>
    Policy.withoutTrailingSlash(destination).split("/").length,
);

const workingDirOf = (own: string | undefined, image: ContainerConfig) =>
  // An image without a `WORKDIR` leaves it out, or empty.
  [own, image.WorkingDir, "/"].find((dir) => dir !== undefined && dir !== "") ?? "/";

export const make = (parts: {
  readonly id: string;
  readonly resolved: Policy.Resolved;
  readonly image: ContainerConfig;
  readonly mounts: ReadonlyArray<HostMount>;
  /** The container's `/etc/hosts` and the like, which its users can read and cannot write. */
  readonly etc: ReadonlyArray<HostMount>;
  /** The layers of other images, as the snapshotter mounts them. */
  readonly images: ReadonlyArray<SnapshotMount>;
  readonly hostBase: UserNamespace.HostBase | null;
  readonly initPath: string;
  readonly architecture: string;
}) => {
  const { id, resolved, image, hostBase } = parts;
  const { user, process } = resolved;
  const isConfined = resolved.seccomp === "alloco";
  const hostname = id.slice(0, 12);
  const args = argsOf(process, image);
  const capabilities = Arr.map(resolved.capabilities, (name) =>
    name.startsWith("CAP_") ? name : `CAP_${name}`,
  );
  const held = user.uid === 0 ? capabilities : [];
  const mapped = UserNamespace.mappings(hostBase);
  const namespaces = [
    "mount",
    "pid",
    "ipc",
    "uts",
    "cgroup",
    ...(resolved.network.mode === "host" ? [] : ["network"]),
    ...(hostBase === null ? [] : ["user"]),
  ];
  return {
    ociVersion: VERSION,
    process: {
      terminal: false,
      user: { ...user, additionalGids: resolved.groups },
      args: resolved.init ? [INIT_TARGET, "--", ...args] : args,
      env: mergeEnv(
        DEFAULT_PATH,
        `HOSTNAME=${hostname}`,
        ...(image.Env ?? []),
        ...Policy.envLines(process),
      ),
      cwd: workingDirOf(process.workingDir, image),
      capabilities: { bounding: capabilities, effective: held, permitted: held },
      rlimits: [{ type: "RLIMIT_NOFILE", soft: 1024, hard: 524_288 }],
      noNewPrivileges: resolved.noNewPrivileges,
      // Unset, a container keeps its shim's -998, and the host's OOM killer spares it.
      oomScoreAdj: 0,
      ...(resolved.apparmor ? { apparmorProfile: AppArmor.PROFILE } : {}),
    },
    root: { path: "rootfs", readonly: resolved.rootfs.readOnly },
    hostname,
    mounts: [
      PROC,
      DEV,
      PTS,
      mount("sysfs", "/sys", "nosuid,noexec,nodev,ro"),
      mount("cgroup", "/sys/fs/cgroup", "ro,nosuid,noexec,nodev"),
      mount("mqueue", "/dev/mqueue", "nosuid,noexec,nodev"),
      shm(String(resolved.shmBytes)),
      ...(resolved.init
        ? [bind({ source: parts.initPath, target: INIT_TARGET, readOnly: true })]
        : []),
      ...Arr.map(parts.etc, (each) => bind(each)),
      ...Arr.sort(
        [
          ...Arr.map(resolved.tmpfs, tmpfs),
          ...Arr.map(parts.mounts, (each) => ({ ...bind(each), ...mapped })),
          ...Arr.map(parts.images, ({ target, options, ...layers }) => ({
            ...layers,
            destination: target,
            options: [...options, "ro"],
          })),
        ],
        parentsFirst,
      ),
    ],
    linux: {
      cgroupsPath: containerCgroup(id),
      resources: {
        devices: [{ allow: false, access: "rwm" }],
        ...resourcesOf(resolved.limits),
      },
      namespaces: Arr.map(namespaces, (type) => ({ type })),
      ...mapped,
      sysctl: resolved.sysctls,
      ...(isConfined ? { seccomp: profileFor(parts.architecture, capabilities) } : {}),
      maskedPaths: isConfined ? MASKED_PATHS : [],
      readonlyPaths: isConfined ? READONLY_PATHS : [],
    },
  };
};

/** The node's own container: it works in the host's PID, network and cgroup namespaces. */
export const makeSelf = (id: string, spec: SelfSpec, image: ContainerConfig) => ({
  ociVersion: VERSION,
  process: {
    terminal: false,
    user: { uid: 0, gid: 0 },
    args: argsOf({ cmd: spec.cmd ?? [] }, image),
    env: mergeEnv(
      DEFAULT_PATH,
      ...(image.Env ?? []),
      ...Arr.map(Object.entries(spec.env), ([name, value]) => `${name}=${value}`),
      `ALLOCO_READY_ID=${Crypto.sha256Hex(id)}`,
    ),
    cwd: workingDirOf(undefined, image),
    capabilities: {
      bounding: NODE_CAPABILITIES,
      effective: NODE_CAPABILITIES,
      permitted: NODE_CAPABILITIES,
    },
    rlimits: [{ type: "RLIMIT_NOFILE", soft: NODE_OPEN_FILES, hard: NODE_OPEN_FILES }],
    oomScoreAdj: 0,
  },
  root: { path: "rootfs", readonly: false },
  // `rslave` shows the container what the host mounts below a path later.
  mounts: [PROC, DEV, PTS, shm("64m"), ...Arr.map(spec.mounts, (each) => bind(each, "rslave"))],
  linux: {
    cgroupsPath: nodeCgroup(id),
    namespaces: [{ type: "mount" }, { type: "ipc" }],
    rootfsPropagation: "rslave",
  },
});
