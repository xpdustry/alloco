import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";

import * as Crypto from "#crypto/Crypto.ts";

import { canonicalJson } from "./CanonicalJson.ts";
import { type Kind, Label, type Labels } from "./Labels.ts";
import {
  type ContainerCreateSpec,
  type EnvValue,
  type LiveResourceUpdate,
  type Mount,
  type NetworkAttachment,
  type PortBinding,
} from "./Objects.ts";
import { prefixEpermJson } from "./Seccomp.ts";

const MiB = 1024 * 1024;
const CPU_PERIOD_MICROS = 100_000;
const MILLIS_PER_CPU = 1000;
const DEFAULT_TMPFS_BYTES = 64 * MiB;
const DEFAULT_SHM_BYTES = 64 * MiB;
const DEFAULT_PIDS_LIMIT = 512;
const MAX_PIDS_LIMIT = 4096;
// Docker rejects CpuQuota < 1000 us and Memory < 6 MiB, and treats 0 or -1 as unlimited.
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

export type Lsm = "apparmor" | "selinux" | "none";

export const lsmOf = (securityOptions: ReadonlyArray<string>): Lsm => {
  const names = Arr.map(
    securityOptions,
    (option) => /(?:^|,)name=(?<name>[^,]+)/u.exec(option)?.groups?.["name"],
  );
  if (names.includes("apparmor")) return "apparmor";
  return names.includes("selinux") ? "selinux" : "none";
};

export interface NodeContext {
  readonly installation: string;
  readonly lsm: Lsm;
}

interface DockerMount {
  readonly Type: "volume" | "bind" | "image";
  readonly Source: string;
  readonly Target: string;
  readonly ReadOnly: boolean;
  readonly VolumeOptions?: { readonly NoCopy: true };
}

export interface HostConfigBody {
  readonly Privileged: false;
  readonly CapDrop: ReadonlyArray<"ALL">;
  readonly CapAdd: ReadonlyArray<string>;
  readonly GroupAdd: ReadonlyArray<string>;
  readonly SecurityOpt: ReadonlyArray<string>;
  readonly MaskedPaths?: ReadonlyArray<string>;
  readonly ReadonlyPaths?: ReadonlyArray<string>;
  readonly ReadonlyRootfs: true;
  readonly Tmpfs: Readonly<Record<string, string>>;
  readonly ShmSize?: number;
  readonly Memory?: number;
  readonly MemorySwap?: number;
  readonly CpuPeriod?: number;
  readonly CpuQuota?: number;
  readonly PidsLimit: number;
  readonly Sysctls?: Readonly<Record<string, string>>;
  readonly Mounts: ReadonlyArray<DockerMount>;
  readonly NetworkMode: string;
  readonly PortBindings?: Readonly<
    Record<string, ReadonlyArray<{ readonly HostIp: string; readonly HostPort: string }>>
  >;
  readonly RestartPolicy: { readonly Name: "no" | "always" };
  readonly Init?: true;
  readonly LogConfig:
    | {
        readonly Type: "json-file";
        readonly Config: { readonly "max-size": string; readonly "max-file": string };
      }
    | { readonly Type: "none" };
}

export interface CreateBody {
  readonly Image: string;
  readonly User?: string;
  readonly Labels: Labels;
  readonly Env: ReadonlyArray<string>;
  readonly Entrypoint?: ReadonlyArray<string>;
  readonly Cmd?: ReadonlyArray<string>;
  readonly WorkingDir?: string;
  readonly StopSignal?: string;
  readonly ExposedPorts?: Readonly<Record<string, Readonly<Record<string, never>>>>;
  readonly OpenStdin: boolean;
  readonly StdinOnce: false;
  readonly AttachStdin: boolean;
  readonly Tty: false;
  readonly Healthcheck?: { readonly Test: readonly ["NONE"] };
  readonly HostConfig: HostConfigBody;
  readonly NetworkingConfig?: {
    readonly EndpointsConfig: Readonly<
      Record<
        string,
        {
          readonly IPAMConfig?: { readonly IPv4Address: string };
          readonly Aliases?: ReadonlyArray<string>;
        }
      >
    >;
  };
}

export interface ResourcesBody {
  readonly CpuPeriod: number;
  readonly CpuQuota: number;
  readonly Memory: number;
  readonly MemorySwap: number;
  readonly PidsLimit: number;
}

// Only the gateway uses restart policy `always`; the supervisor restarts all other containers.
const restartPolicyOf = (kind: Kind) => (kind === "gateway" ? "always" : "no");

// Rootless BuildKit (v0.35.1) needs `newuidmap`/`newgidmap` file caps (blocked by `no-new-privileges`),
// userns unshare/mount (blocked by seccomp/AppArmor), and per-RUN `/proc` mounts (blocked by masked paths).
const NESTED_SECURITY_OPT = ["seccomp=unconfined"] as const;

// Docker Engine API rejects `systempaths=unconfined` in SecurityOpt; clear MaskedPaths/ReadonlyPaths directly.
const UNMASKED_SYSTEM_PATHS = { MaskedPaths: [], ReadonlyPaths: [] } as const;

const securityOpt = (lsm: Lsm, nested: boolean): ReadonlyArray<string> =>
  nested
    ? [...NESTED_SECURITY_OPT, ...(lsm === "apparmor" ? ["apparmor=unconfined"] : [])]
    : [
        "no-new-privileges=true",
        ...(lsm === "apparmor" ? ["apparmor=docker-default"] : []),
        `seccomp=${prefixEpermJson}`,
      ];

const all = { r: true, w: true, x: true } as const;
const SHARED_TMP = FileMode.tmpfsOf({ owner: all, group: all, other: all, sticky: true });

const workloadTmpBytesOf = (memoryBytes: number) =>
  Math.max(DEFAULT_TMPFS_BYTES, Math.floor(Math.max(memoryBytes, MIN_MEMORY_BYTES) / 4));

// Moby defaults `HostConfig.Tmpfs` to `noexec`, so set `exec` explicitly when needed.
const tmpfsOptions = (sizeBytes: number, mode: FileMode.TmpfsMode = SHARED_TMP, exec = false) =>
  `rw,${exec ? "exec" : "noexec"},nosuid,nodev,size=${sizeBytes},mode=${mode.toString(8)}`;

const tmpfsOf = (spec: ContainerCreateSpec) => {
  const isWorkload = WORKLOAD_KINDS.has(spec.kind);
  const scaledBytes = isWorkload
    ? workloadTmpBytesOf(spec.resources.memoryBytes)
    : DEFAULT_TMPFS_BYTES;
  return Record.fromEntries([
    ...Arr.map(DEFAULT_TMPFS_PATHS, (path) => {
      const exec = isWorkload && EXEC_TMP_PATHS.has(path);
      return [
        path,
        tmpfsOptions(exec ? scaledBytes : DEFAULT_TMPFS_BYTES, SHARED_TMP, exec),
      ] as const;
    }),
    ...Arr.map(spec.tmpfs ?? [], (entry) => {
      const exec = isWorkload && EXEC_TMP_PATHS.has(withoutTrailingSlash(entry.path));
      return [entry.path, tmpfsOptions(entry.sizeBytes, entry.mode, exec)] as const;
    }),
  ]);
};

const mountOf = (mount: Mount): DockerMount => {
  switch (mount.type) {
    case "volume":
      return {
        Type: "volume",
        Source: mount.name,
        Target: mount.target,
        ReadOnly: mount.readOnly === true,
        VolumeOptions: { NoCopy: true },
      };
    case "file":
      return { Type: "bind", Source: mount.source, Target: mount.target, ReadOnly: true };
    case "folder":
      return {
        Type: "bind",
        Source: mount.source,
        Target: mount.target,
        ReadOnly: mount.readOnly === true,
      };
    case "image":
      return { Type: "image", Source: mount.source, Target: mount.target, ReadOnly: true };
  }
};

const envValue = (value: EnvValue) =>
  typeof value === "string" ? value : Redacted.value(value.secret);

/** Uses `CpuQuota` on a fixed period rather than `NanoCpus` because Docker cannot update away from `NanoCpus`. */
export const updateResourcesBody = (resources: LiveResourceUpdate): ResourcesBody => {
  const memory = Math.max(resources.memoryBytes, MIN_MEMORY_BYTES);
  return {
    CpuPeriod: CPU_PERIOD_MICROS,
    CpuQuota: Math.max(
      Math.round((resources.cpuMillis * CPU_PERIOD_MICROS) / MILLIS_PER_CPU),
      MIN_CPU_QUOTA_MICROS,
    ),
    Memory: memory,
    // Set MemorySwap equal to Memory to disable swap (omitting it allows 2x Memory).
    MemorySwap: memory,
    PidsLimit: Math.min(Math.max(resources.pidsLimit ?? DEFAULT_PIDS_LIMIT, 1), MAX_PIDS_LIMIT),
  };
};

const ownLabels = (node: NodeContext, kind: Kind, extra: Labels | undefined): Labels => ({
  ...extra,
  [Label.installation]: node.installation,
  [Label.kind]: kind,
});

export const LOG_CONFIG: HostConfigBody["LogConfig"] & { readonly Type: "json-file" } = {
  Type: "json-file",
  Config: { "max-size": "10m", "max-file": "3" },
};

const portKey = (port: { readonly containerPort: number; readonly protocol: string }) =>
  `${port.containerPort}/${port.protocol}`;

const DISPLAY_LABELS: ReadonlySet<string> = new Set([
  Label.organisationName,
  Label.projectName,
  Label.unitName,
]);

const hashedLabels = (labels: Labels | undefined): Labels | undefined =>
  labels === undefined
    ? undefined
    : Record.fromEntries(Object.entries(labels).filter(([key]) => !DISPLAY_LABELS.has(key)));

// An init reaps what a server's commands leave behind, a killed `unit exec` included.
const runsInit = (kind: Kind) => kind === "server";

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
      ...(spec.labels === undefined ? {} : { labels: hashedLabels(spec.labels) }),
      tmpfsPolicy: TMPFS_POLICY_VERSION,
      ...(runsInit(spec.kind) ? { init: true } : {}),
      env: Record.map(spec.env ?? {}, (value) =>
        typeof value === "string" ? value : { secretVersion: value.version },
      ),
    }),
  );

const baseline = (lsm: Lsm, nested: boolean) =>
  ({
    Privileged: false,
    CapDrop: ["ALL"],
    SecurityOpt: securityOpt(lsm, nested),
    ...(nested ? UNMASKED_SYSTEM_PATHS : {}),
    ReadonlyRootfs: true,
    LogConfig: LOG_CONFIG,
  }) as const;

const exposedPortsOf = (ports: ReadonlyArray<PortBinding>): Pick<CreateBody, "ExposedPorts"> =>
  ports.length === 0
    ? {}
    : { ExposedPorts: Record.fromEntries(Arr.map(ports, (port) => [portKey(port), {}] as const)) };

const portBindingsOf = (ports: ReadonlyArray<PortBinding>): Pick<HostConfigBody, "PortBindings"> =>
  ports.length === 0
    ? {}
    : {
        PortBindings: Record.map(Arr.groupBy(ports, portKey), (bindings) =>
          Arr.map(bindings, (port) => ({ HostIp: port.hostIp, HostPort: String(port.hostPort) })),
        ),
      };

const endpointOf = (network: Extract<NetworkAttachment, { readonly mode: "bridge" }>) => ({
  ...(network.ipv4Address === undefined
    ? {}
    : { IPAMConfig: { IPv4Address: network.ipv4Address } }),
  ...(network.aliases === undefined ? {} : { Aliases: network.aliases }),
});

const networkingOf = (network: NetworkAttachment): Pick<CreateBody, "NetworkingConfig"> =>
  network.mode === "bridge"
    ? { NetworkingConfig: { EndpointsConfig: { [network.network]: endpointOf(network) } } }
    : {};

const networkModeOf = (network: NetworkAttachment) =>
  network.mode === "bridge" ? network.network : network.mode;

// Docker rejects `net.*` sysctls in host network mode; use `NET_BIND_SERVICE` there instead.
// `ipv4Only` turns IPv6 off in the container: on an IPv6 network Docker then gives it no IPv6
// address, and its proxy passes connections to the published ports' IPv6 side to the IPv4 one.
// Those connections end on the host, so its INPUT firewall rules apply to them, where other
// published ports are forwarded past them.
const sysctlsOf = (spec: ContainerCreateSpec): Pick<HostConfigBody, "Sysctls"> =>
  spec.network.mode === "host"
    ? {}
    : {
        Sysctls: {
          "net.ipv4.ip_unprivileged_port_start": "0",
          ...(spec.ipv4Only === true ? { "net.ipv6.conf.all.disable_ipv6": "1" } : {}),
        },
      };

const processOf = (
  spec: ContainerCreateSpec,
): Pick<CreateBody, "Entrypoint" | "Cmd" | "WorkingDir" | "StopSignal"> => ({
  ...(spec.entrypoint === undefined ? {} : { Entrypoint: spec.entrypoint }),
  ...(spec.cmd === undefined ? {} : { Cmd: spec.cmd }),
  ...(spec.workingDir === undefined ? {} : { WorkingDir: spec.workingDir }),
  ...(spec.stopSignal === undefined ? {} : { StopSignal: spec.stopSignal }),
});

const hostConfigOf = (spec: ContainerCreateSpec, node: NodeContext): HostConfigBody => {
  const isWorkload = WORKLOAD_KINDS.has(spec.kind);
  return {
    ...baseline(node.lsm, spec.kind === "builder" && spec.userNamespaces === true),
    CapAdd: spec.capAdd ?? [],
    GroupAdd: Arr.map(spec.groupAdd ?? [], String),
    Tmpfs: tmpfsOf(spec),
    ShmSize:
      spec.shmSizeBytes ??
      (isWorkload ? workloadTmpBytesOf(spec.resources.memoryBytes) : DEFAULT_SHM_BYTES),
    ...updateResourcesBody(spec.resources),
    ...sysctlsOf(spec),
    Mounts: Arr.map(spec.mounts ?? [], mountOf),
    NetworkMode: networkModeOf(spec.network),
    ...portBindingsOf(spec.ports ?? []),
    RestartPolicy: { Name: restartPolicyOf(spec.kind) },
    ...(runsInit(spec.kind) ? { Init: true } : {}),
    ...(spec.streamsOutput === true ? { LogConfig: { Type: "none" } } : {}),
  };
};

const withoutTrailingSlash = (path: string) => (path.length > 1 ? path.replace(/\/+$/u, "") : path);

/** Returns image `VOLUME` paths not covered by an exact mount or tmpfs (parent mounts do not prevent Docker from creating anonymous volumes). */
export const uncoveredVolumes = (
  spec: ContainerCreateSpec,
  declared: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const covered = new Set<string>([
    ...DEFAULT_TMPFS_PATHS,
    ...Arr.map(spec.tmpfs ?? [], (entry) => withoutTrailingSlash(entry.path)),
    ...Arr.map(spec.mounts ?? [], (mount) => withoutTrailingSlash(mount.target)),
  ]);
  return Arr.filter(Arr.map(declared, withoutTrailingSlash), (path) => !covered.has(path));
};

/** Returns true if the image declares `VOLUME path`, the only paths Docker would copy image files up into. */
export const declaresVolume = (declared: ReadonlyArray<string>, path: string): boolean =>
  Arr.some(declared, (volume) => withoutTrailingSlash(volume) === withoutTrailingSlash(path));

export const uncoveredVolumesDetail = (image: string, paths: ReadonlyArray<string>) =>
  `the image ${image} declares VOLUME ${Arr.join(paths, ", ")}, which no mount covers: mount a volume there, or Docker would keep its data outside alloco's storage and quotas`;

export const hostNetworkRefusal = (spec: {
  readonly kind: Kind;
  readonly network: NetworkAttachment;
}): string | undefined =>
  spec.network.mode === "host" && spec.kind !== "gateway"
    ? `container kind "${spec.kind}" may not attach to the host network: only the gateway may`
    : undefined;

export const nestingRefusal = (spec: {
  readonly kind: Kind;
  readonly userNamespaces?: boolean | undefined;
}): string | undefined =>
  spec.userNamespaces === true && spec.kind !== "builder"
    ? `container kind "${spec.kind}" may not nest user namespaces: only a builder may`
    : undefined;

export const createRefusal = (spec: ContainerCreateSpec): string | undefined =>
  hostNetworkRefusal(spec) ?? nestingRefusal(spec);

export const createBody = (spec: ContainerCreateSpec, node: NodeContext): CreateBody => {
  const console = spec.console === true;
  return {
    Image: spec.image,
    User: `${spec.user.uid}:${spec.user.gid}`,
    Labels: { ...ownLabels(node, spec.kind, spec.labels), [Label.spec]: specHash(spec) },
    Env: Arr.map(Record.toEntries(spec.env ?? {}), ([name, value]) => `${name}=${envValue(value)}`),
    ...processOf(spec),
    ...exposedPortsOf(spec.ports ?? []),
    OpenStdin: console,
    StdinOnce: false,
    AttachStdin: console,
    Tty: false,
    ...(UNPROBED_KINDS.has(spec.kind) ? { Healthcheck: { Test: ["NONE"] } } : {}),
    HostConfig: hostConfigOf(spec, node),
    ...networkingOf(spec.network),
  };
};
