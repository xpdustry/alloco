import * as Arr from "effect/Array";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";

import { type Kind, type Labels } from "./Labels.ts";
import type {
  ContainerCreateSpec,
  EnvValue,
  LiveResourceUpdate,
  NetworkAttachment,
  PortBinding,
} from "./Objects.ts";
import * as Policy from "./Policy.ts";
import { prefixEpermJson } from "./Seccomp.ts";

// The policy lives in `Policy.ts`; this module spells it in Docker's Engine API.
export { type Lsm, lsmOf, type NodeContext, specHash } from "./Policy.ts";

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

const restartPolicyOf = (restart: Policy.Resolved["restart"]) =>
  restart === "always" ? "always" : "no";

const APPARMOR_PROFILES = { default: "docker-default", unconfined: "unconfined" } as const;

// Docker reads these in any order; this is the order nodes have always been sent. Under SELinux
// nothing is sent: the container keeps Docker's default label.
const securityOpt = (resolved: Policy.Resolved): ReadonlyArray<string> => {
  const noNewPrivileges = resolved.noNewPrivileges ? ["no-new-privileges=true"] : [];
  const apparmor =
    resolved.lsm.module === "apparmor"
      ? [`apparmor=${APPARMOR_PROFILES[resolved.lsm.profile]}`]
      : [];
  return resolved.seccomp === "alloco"
    ? [...noNewPrivileges, ...apparmor, `seccomp=${prefixEpermJson}`]
    : [...noNewPrivileges, "seccomp=unconfined", ...apparmor];
};

// Docker Engine API rejects `systempaths=unconfined` in SecurityOpt; clear MaskedPaths/ReadonlyPaths directly.
const UNMASKED_SYSTEM_PATHS = { MaskedPaths: [], ReadonlyPaths: [] } as const;

// Moby defaults `HostConfig.Tmpfs` to `noexec`, so set `exec` explicitly when needed.
const tmpfsOptions = (tmpfs: Policy.Tmpfs) =>
  `rw,${tmpfs.exec ? "exec" : "noexec"},nosuid,nodev,size=${tmpfs.bytes},mode=${tmpfs.mode.toString(8)}`;

const mountOf = (mount: Policy.ResolvedMount): DockerMount =>
  mount.kind === "volume"
    ? {
        Type: "volume",
        Source: mount.source,
        Target: mount.target,
        ReadOnly: mount.readOnly,
        VolumeOptions: { NoCopy: true },
      }
    : { Type: mount.kind, Source: mount.source, Target: mount.target, ReadOnly: mount.readOnly };

const envValue = (value: EnvValue) =>
  typeof value === "string" ? value : Redacted.value(value.secret);

const resourcesBodyOf = (limits: Policy.Limits): ResourcesBody => ({
  CpuPeriod: limits.cpuPeriodMicros,
  CpuQuota: limits.cpuQuotaMicros,
  Memory: limits.memoryBytes,
  // Docker counts swap into MemorySwap: equal to Memory means none (omitting it allows 2x Memory).
  MemorySwap: limits.memoryBytes + limits.swapBytes,
  PidsLimit: limits.pids,
});

export const updateResourcesBody = (resources: LiveResourceUpdate): ResourcesBody =>
  resourcesBodyOf(Policy.limitsOf(resources));

export const LOG_CONFIG: HostConfigBody["LogConfig"] & { readonly Type: "json-file" } = {
  Type: "json-file",
  Config: { "max-size": "10m", "max-file": "3" },
};

const UNLOGGED: HostConfigBody["LogConfig"] = { Type: "none" };

const portKey = (port: { readonly containerPort: number; readonly protocol: string }) =>
  `${port.containerPort}/${port.protocol}`;

const baseline = (resolved: Policy.Resolved) =>
  ({
    Privileged: false,
    CapDrop: ["ALL"],
    SecurityOpt: securityOpt(resolved),
    ...(resolved.systemPaths === "unmasked" ? UNMASKED_SYSTEM_PATHS : {}),
    ReadonlyRootfs: true,
    LogConfig: resolved.output === "streamed" ? UNLOGGED : LOG_CONFIG,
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

const sysctlsOf = (resolved: Policy.Resolved): Pick<HostConfigBody, "Sysctls"> =>
  Object.keys(resolved.sysctls).length === 0 ? {} : { Sysctls: resolved.sysctls };

const processOf = (
  process: Policy.Process,
): Pick<CreateBody, "Entrypoint" | "Cmd" | "WorkingDir" | "StopSignal"> => ({
  ...(process.entrypoint === undefined ? {} : { Entrypoint: process.entrypoint }),
  ...(process.cmd === undefined ? {} : { Cmd: process.cmd }),
  ...(process.workingDir === undefined ? {} : { WorkingDir: process.workingDir }),
  ...(process.stopSignal === undefined ? {} : { StopSignal: process.stopSignal }),
});

const hostConfigOf = (resolved: Policy.Resolved): HostConfigBody => ({
  ...baseline(resolved),
  CapAdd: resolved.capabilities,
  GroupAdd: Arr.map(resolved.groups, String),
  Tmpfs: Record.fromEntries(
    Arr.map(resolved.tmpfs, (tmpfs) => [tmpfs.path, tmpfsOptions(tmpfs)] as const),
  ),
  ShmSize: resolved.shmBytes,
  ...resourcesBodyOf(resolved.limits),
  ...sysctlsOf(resolved),
  Mounts: Arr.map(resolved.mounts, mountOf),
  NetworkMode: networkModeOf(resolved.network),
  ...portBindingsOf(resolved.ports),
  RestartPolicy: { Name: restartPolicyOf(resolved.restart) },
  ...(resolved.init ? { Init: true } : {}),
});

/** Spells a resolved container in Docker's create body: the only place secrets are unwrapped. */
const bodyOf = (resolved: Policy.Resolved): CreateBody => ({
  Image: resolved.image,
  User: `${resolved.user.uid}:${resolved.user.gid}`,
  Labels: resolved.labels,
  Env: Arr.map(
    Record.toEntries(resolved.process.env),
    ([name, value]) => `${name}=${envValue(value)}`,
  ),
  ...processOf(resolved.process),
  ...exposedPortsOf(resolved.ports),
  OpenStdin: resolved.console,
  StdinOnce: false,
  AttachStdin: resolved.console,
  Tty: false,
  ...(resolved.imageHealthcheck ? {} : { Healthcheck: { Test: ["NONE"] } }),
  HostConfig: hostConfigOf(resolved),
  ...networkingOf(resolved.network),
});

/** Returns image `VOLUME` paths not covered by an exact mount or tmpfs (parent mounts do not prevent Docker from creating anonymous volumes). */
export const uncoveredVolumes = (
  spec: ContainerCreateSpec,
  declared: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const covered = new Set<string>([
    ...Policy.DEFAULT_TMPFS_PATHS,
    ...Arr.map(spec.tmpfs ?? [], (entry) => Policy.withoutTrailingSlash(entry.path)),
    ...Arr.map(spec.mounts ?? [], (mount) => Policy.withoutTrailingSlash(mount.target)),
  ]);
  return Arr.filter(Arr.map(declared, Policy.withoutTrailingSlash), (path) => !covered.has(path));
};

/** Returns true if the image declares `VOLUME path`, the only paths Docker would copy image files up into. */
export const declaresVolume = (declared: ReadonlyArray<string>, path: string): boolean =>
  Arr.some(
    declared,
    (volume) => Policy.withoutTrailingSlash(volume) === Policy.withoutTrailingSlash(path),
  );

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

export const createBody = (spec: ContainerCreateSpec, node: Policy.NodeContext): CreateBody =>
  bodyOf(Policy.resolve(spec, node));
