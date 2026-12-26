import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

import { nodeCgroup } from "../Cgroups.ts";
import { BindMount, type SelfSpec } from "../SelfObjects.ts";
import type { ContainerConfig } from "./Oci.ts";
import { argsOf, mergeEnv } from "./OciSpec.ts";

/**
 * What the node needs on its host: `SYS_ADMIN` for quotas and namespaces, `NET_ADMIN` and `NET_RAW`
 * for networks, `SYS_PTRACE` for the namespaces of other processes, `MAC_ADMIN` for the AppArmor
 * profile, and the file capabilities for volumes, whose owners are other users.
 */
const CAPABILITIES = Arr.map(
  [
    "AUDIT_WRITE",
    "CHOWN",
    "DAC_OVERRIDE",
    "DAC_READ_SEARCH",
    "FOWNER",
    "FSETID",
    "KILL",
    "LINUX_IMMUTABLE",
    "MAC_ADMIN",
    "MKNOD",
    "NET_ADMIN",
    "NET_BIND_SERVICE",
    "NET_RAW",
    "SETFCAP",
    "SETGID",
    "SETPCAP",
    "SETUID",
    "SYS_ADMIN",
    "SYS_CHROOT",
    "SYS_PTRACE",
    "SYS_RESOURCE",
  ],
  (name) => `CAP_${name}`,
);
const DEFAULT_PATH = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const OPEN_FILES = 1_048_576;

const Mount = Schema.Struct({
  destination: Schema.String,
  type: Schema.String,
  source: Schema.String,
  options: Schema.Array(Schema.String),
});
type Mount = typeof Mount.Type;

export const Spec = Schema.Struct({
  ociVersion: Schema.String,
  process: Schema.Struct({
    terminal: Schema.Boolean,
    user: Schema.Struct({ uid: Schema.Int, gid: Schema.Int }),
    args: Schema.Array(Schema.String),
    env: Schema.Array(Schema.String),
    cwd: Schema.String,
    capabilities: Schema.Struct({
      bounding: Schema.Array(Schema.String),
      effective: Schema.Array(Schema.String),
      permitted: Schema.Array(Schema.String),
    }),
    rlimits: Schema.Array(
      Schema.Struct({ type: Schema.String, hard: Schema.Int, soft: Schema.Int }),
    ),
    oomScoreAdj: Schema.Int,
  }),
  root: Schema.Struct({ path: Schema.String, readonly: Schema.Boolean }),
  mounts: Schema.Array(Mount),
  linux: Schema.Struct({
    cgroupsPath: Schema.String,
    namespaces: Schema.Array(Schema.Struct({ type: Schema.String })),
    rootfsPropagation: Schema.String,
  }),
});
export type Spec = typeof Spec.Type;

/** What `inspect` reports that the OCI spec does not say. */
export const Created = Schema.Struct({
  imageId: Schema.String,
  env: Schema.Record(Schema.String, Schema.String),
  mounts: Schema.Array(BindMount),
  logPath: Schema.String,
});

const SYSTEM_MOUNTS: ReadonlyArray<Mount> = [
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

/** `rslave` shows the container what the host mounts below the path later. */
const bindMount = ({ source, target, readOnly }: BindMount): Mount => ({
  destination: target,
  type: "bind",
  source,
  options: ["rbind", "rslave", readOnly ? "ro" : "rw"],
});

export const make = (id: string, spec: SelfSpec, image: ContainerConfig): Spec => ({
  ociVersion: "1.2.0",
  process: {
    terminal: false,
    user: { uid: 0, gid: 0 },
    args: argsOf({ env: {}, ...(spec.cmd === undefined ? {} : { cmd: spec.cmd }) }, image),
    env: mergeEnv(
      DEFAULT_PATH,
      ...(image.Env ?? []),
      ...Arr.map(Object.entries(spec.env), ([name, value]) => `${name}=${value}`),
      `ALLOCO_READY_ID=${Crypto.sha256Hex(id)}`,
    ),
    cwd: image.WorkingDir === undefined || image.WorkingDir === "" ? "/" : image.WorkingDir,
    capabilities: { bounding: CAPABILITIES, effective: CAPABILITIES, permitted: CAPABILITIES },
    rlimits: [{ type: "RLIMIT_NOFILE", soft: OPEN_FILES, hard: OPEN_FILES }],
    oomScoreAdj: 0,
  },
  root: { path: "rootfs", readonly: false },
  mounts: [...SYSTEM_MOUNTS, ...Arr.map(spec.mounts, bindMount)],
  linux: {
    cgroupsPath: nodeCgroup(id),
    // The node works in the host's PID, network and cgroup namespaces.
    namespaces: [{ type: "mount" }, { type: "ipc" }],
    rootfsPropagation: "rslave",
  },
});
