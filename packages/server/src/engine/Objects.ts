import type { FileMode, Ownership } from "@alloco/contract";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { EngineError, EngineFailure, EngineOffline } from "./Errors.ts";
import type { Kind, Labels } from "./Labels.ts";

export const ContainerId = Schema.String.pipe(Schema.brand("ContainerId"));
export type ContainerId = typeof ContainerId.Type;

export const NetworkId = Schema.String.pipe(Schema.brand("NetworkId"));
export type NetworkId = typeof NetworkId.Type;

export interface EngineInfo {
  readonly serverVersion: string;
  readonly apiVersion: string;
  readonly rootless: boolean;
  readonly cgroupDriver: string;
  readonly cgroupVersion: string;
  readonly securityOptions: ReadonlyArray<string>;
  readonly loggingDriver: string;
  readonly ncpu: number;
  readonly memTotalBytes: number;
  /**
   * Default `bridge` network `Created` timestamp (ISO 8601), which moby recreates on daemon start
   * when no live containers are restored (`daemon/daemon_unix.go`, `configureNetworking`); `null`
   * if absent.
   */
  readonly daemonStartedAt: string | null;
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
  /** Replays daemon events from this epoch-nanosecond timestamp onward (Docker keeps the last 256 in memory, lost on restart). */
  readonly since?: bigint;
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
    readonly finishedAt: string | null;
    readonly pid: number;
    /** Docker's `State.Health.Status` (`starting`, `healthy` or `unhealthy`); `null` for an image without a `HEALTHCHECK`. */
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
    readonly pidsLimit: number | null;
    readonly restartPolicy: string;
    /** The tmpfs mounts as created (path to mount options, e.g. `rw,noexec,size=268435456`): resizing a container live leaves them alone. */
    readonly tmpfs: Readonly<Record<string, string>>;
    /** The `/dev/shm` size in bytes, as created. */
    readonly shmSize: number;
  };
}

export interface ContainerSummary {
  readonly id: ContainerId;
  readonly name: string;
  readonly image: string;
  readonly state: string;
  readonly labels: Labels;
}

export interface LiveMounter {
  readonly id: ContainerId;
  readonly name: string;
  readonly state: "running" | "paused" | "restarting";
  readonly labels: Labels;
  readonly mounts: ReadonlyArray<{
    readonly type: string;
    readonly name: string | null;
    readonly source: string;
    readonly readOnly: boolean;
  }>;
}

export interface ContainerStats {
  readonly networks: { readonly rxBytes: number; readonly txBytes: number };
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
}

export interface PathStat {
  readonly name: string;
  readonly size: number;
  readonly kind: "file" | "directory" | "symlink" | "other";
  readonly mode: FileMode.FileMode;
  readonly mtime: string;
  readonly linkTarget: string;
}

export interface ArchiveRead {
  readonly stat: PathStat;
  readonly tar: Stream.Stream<Uint8Array, EngineOffline>;
}

export interface OutputChunk {
  readonly stream: "stdout" | "stderr";
  readonly chunk: Uint8Array;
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
  /** Set from the moment Docker starts the command; moby marks an exec running before that. */
  readonly running: boolean;
  /** `null` until the command's process exists, and for a command that never started. */
  readonly pid: number | null;
  /** `null` while the command runs, and before Docker has started it (`running` is then `false`). */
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
  readonly subnet?: string;
  readonly gateway?: string;
  readonly ipv6?: { readonly subnet: string; readonly gateway: string };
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
  readonly kind: Kind;
  readonly labels?: Labels;
  /** Binds the volume to a host directory (`type=none,o=bind,device=<dir>`). */
  readonly device?: string;
}

export interface VolumeInspect {
  readonly name: string;
  readonly labels: Labels;
  readonly mountpoint: string;
  readonly options: Labels;
}

export type EnvValue =
  | string
  | { readonly secret: Redacted.Redacted<string>; readonly version: string };

export type Mount =
  | {
      readonly type: "volume";
      readonly name: string;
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
  /** Read-only image filesystem mount (Docker API 1.48+). */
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
  readonly resources: LiveResourceUpdate;
  readonly tmpfs?: ReadonlyArray<TmpfsMount>;
  readonly shmSizeBytes?: number;
  /** IPv6 off inside the container: Docker then gives it no IPv6 address on an IPv6 network. */
  readonly ipv4Only?: true;
  readonly mounts?: ReadonlyArray<Mount>;
  readonly ports?: ReadonlyArray<PortBinding>;
  readonly console?: boolean;
  /** Disables Docker log driver (`LogConfig: none`) when stdout is consumed directly over attach. */
  readonly streamsOutput?: boolean;
}

export type ContainerCreateSpec = ContainerCreateBase &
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
        readonly kind: Exclude<Kind, "gateway" | "builder">;
        readonly network: IsolatedNetworkAttachment;
        readonly userNamespaces?: never;
      }
  );

type Call<A> = Effect.Effect<A, EngineFailure>;

/** Credentials for one registry, sent to the daemon with a single request and never stored there. */
export interface RegistryAuth {
  readonly username: string;
  readonly password: Redacted.Redacted<string>;
  readonly serveraddress: string;
}

/** Installation-scoped Docker engine client: tags created objects with `alloco.installation` and treats unowned objects as `EngineNotFound`. */
export interface EngineShape {
  readonly installation: string;
  readonly ping: Effect.Effect<void, EngineOffline | EngineError>;
  readonly info: Effect.Effect<EngineInfo, EngineOffline | EngineError>;
  /**
   * Subscribes to daemon events after Docker sends HTTP headers. Note: moby 29.7.0 flushes headers
   * slightly before registering the subscriber (`getEvents` in `system_routes.go`), so events in
   * that window can be missed without `since`.
   */
  readonly events: (
    filters?: EventFilters,
  ) => Effect.Effect<Stream.Stream<EngineEvent, EngineFailure>, EngineFailure, Scope.Scope>;

  readonly createNetwork: (spec: NetworkCreateSpec) => Call<NetworkId>;
  readonly inspectNetwork: (id: NetworkId) => Call<NetworkInspect>;
  readonly listNetworks: (labels?: Labels) => Call<ReadonlyArray<NetworkInspect>>;
  readonly removeNetwork: (id: NetworkId) => Call<void>;

  readonly createVolume: (spec: VolumeCreateSpec) => Call<VolumeInspect>;
  readonly inspectVolume: (name: string) => Call<VolumeInspect>;
  readonly listVolumes: (labels?: Labels) => Call<ReadonlyArray<VolumeInspect>>;
  readonly removeVolume: (name: string) => Call<void>;

  readonly pullImage: (ref: string, auth?: RegistryAuth) => Call<ImageInspect>;
  /** The manifest digest `ref`'s registry holds for it now, asking the registry and pulling nothing. */
  readonly resolveImage: (ref: string, auth?: RegistryAuth) => Call<string>;
  readonly inspectImage: (ref: string) => Call<ImageInspect>;
  readonly loadImage: <E>(
    tar: Stream.Stream<Uint8Array, E>,
  ) => Effect.Effect<void, EngineFailure | E>;
  readonly removeImage: (ref: string) => Call<void>;
  readonly listImageTags: (repository: string) => Call<ReadonlyArray<string>>;
  readonly listImages: Call<ReadonlyArray<ImageSummary>>;

  readonly createContainer: (spec: ContainerCreateSpec) => Call<ContainerId>;
  readonly inspectContainer: (id: ContainerId) => Call<ContainerInspect>;
  readonly listContainers: (labels?: Labels) => Call<ReadonlyArray<ContainerSummary>>;
  /** Lists all running, paused, or restarting containers across all installations (unfiltered) to detect external volume mounts. */
  readonly listLiveMounters: Call<ReadonlyArray<LiveMounter>>;
  readonly startContainer: (id: ContainerId) => Call<void>;
  readonly stopContainer: (
    id: ContainerId,
    options?: { readonly timeoutSeconds?: number },
  ) => Call<void>;
  readonly killContainer: (id: ContainerId, signal?: string) => Call<void>;
  readonly pauseContainer: (id: ContainerId) => Call<void>;
  readonly unpauseContainer: (id: ContainerId) => Call<void>;
  readonly removeContainer: (id: ContainerId, options?: { readonly force?: boolean }) => Call<void>;
  readonly updateContainer: (id: ContainerId, resources: LiveResourceUpdate) => Call<void>;
  readonly waitContainer: (id: ContainerId) => Call<{ readonly exitCode: number }>;
  readonly stats: (id: ContainerId) => Call<ContainerStats>;
  readonly logs: (
    id: ContainerId,
    options?: LogOptions,
  ) => Stream.Stream<OutputChunk, EngineFailure>;
  readonly attach: (id: ContainerId) => Effect.Effect<AttachSession, EngineFailure, Scope.Scope>;
  /**
   * Fails `EngineConflict` unless the container runs, and `EngineOffline` when Docker has not
   * answered the start within the control-call budget; closing the scope stops reading, not the
   * command.
   */
  readonly exec: (
    id: ContainerId,
    spec: ExecSpec,
  ) => Effect.Effect<ExecSession, EngineFailure, Scope.Scope>;
  readonly readArchive: (
    id: ContainerId,
    path: string,
  ) => Effect.Effect<ArchiveRead, EngineFailure, Scope.Scope>;
}
