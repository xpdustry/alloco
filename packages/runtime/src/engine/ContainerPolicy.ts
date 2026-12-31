/** What a container runs under on this node: the only place that decides how it is confined. */
import { FileMode } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Arr from "effect/Array";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Struct from "effect/Struct";

import type { Lsm } from "../host/HostResults.ts";
import { canonicalJson } from "./CanonicalJson.ts";
import type { ContainerCreateSpec, LiveResourceUpdate, Mount } from "./EngineTypes.ts";
import { type Kind, Label, type Labels } from "./Labels.ts";

const MiB = 1024 * 1024;
const CPU_PERIOD_MICROS = 100_000;
const DEFAULT_TMPFS_BYTES = 64 * MiB;
const WORKLOAD_ROOTFS_BYTES = 4 * 1024 * MiB;
const DEFAULT_ROOTFS_BYTES = 1024 * MiB;
const DEFAULT_PIDS_LIMIT = 512;
const MAX_PIDS_LIMIT = 4096;
// The kernel refuses a CPU quota under 1000 us, and runc cannot start in less memory.
const MIN_CPU_QUOTA_MICROS = 1000;
const MIN_MEMORY_BYTES = 6 * MiB;
/** These run what users and recipes chose, which may execute files from `/tmp` and `/var/tmp`. */
const WORKLOAD_KINDS: ReadonlySet<Kind> = new Set<Kind>(["server", "installer"]);
const EXEC_TMP_PATHS: ReadonlySet<string> = new Set(["/tmp", "/var/tmp"]);
/** Bump when the default tmpfs mounts change, so that stopped containers are made again. */
const TMPFS_POLICY_VERSION = 2;
const DISPLAY_LABELS: ReadonlyArray<string> = [
  Label.organisationName,
  Label.projectName,
  Label.unitName,
];

const all = { r: true, w: true, x: true } as const;
const SHARED_TMP = FileMode.tmpfsOf({ owner: all, group: all, other: all, sticky: true });

export interface NodeContext {
  readonly installation: string;
  readonly lsm: Lsm;
}

export interface Tmpfs {
  readonly path: string;
  readonly bytes: number;
  readonly mode: FileMode.TmpfsMode;
  readonly exec: boolean;
}

interface ResolvedMount {
  /** `volume` names a volume; `bind` a host path; `image` an image's filesystem. */
  readonly kind: "volume" | "bind" | "image";
  readonly source: string;
  readonly target: string;
  readonly readOnly: boolean;
}

/** The spec's process, before the image's config is merged in. Secrets stay `Redacted`. */
export type Process = Pick<
  ContainerCreateSpec,
  "entrypoint" | "cmd" | "workingDir" | "stopSignal"
> &
  Required<Pick<ContainerCreateSpec, "env">>;

export const withoutTrailingSlash = (path: string) =>
  path.length > 1 ? path.replace(/\/+$/u, "") : path;

const tmpfsOf = (spec: ContainerCreateSpec, tmpBytes: number): ReadonlyArray<Tmpfs> => {
  const isExec = (path: string) =>
    WORKLOAD_KINDS.has(spec.kind) && EXEC_TMP_PATHS.has(withoutTrailingSlash(path));
  const byPath = new Map<string, Tmpfs>();
  for (const path of ["/tmp", "/run", "/var/tmp"]) {
    const exec = isExec(path);
    byPath.set(path, {
      path,
      bytes: exec ? tmpBytes : DEFAULT_TMPFS_BYTES,
      mode: SHARED_TMP,
      exec,
    });
  }
  for (const { path, sizeBytes, mode = SHARED_TMP } of spec.tmpfs ?? []) {
    byPath.set(path, { path, bytes: sizeBytes, mode, exec: isExec(path) });
  }
  return Array.from(byPath.values());
};

const mountOf = (mount: Mount): ResolvedMount => ({
  kind: mount.type === "file" || mount.type === "folder" ? "bind" : mount.type,
  source: mount.type === "volume" ? mount.name : mount.source,
  target: mount.target,
  readOnly:
    "readOnly" in mount
      ? mount.readOnly === true
      : mount.type !== "volume" && mount.type !== "folder",
});

/** Never 0 or -1, which the kernel and runc read as unlimited. */
export const limitsOf = ({ cpuMillis, memoryBytes, pidsLimit }: LiveResourceUpdate) => ({
  cpuPeriodMicros: CPU_PERIOD_MICROS,
  cpuQuotaMicros: Math.max(
    Math.round((cpuMillis * CPU_PERIOD_MICROS) / 1000),
    MIN_CPU_QUOTA_MICROS,
  ),
  memoryBytes: Math.max(memoryBytes, MIN_MEMORY_BYTES),
  /** On top of the memory. */
  swapBytes: 0,
  pids: Math.min(Math.max(pidsLimit ?? DEFAULT_PIDS_LIMIT, 1), MAX_PIDS_LIMIT),
});
export type Limits = ReturnType<typeof limitsOf>;

/**
 * What `alloco.spec` holds: another hash makes the container again. Secrets count by their version,
 * and names that only people read do not count.
 */
export const specHash = (spec: ContainerCreateSpec): string =>
  Crypto.sha256Hex(
    canonicalJson({
      ...spec,
      name: spec.kind === "server" ? undefined : spec.name,
      alsoSecret: undefined,
      labels: spec.labels && Record.filter(spec.labels, (_, key) => !DISPLAY_LABELS.includes(key)),
      tmpfsPolicy: TMPFS_POLICY_VERSION,
      init: spec.kind === "server" ? true : undefined,
      env: Record.map(spec.env ?? {}, (value) =>
        typeof value === "string" ? value : { secretVersion: value.version },
      ),
    }),
  );

/** The env as `NAME=value` lines with secrets revealed. */
export const envLines = ({ env }: Pick<Process, "env">): ReadonlyArray<string> =>
  Arr.map(
    Object.entries(env),
    ([name, value]) =>
      `${name}=${typeof value === "string" ? value : Redacted.value(value.secret)}`,
  );

/** What the output of a container made from `spec` must not show. */
export const secretsOf = ({
  env = {},
  alsoSecret = [],
}: {
  readonly env?: ContainerCreateSpec["env"] | undefined;
  readonly alsoSecret?: ContainerCreateSpec["alsoSecret"] | undefined;
}) => [
  ...Arr.flatMap(Object.values(env), (value) => (typeof value === "string" ? [] : [value.secret])),
  ...alsoSecret,
];

/** Why no container may be made from `spec`. The types say the same to code that uses them. */
export const refusalOf = (spec: {
  readonly kind: Kind;
  readonly network?: { readonly mode: string };
  readonly userNamespaces?: boolean | undefined;
}): string | undefined => {
  if (spec.network?.mode === "host" && spec.kind !== "gateway") {
    return `container kind "${spec.kind}" may not attach to the host network: only the gateway may`;
  }
  return spec.userNamespaces === true && spec.kind !== "builder"
    ? `container kind "${spec.kind}" may not nest user namespaces: only a builder may`
    : undefined;
};

export const resolve = (spec: ContainerCreateSpec, node: NodeContext) => {
  const { kind, network, resources } = spec;
  const isWorkload = WORKLOAD_KINDS.has(kind);
  const tmpBytes = isWorkload
    ? Math.max(
        DEFAULT_TMPFS_BYTES,
        Math.floor(Math.max(resources.memoryBytes, MIN_MEMORY_BYTES) / 4),
      )
    : DEFAULT_TMPFS_BYTES;
  const ipv4Only = spec.ipv4Only === true && network.mode !== "host";
  const labels: Labels = {
    ...spec.labels,
    [Label.installation]: node.installation,
    [Label.kind]: kind,
    [Label.spec]: specHash(spec),
  };
  // Rootless BuildKit (v0.35.2) needs `newuidmap`/`newgidmap` file caps (blocked by `no-new-privileges`),
  // userns unshare/mount (blocked by seccomp/AppArmor), and per-RUN `/proc` mounts (blocked by masked paths).
  const isConfined = !(kind === "builder" && spec.userNamespaces === true);
  const process: Process = {
    ...Struct.pick(spec, ["entrypoint", "cmd", "workingDir", "stopSignal"]),
    env: spec.env ?? {},
  };
  const user: { readonly uid: number; readonly gid: number } = spec.user;
  return {
    name: spec.name,
    image: spec.image,
    labels,
    user,
    groups: spec.groupAdd ?? [],
    /** Added to an empty set. */
    capabilities: spec.capAdd ?? [],
    noNewPrivileges: isConfined,
    /** The kernel's own paths are masked with it. */
    seccomp: isConfined ? ("alloco" as const) : ("unconfined" as const),
    /** Where the node has AppArmor. SELinux keeps the runtime's default. */
    apparmor: isConfined && node.lsm === "apparmor",
    tmpfs: tmpfsOf(spec, tmpBytes),
    shmBytes: spec.shmSizeBytes ?? tmpBytes,
    rootfs: {
      bytes: spec.rootfsBytes ?? (isWorkload ? WORKLOAD_ROOTFS_BYTES : DEFAULT_ROOTFS_BYTES),
      readOnly: spec.readOnlyRootfs === true,
    },
    limits: limitsOf(resources),
    mounts: Arr.map(spec.mounts ?? [], mountOf),
    network,
    ports: spec.ports ?? [],
    ipv4Only,
    // runc refuses `net.*` sysctls in the host's network namespace.
    sysctls: {
      ...(network.mode === "host" ? {} : { "net.ipv4.ip_unprivileged_port_start": "0" }),
      ...(ipv4Only ? { "net.ipv6.conf.all.disable_ipv6": "1" } : {}),
    },
    /** Reaps what a server's commands leave behind, a killed `unit exec` included. */
    init: kind === "server",
    /** The supervisor restarts all others. */
    restart: kind === "gateway" ? ("always" as const) : ("never" as const),
    /** `streamed` output is read over attach and never logged. */
    output: spec.streamsOutput === true ? ("streamed" as const) : ("logged" as const),
    console: spec.console === true,
    // Alloco's own image, which workers run, would probe a node that is not there.
    imageHealthcheck: kind === "server" || kind === "gateway",
    process,
    secrets: secretsOf(spec),
  };
};
export type Resolved = ReturnType<typeof resolve>;

export const declaresVolume = (declared: ReadonlyArray<string>, path: string): boolean =>
  declared.some((volume) => withoutTrailingSlash(volume) === withoutTrailingSlash(path));
