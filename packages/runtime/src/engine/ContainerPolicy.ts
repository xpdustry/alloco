import { FileMode } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Arr from "effect/Array";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";

import type { Lsm } from "../host/HostResults.ts";
import { canonicalJson } from "./CanonicalJson.ts";
import type {
  ContainerCreateSpec,
  EnvValue,
  LiveResourceUpdate,
  Mount,
  NetworkAttachment,
  PortBinding,
} from "./EngineTypes.ts";
import { type Kind, Label, type Labels } from "./Labels.ts";

const MiB = 1024 * 1024;
const CPU_PERIOD_MICROS = 100_000;
const MILLIS_PER_CPU = 1000;
const DEFAULT_TMPFS_BYTES = 64 * MiB;
const DEFAULT_SHM_BYTES = 64 * MiB;
const WORKLOAD_ROOTFS_BYTES = 4 * 1024 * MiB;
const DEFAULT_ROOTFS_BYTES = 1024 * MiB;
const DEFAULT_PIDS_LIMIT = 512;
const MAX_PIDS_LIMIT = 4096;
// The kernel refuses a CPU quota under 1000 us, and runc cannot start in less memory.
const MIN_CPU_QUOTA_MICROS = 1000;
const MIN_MEMORY_BYTES = 6 * MiB;
const DEFAULT_TMPFS_PATHS = ["/tmp", "/run", "/var/tmp"] as const;
// User/recipe workloads may execute binaries from `/tmp` and `/var/tmp`.
const WORKLOAD_KINDS: ReadonlySet<Kind> = new Set<Kind>(["server", "installer"]);
// Disable image HEALTHCHECK on worker kinds so alloco's own image does not probe 127.0.0.1:4180 every 30s.
const UNPROBED_KINDS: ReadonlySet<Kind> = new Set<Kind>(["installer", "helper", "builder"]);
const EXEC_TMP_PATHS: ReadonlySet<string> = new Set<string>(["/tmp", "/var/tmp"]);
// Bump when derived tmpfs defaults change so stopped containers recreate on next start.
const TMPFS_POLICY_VERSION = 2;

export type { Lsm };

export interface NodeContext {
  readonly installation: string;
  readonly lsm: Lsm;
}

export interface Limits {
  readonly cpuPeriodMicros: number;
  readonly cpuQuotaMicros: number;
  readonly memoryBytes: number;
  /** Swap on top of `memoryBytes`: always none. */
  readonly swapBytes: 0;
  readonly pids: number;
}

export interface Tmpfs {
  readonly path: string;
  readonly bytes: number;
  readonly mode: FileMode.TmpfsMode;
  readonly exec: boolean;
}

export interface ResolvedMount {
  /** `volume` names a volume; `bind` a host path (a managed file or folder); `image` an image's filesystem. */
  readonly kind: "volume" | "bind" | "image";
  readonly source: string;
  readonly target: string;
  readonly readOnly: boolean;
}

/**
 * The spec's process, before the image's config is merged in: the runtime merges it, as Moby does
 * (`daemon/commit.go` `merge`), and a backend that merges itself must do the same. An absent
 * entrypoint is the image's; an empty one is none. When the entrypoint is absent or empty and so
 * is the command, the image's command runs: `cmd: []` is not "no command" then. An entrypoint
 * given drops the image's command, so its arguments are `cmd` alone.
 */
export interface Process {
  readonly entrypoint?: ReadonlyArray<string>;
  readonly cmd?: ReadonlyArray<string>;
  /** Secrets stay `Redacted` until a backend spells them for its runtime. */
  readonly env: Readonly<Record<string, EnvValue>>;
  readonly workingDir?: string;
  readonly stopSignal?: string;
}

/**
 * The node's Linux security module and how the container is confined under it. Under AppArmor the
 * profile is the runtime's default or none. alloco never sets a container's SELinux label, so under
 * SELinux it keeps the runtime's default, nested builders included.
 */
export type LsmConfinement =
  | { readonly module: "apparmor"; readonly profile: "default" | "unconfined" }
  | { readonly module: "selinux" | "none" };

/**
 * What a container runs under on this node. Every container also runs unprivileged, with every
 * capability dropped first and no TTY.
 */
export interface Resolved {
  readonly name: string;
  readonly image: string;
  /** The spec's labels, then ownership (`alloco.installation`, `alloco.kind`) and `alloco.spec`. */
  readonly labels: Labels;
  readonly user: { readonly uid: number; readonly gid: number };
  readonly groups: ReadonlyArray<number>;
  /** Added to an empty set. */
  readonly capabilities: ReadonlyArray<string>;
  readonly noNewPrivileges: boolean;
  readonly seccomp: "alloco" | "unconfined";
  /** The node's module, kept so a backend knows which profile to name. */
  readonly lsm: LsmConfinement;
  /** `unmasked` exposes `/proc` and `/sys` paths a runtime masks by default. */
  readonly systemPaths: "masked" | "unmasked";
  /** The defaults first, each replaced in place by the spec's tmpfs at the same path. */
  readonly tmpfs: ReadonlyArray<Tmpfs>;
  readonly shmBytes: number;
  readonly rootfs: { readonly bytes: number; readonly readOnly: boolean };
  readonly limits: Limits;
  readonly mounts: ReadonlyArray<ResolvedMount>;
  readonly network: NetworkAttachment;
  readonly ports: ReadonlyArray<PortBinding>;
  /** IPv6 off inside the container; `sysctls` turns it off, so the two always agree. */
  readonly ipv4Only: boolean;
  readonly sysctls: Readonly<Record<string, string>>;
  /** An init process reaps what the workload leaves behind. */
  readonly init: boolean;
  readonly restart: "never" | "always";
  /** `streamed` output is read over attach and never logged by the runtime. */
  readonly output: "logged" | "streamed";
  /** Stdin stays open for a console. */
  readonly console: boolean;
  readonly imageHealthcheck: boolean;
  readonly process: Process;
  /** Masked in the container's output. */
  readonly secrets: ReadonlyArray<Redacted.Redacted<string>>;
}

// Only the gateway restarts by itself; the supervisor restarts all other containers.
const restartOf = (kind: Kind) => (kind === "gateway" ? "always" : "never");

// An init reaps what a server's commands leave behind, a killed `unit exec` included.
const runsInit = (kind: Kind) => kind === "server";

const all = { r: true, w: true, x: true } as const;
const SHARED_TMP = FileMode.tmpfsOf({ owner: all, group: all, other: all, sticky: true });

const workloadTmpBytesOf = (memoryBytes: number) =>
  Math.max(DEFAULT_TMPFS_BYTES, Math.floor(Math.max(memoryBytes, MIN_MEMORY_BYTES) / 4));

export const withoutTrailingSlash = (path: string) =>
  path.length > 1 ? path.replace(/\/+$/u, "") : path;

const tmpfsOf = (spec: ContainerCreateSpec): ReadonlyArray<Tmpfs> => {
  const isWorkload = WORKLOAD_KINDS.has(spec.kind);
  const scaledBytes = isWorkload
    ? workloadTmpBytesOf(spec.resources.memoryBytes)
    : DEFAULT_TMPFS_BYTES;
  const byPath = new Map<string, Tmpfs>();
  for (const path of DEFAULT_TMPFS_PATHS) {
    const exec = isWorkload && EXEC_TMP_PATHS.has(path);
    byPath.set(path, {
      path,
      bytes: exec ? scaledBytes : DEFAULT_TMPFS_BYTES,
      mode: SHARED_TMP,
      exec,
    });
  }
  for (const entry of spec.tmpfs ?? []) {
    byPath.set(entry.path, {
      path: entry.path,
      bytes: entry.sizeBytes,
      mode: entry.mode ?? SHARED_TMP,
      exec: isWorkload && EXEC_TMP_PATHS.has(withoutTrailingSlash(entry.path)),
    });
  }
  return Array.from(byPath.values());
};

const mountOf = (mount: Mount): ResolvedMount => {
  switch (mount.type) {
    case "volume":
      return {
        kind: "volume",
        source: mount.name,
        target: mount.target,
        readOnly: mount.readOnly === true,
      };
    case "file":
      return { kind: "bind", source: mount.source, target: mount.target, readOnly: true };
    case "folder":
      return {
        kind: "bind",
        source: mount.source,
        target: mount.target,
        readOnly: mount.readOnly === true,
      };
    case "image":
      return { kind: "image", source: mount.source, target: mount.target, readOnly: true };
  }
};

export const limitsOf = (resources: LiveResourceUpdate): Limits => ({
  cpuPeriodMicros: CPU_PERIOD_MICROS,
  cpuQuotaMicros: Math.max(
    Math.round((resources.cpuMillis * CPU_PERIOD_MICROS) / MILLIS_PER_CPU),
    MIN_CPU_QUOTA_MICROS,
  ),
  memoryBytes: Math.max(resources.memoryBytes, MIN_MEMORY_BYTES),
  swapBytes: 0,
  pids: Math.min(Math.max(resources.pidsLimit ?? DEFAULT_PIDS_LIMIT, 1), MAX_PIDS_LIMIT),
});

const DISPLAY_LABELS: ReadonlySet<string> = new Set([
  Label.organisationName,
  Label.projectName,
  Label.unitName,
]);

const hashedLabels = (labels: Labels | undefined): Labels | undefined =>
  labels === undefined
    ? undefined
    : Record.fromEntries(Object.entries(labels).filter(([key]) => !DISPLAY_LABELS.has(key)));

// A server's name reads its organisation, project and unit names (`UnitContainer.ts`): display-only.
const hashedName = (spec: ContainerCreateSpec) => (spec.kind === "server" ? undefined : spec.name);

/**
 * SHA-256 of canonical spec JSON for `alloco.spec`. Hashes secrets by version ID only, never by
 * plaintext, and ignores display-only names and name labels. Derived policy joins the hash only for the
 * kinds it applies to, so adding it recreates just those containers.
 */
export const specHash = (spec: ContainerCreateSpec): string =>
  Crypto.sha256Hex(
    canonicalJson({
      ...spec,
      name: hashedName(spec),
      alsoSecret: undefined,
      ...(spec.labels === undefined ? {} : { labels: hashedLabels(spec.labels) }),
      tmpfsPolicy: TMPFS_POLICY_VERSION,
      ...(runsInit(spec.kind) ? { init: true } : {}),
      env: Record.map(spec.env ?? {}, (value) =>
        typeof value === "string" ? value : { secretVersion: value.version },
      ),
    }),
  );

const ipv4OnlyOf = (spec: ContainerCreateSpec) =>
  spec.ipv4Only === true && spec.network.mode !== "host";

// runc refuses `net.*` sysctls in the host's network namespace.
const sysctlsOf = (spec: ContainerCreateSpec): Readonly<Record<string, string>> =>
  spec.network.mode === "host"
    ? {}
    : {
        "net.ipv4.ip_unprivileged_port_start": "0",
        ...(ipv4OnlyOf(spec) ? { "net.ipv6.conf.all.disable_ipv6": "1" } : {}),
      };

const confinementOf = (node: NodeContext, nested: boolean): LsmConfinement =>
  node.lsm === "apparmor"
    ? { module: "apparmor", profile: nested ? "unconfined" : "default" }
    : { module: node.lsm };

const processOf = (spec: ContainerCreateSpec): Process => ({
  ...(spec.entrypoint === undefined ? {} : { entrypoint: spec.entrypoint }),
  ...(spec.cmd === undefined ? {} : { cmd: spec.cmd }),
  env: spec.env ?? {},
  ...(spec.workingDir === undefined ? {} : { workingDir: spec.workingDir }),
  ...(spec.stopSignal === undefined ? {} : { stopSignal: spec.stopSignal }),
});

/** The env as `NAME=value` lines with secrets revealed. */
export const envLines = (process: Process): ReadonlyArray<string> =>
  Arr.map(
    Record.toEntries(process.env),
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

/** Decides what `spec` runs under on `node`. Pure: the same spec on the same node resolves the same. */
export const resolve = (spec: ContainerCreateSpec, node: NodeContext): Resolved => {
  const isWorkload = WORKLOAD_KINDS.has(spec.kind);
  // Rootless BuildKit (v0.35.1) needs `newuidmap`/`newgidmap` file caps (blocked by `no-new-privileges`),
  // userns unshare/mount (blocked by seccomp/AppArmor), and per-RUN `/proc` mounts (blocked by masked paths).
  const nested = spec.kind === "builder" && spec.userNamespaces === true;
  return {
    name: spec.name,
    image: spec.image,
    labels: {
      ...spec.labels,
      [Label.installation]: node.installation,
      [Label.kind]: spec.kind,
      [Label.spec]: specHash(spec),
    },
    user: spec.user,
    groups: spec.groupAdd ?? [],
    capabilities: spec.capAdd ?? [],
    noNewPrivileges: !nested,
    seccomp: nested ? "unconfined" : "alloco",
    lsm: confinementOf(node, nested),
    systemPaths: nested ? "unmasked" : "masked",
    tmpfs: tmpfsOf(spec),
    shmBytes:
      spec.shmSizeBytes ??
      (isWorkload ? workloadTmpBytesOf(spec.resources.memoryBytes) : DEFAULT_SHM_BYTES),
    rootfs: {
      bytes: spec.rootfsBytes ?? (isWorkload ? WORKLOAD_ROOTFS_BYTES : DEFAULT_ROOTFS_BYTES),
      readOnly: spec.readOnlyRootfs === true,
    },
    limits: limitsOf(spec.resources),
    mounts: Arr.map(spec.mounts ?? [], mountOf),
    network: spec.network,
    ports: spec.ports ?? [],
    ipv4Only: ipv4OnlyOf(spec),
    sysctls: sysctlsOf(spec),
    init: runsInit(spec.kind),
    restart: restartOf(spec.kind),
    output: spec.streamsOutput === true ? "streamed" : "logged",
    console: spec.console === true,
    imageHealthcheck: !UNPROBED_KINDS.has(spec.kind),
    process: processOf(spec),
    secrets: secretsOf(spec),
  };
};
