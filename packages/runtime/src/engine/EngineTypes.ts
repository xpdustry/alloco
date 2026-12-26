import type { FileMode, Ownership, Ids } from "@alloco/contract";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { Lsm } from "../host/HostResults.ts";
import type { DirectoryIdentity } from "../host/VolumeRoots.ts";
import type { EngineError, EngineFailure, EngineOffline } from "./EngineErrors.ts";
import type { Kind, Labels } from "./Labels.ts";
import type { MaskedBytes, MaskedText } from "./Masking.ts";
import type { OtherMount, PreparedMount, PresentVolume, VolumeMount } from "./VolumePresence.ts";

export const ContainerId = Schema.String.pipe(Schema.brand("ContainerId"));
export type ContainerId = typeof ContainerId.Type;

/** What pauses one run of a container: a later run of it has another `inode`. */
export const Freezer = Schema.Struct({
  id: ContainerId,
  cgroup: Schema.String,
  inode: Schema.String,
});
export type Freezer = typeof Freezer.Type;

export const NetworkId = Schema.String.pipe(Schema.brand("NetworkId"));
export type NetworkId = typeof NetworkId.Type;

export interface EngineInfo {
  readonly serverVersion: string;
  /** The Linux security module that confines the containers. */
  readonly lsm: Lsm;
  /** The IP families in which the host's own firewall refuses all container traffic. */
  readonly forwardingRefused: ReadonlyArray<"IPv4" | "IPv6">;
  readonly ncpu: number;
  readonly memTotalBytes: number;
}

export interface EngineEvent {
  readonly type: string;
  readonly action: string;
  readonly id: string;
  readonly attributes: Labels;
  /** Epoch nanoseconds. */
  readonly timeNano: bigint;
}

export interface EventFilters {
  readonly type?: ReadonlyArray<"container" | "network" | "volume" | "image">;
  readonly event?: ReadonlyArray<string>;
  readonly labels?: Labels;
}

export interface MountInspect {
  readonly type: string;
  readonly name: string | null;
  readonly source: string;
  readonly destination: string;
  readonly readOnly: boolean;
}

export interface ContainerInspect {
  readonly id: ContainerId;
  readonly name: string;
  readonly image: string;
  readonly labels: Labels;
  readonly state: {
    readonly status: string;
    readonly running: boolean;
    readonly paused: boolean;
    readonly oomKilled: boolean;
    readonly exitCode: number;
    readonly startedAt: string | null;
    /** `null` while it runs, and when the engine no longer knows how it ended. */
    readonly finishedAt: string | null;
    /** The host rebooted since it started, so nothing knows how it ended. */
    readonly rebooted: boolean;
    readonly pid: number;
    /** `starting`, `healthy` or `unhealthy`; `null` for an image without a `HEALTHCHECK`. */
    readonly health: string | null;
  };
  readonly mounts: ReadonlyArray<MountInspect>;
  readonly networks: Readonly<
    Record<string, { readonly ipv4Address: string; readonly aliases: ReadonlyArray<string> }>
  >;
  readonly hostConfig: {
    readonly memory: number;
    readonly memorySwap: number;
    readonly cpuPeriod: number;
    readonly cpuQuota: number;
    readonly restartPolicy: string;
  };
}

export interface ContainerSummary {
  readonly id: ContainerId;
  readonly name: string;
  readonly image: string;
  readonly state: "created" | "running" | "paused" | "restarting" | "exited" | "unknown";
  readonly labels: Labels;
}

export interface LiveMounter {
  readonly id: ContainerId;
  readonly name: string;
  readonly state: "running" | "paused" | "restarting" | "unknown";
  readonly labels: Labels;
  readonly mounts: ReadonlyArray<{
    readonly type: string;
    readonly name: string | null;
    readonly source: string;
    readonly destination?: string;
    readonly readOnly: boolean;
    /** The container has another directory than the one at `source` now: a disk came or went since. */
    readonly isElsewhere?: boolean;
  }>;
}

export interface ContainerTraffic {
  readonly rxBytes: number;
  readonly txBytes: number;
}

export interface ContainerStats {
  readonly networks: ContainerTraffic;
  readonly cpuUsageNanos: number;
  readonly memoryBytes: number;
  readonly pids: number;
}

export interface ImageInspect {
  readonly id: string;
  readonly repoDigests: ReadonlyArray<string>;
  readonly volumes: ReadonlyArray<string>;
  readonly user: string;
  readonly entrypoint: ReadonlyArray<string>;
  readonly cmd: ReadonlyArray<string>;
}

export interface ImageSummary {
  readonly id: string;
  readonly repoTags: ReadonlyArray<string>;
  readonly repoDigests: ReadonlyArray<string>;
  readonly sizeBytes: number;
  readonly layers: ReadonlyArray<readonly [digest: string, bytes: number]>;
}

/** Output as a process wrote it. */
export interface RawChunk {
  readonly stream: "stdout" | "stderr";
  readonly chunk: Uint8Array;
}

/** Output that may be stored and sent: its secrets are masked. */
export interface OutputChunk extends RawChunk {
  readonly chunk: MaskedBytes;
}

export interface AttachSession {
  readonly output: Stream.Stream<OutputChunk, EngineOffline | EngineError>;
  readonly write: (bytes: Uint8Array) => Effect.Effect<void, EngineOffline>;
}

export interface ExecSpec {
  readonly cmd: ReadonlyArray<string>;
  readonly workingDir?: string;
  /** `KEY=value` entries added to the container's environment. */
  readonly env?: ReadonlyArray<string>;
}

export interface ExecState {
  readonly running: boolean;
  readonly pid: number | null;
  /** `null` while the command runs. */
  readonly exitCode: number | null;
}

/** A command run in a container as its configured user, without a terminal or stdin. */
export interface ExecSession {
  /** Ends when the command and every process holding its output exit. */
  readonly output: Stream.Stream<OutputChunk, EngineOffline | EngineError>;
  readonly inspect: Effect.Effect<ExecState, EngineFailure>;
}

export interface LogOptions {
  readonly tail?: number;
  readonly follow?: boolean;
}

export interface NetworkCreateSpec {
  readonly name: string;
  readonly kind: Kind;
  readonly labels?: Labels;
  /** An IPv4 `/24`. The first address is the gateway's. */
  readonly subnet: string;
  readonly ipv6?: { readonly subnet: string };
}

export interface NetworkInspect {
  readonly id: NetworkId;
  readonly name: string;
  readonly labels: Labels;
  readonly subnets: ReadonlyArray<string>;
  readonly ipv6: boolean;
  readonly containers: ReadonlyArray<ContainerId>;
}

export interface VolumeCreateSpec {
  readonly name: string;
  readonly kind: "volume" | "gateway-volume" | "recipe-volume";
  readonly labels?: Labels;
  /** The host directory that has the volume's data. The engine keeps the data itself without one. */
  readonly device?: string;
  /**
   * The directory at `device` that was accepted as the volume, also in place of an earlier one.
   * `null` records that none was. Without it, a new volume takes the directory that is there.
   */
  readonly root?: DirectoryIdentity | null;
}

export interface VolumeInspect {
  readonly name: string;
  readonly labels: Labels;
  readonly mountpoint: string;
  /** The directory accepted as the volume, when it has one of its own. */
  readonly root?: DirectoryIdentity;
  readonly options: Labels;
}

export type EnvValue =
  | string
  | { readonly secret: Redacted.Redacted<string>; readonly version: string };

export type Mount =
  | {
      readonly type: "volume";
      readonly name: string;
      readonly volumeId?: Ids.VolumeId;
      readonly target: string;
      readonly readOnly?: boolean;
    }
  | { readonly type: "file"; readonly source: string; readonly target: string }
  | {
      readonly type: "folder";
      readonly source: string;
      readonly target: string;
      readonly readOnly?: boolean;
    }
  /** An image's filesystem, read-only. */
  | { readonly type: "image"; readonly source: string; readonly target: string };

export interface TmpfsMount {
  readonly path: string;
  readonly sizeBytes: number;
  readonly mode?: FileMode.TmpfsMode;
}

export interface LiveResourceUpdate {
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  readonly pidsLimit?: number;
}

export type IsolatedNetworkAttachment =
  | { readonly mode: "none" }
  | {
      readonly mode: "bridge";
      readonly network: string;
      readonly ipv4Address?: string;
      readonly aliases?: ReadonlyArray<string>;
    };

export type NetworkAttachment = IsolatedNetworkAttachment | { readonly mode: "host" };

export interface PortBinding {
  readonly containerPort: number;
  readonly protocol: "tcp" | "udp";
  readonly hostIp: string;
  readonly hostPort: number;
}

interface ContainerCreateBase {
  readonly name: string;
  readonly labels?: Labels;
  readonly image: string;
  readonly user: { readonly uid: Ownership.ContainerUid; readonly gid: Ownership.ContainerGid };
  readonly groupAdd?: ReadonlyArray<number>;
  readonly capAdd?: ReadonlyArray<string>;
  readonly entrypoint?: ReadonlyArray<string>;
  readonly cmd?: ReadonlyArray<string>;
  readonly workingDir?: string;
  /** Sent to stop the container; the image's `STOPSIGNAL` without one. */
  readonly stopSignal?: string;
  readonly env?: Readonly<Record<string, EnvValue>>;
  /** Secrets it can read elsewhere, such as in a file. Masked in its output, as those of `env` are. */
  readonly alsoSecret?: ReadonlyArray<Redacted.Redacted<string>>;
  readonly resources: LiveResourceUpdate;
  readonly tmpfs?: ReadonlyArray<TmpfsMount>;
  readonly shmSizeBytes?: number;
  /** Turns IPv6 off inside the container and gives it no IPv6 address. */
  readonly ipv4Only?: true;
  readonly ports?: ReadonlyArray<PortBinding>;
  readonly console?: boolean;
  /** An attached session reads the output instead of a log, and the container waits for it. */
  readonly streamsOutput?: boolean;
  /** What the container may write to its root filesystem. */
  readonly rootfsBytes?: number;
  readonly readOnlyRootfs?: boolean;
}

type ContainerSettings = ContainerCreateBase &
  (
    | {
        readonly kind: "gateway";
        readonly network: NetworkAttachment;
        readonly userNamespaces?: never;
      }
    | {
        readonly kind: "builder";
        readonly network: IsolatedNetworkAttachment;
        readonly userNamespaces?: boolean;
      }
    | {
        readonly kind: "server" | "helper" | "installer";
        readonly network: IsolatedNetworkAttachment;
        readonly userNamespaces?: never;
      }
  );

export type ContainerCreateSpec<K extends ContainerSettings["kind"] = ContainerSettings["kind"]> =
  ContainerSettings & {
    readonly kind: K;
    readonly mounts?: ReadonlyArray<Mount>;
  };

type RuntimeMount<V> = OtherMount | VolumeMount<V>;

export type RuntimeContainer = ContainerSettings &
  (
    | {
        readonly kind: "server";
        readonly mounts?: ReadonlyArray<
          PreparedMount | RuntimeMount<PresentVolume<"recipe-volume">>
        >;
      }
    | {
        readonly kind: "gateway";
        readonly mounts?: ReadonlyArray<RuntimeMount<PresentVolume<"gateway-volume">>>;
      }
    | {
        readonly kind: "installer" | "helper" | "builder";
        readonly mounts?: ReadonlyArray<RuntimeMount<PresentVolume<"volume" | "recipe-volume">>>;
      }
  );

type Call<A> = Effect.Effect<A, EngineFailure>;

/** Credentials for one registry, used for a single request and never stored. */
export interface RegistryAuth {
  readonly username: string;
  readonly password: Redacted.Redacted<string>;
  readonly serveraddress: string;
}

/** Creates objects labelled with `alloco.installation`, and answers `EngineNotFound` for any other. */
export interface EngineShape {
  readonly installation: string;
  readonly ping: Effect.Effect<void, EngineOffline | EngineError>;
  readonly info: Effect.Effect<EngineInfo, EngineOffline | EngineError>;
  /** Every event after this succeeds is seen. Earlier ones are gone: list the containers instead. */
  readonly events: (
    filters?: EventFilters,
  ) => Effect.Effect<Stream.Stream<EngineEvent, EngineFailure>, EngineFailure, Scope.Scope>;

  readonly createNetwork: (spec: NetworkCreateSpec) => Call<NetworkId>;
  readonly inspectNetwork: (id: NetworkId) => Call<NetworkInspect>;
  readonly listNetworks: (labels?: Labels) => Call<ReadonlyArray<NetworkInspect>>;
  readonly removeNetwork: (id: NetworkId) => Call<void>;

  /** `inspectVolume` answers `EngineNotFound` for as long as the accepted directory is not at `device`. */
  readonly createVolume: (spec: VolumeCreateSpec) => Call<VolumeInspect>;
  readonly inspectVolume: (name: string) => Call<VolumeInspect>;
  readonly listVolumes: (labels?: Labels) => Call<ReadonlyArray<VolumeInspect>>;
  readonly removeVolume: (name: string) => Call<void>;

  readonly pullImage: (ref: string, auth?: RegistryAuth) => Call<ImageInspect>;
  /** The digest `ref`'s registry has for it now, without a pull. */
  readonly resolveImage: (ref: string, auth?: RegistryAuth) => Call<string>;
  readonly inspectImage: (ref: string) => Call<ImageInspect>;
  /** Imports the image named `ref` from an OCI archive and ignores any other name in it. */
  readonly loadImage: <E>(
    ref: string,
    archive: Stream.Stream<Uint8Array, E>,
  ) => Effect.Effect<ImageInspect, EngineFailure | E>;
  readonly removeImage: (ref: string, expectedDigest?: string) => Call<void>;
  readonly listImageTags: (repository: string) => Call<ReadonlyArray<string>>;
  readonly listImages: Call<ReadonlyArray<ImageSummary>>;

  readonly createContainer: (spec: RuntimeContainer) => Call<ContainerId>;
  readonly inspectContainer: (id: ContainerId) => Call<ContainerInspect>;
  readonly listContainers: (labels?: Labels) => Call<ReadonlyArray<ContainerSummary>>;
  /** Lists live containers and those whose state cannot be read across all installations (unfiltered) to detect external volume mounts. */
  readonly listLiveMounters: Call<ReadonlyArray<LiveMounter>>;
  readonly startContainer: (id: ContainerId, caller?: "worker") => Call<void>;
  readonly stopContainer: (
    id: ContainerId,
    options?: { readonly timeoutSeconds?: number },
  ) => Call<void>;
  readonly killContainer: (id: ContainerId, signal?: string) => Call<void>;
  /** Fails for a container that does not run, and on a node that cannot pause one. */
  readonly freezerOf: (id: ContainerId) => Call<Freezer>;
  /** Pauses the run. `freeze` and `thaw` work while the engine does not answer. */
  readonly freeze: (freezer: Freezer) => Call<void>;
  /** Succeeds once the run is confirmed to go on, or if it is over. */
  readonly thaw: (freezer: Freezer) => Call<void>;
  readonly pauseContainer: (id: ContainerId) => Call<void>;
  readonly unpauseContainer: (id: ContainerId) => Call<void>;
  readonly removeContainer: (id: ContainerId, options?: { readonly force?: boolean }) => Call<void>;
  readonly updateContainer: (id: ContainerId, resources: LiveResourceUpdate) => Call<void>;
  readonly waitContainer: (id: ContainerId) => Call<{ readonly exitCode: number }>;
  readonly stats: (id: ContainerId) => Call<ContainerStats>;
  /** `null` while the container is not on a network. Does not check that the container exists. */
  readonly traffic: (id: ContainerId) => Call<ContainerTraffic | null>;
  readonly logs: (
    id: ContainerId,
    options?: LogOptions,
  ) => Stream.Stream<OutputChunk, EngineFailure>;
  readonly attach: (id: ContainerId) => Effect.Effect<AttachSession, EngineFailure, Scope.Scope>;
  /** Masks text made from the container's output, such as a line without its terminal codes. */
  readonly maskText: (id: ContainerId) => Call<(text: string) => MaskedText>;
  /** Fails `EngineConflict` unless the container runs. Closing the scope leaves the command running. */
  readonly exec: (
    id: ContainerId,
    spec: ExecSpec,
  ) => Effect.Effect<ExecSession, EngineFailure, Scope.Scope>;
}
