import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { EngineFailure } from "./EngineErrors.ts";
import type { ContainerId } from "./EngineTypes.ts";
import type { Labels } from "./Labels.ts";

const RestartPolicy = Schema.Literals(["always", "no"]);
export type RestartPolicy = typeof RestartPolicy.Type;

/** A host path. The container does not start while `source` is missing. */
export const BindMount = Schema.Struct({
  source: Schema.NonEmptyString,
  target: Schema.NonEmptyString,
  readOnly: Schema.Boolean,
});
export type BindMount = typeof BindMount.Type;

export const ImageId = Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/u)).pipe(
  Schema.brand("ImageId"),
);
export type ImageId = typeof ImageId.Type;

/** On a container made to replace the one it names. A rename ends that. */
export const REPLACES_LABEL = "alloco.replaces";

export interface SelfContainer {
  readonly id: ContainerId;
  readonly name: string;
  readonly image: string;
  readonly imageId: string;
  readonly env: Readonly<Record<string, string>>;
  /** Remains true while restarting; check `restarting` as well. */
  readonly running: boolean;
  readonly restarting: boolean;
  /** Restarts since the last `start`. */
  readonly restartCount: number;
  readonly restartPolicy: RestartPolicy;
  /** Whether containerd starts it again when it ends. `start` turns this on, `stop` off. */
  readonly watched: boolean;
  readonly labels: Labels;
  readonly mounts: ReadonlyArray<BindMount>;
  /** The host file with its output. */
  readonly logPath: string;
}

export interface SelfSpec {
  readonly name: string;
  readonly image: ImageId;
  readonly env: Readonly<Record<string, string>>;
  readonly mounts: ReadonlyArray<BindMount>;
  readonly labels: Labels;
  readonly restartPolicy: RestartPolicy;
  /** The host directory for its output, in a file named after its ID. */
  readonly logDir: string;
  /** Replaces the image's `CMD`; the image's own when unset. */
  readonly cmd?: ReadonlyArray<string> | undefined;
}

export interface ImageFound {
  readonly id: ImageId;
  readonly repoDigests: ReadonlyArray<string>;
  readonly labels: Labels;
}

type Call<A> = Effect.Effect<A, EngineFailure>;

export interface SelfContainersShape {
  /** Fails when containerd is too old for alloco. */
  readonly version: Call<string>;
  /** Fails when containerd cannot start containers again after a crash or a reboot. */
  readonly restartMonitor: Call<void>;
  /** The host directory with containerd's images and root filesystems. */
  readonly storageDir: Call<string>;
  readonly pullImage: (ref: string) => Call<void>;
  readonly list: Call<ReadonlyArray<SelfContainer>>;
  /** Where an engine directory has the logs of the gateways on this host, other installations' too. */
  readonly gatewayLogs: (engineDir: string) => Call<ReadonlyArray<string>>;
  /** Finds a container by its name or ID. */
  readonly inspect: (ref: string) => Call<Option.Option<SelfContainer>>;
  readonly inspectImage: (ref: string) => Call<Option.Option<ImageFound>>;
  /** Runs `use` with the host path of a file in an image. The path is gone once `use` ends. */
  readonly withImageFile: <A, E, R>(
    image: ImageId,
    file: string,
    use: (path: string) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | EngineFailure, R>;
  readonly create: (spec: SelfSpec) => Call<ContainerId>;
  readonly start: (id: ContainerId) => Call<void>;
  /** Stays stopped, whatever its restart policy is. */
  readonly stop: (id: ContainerId, options: { readonly timeoutSeconds: number }) => Call<void>;
  /** Removes the container and, unless `keepLog`, its log, whether it runs or not. */
  readonly remove: (id: ContainerId, options?: { readonly keepLog?: boolean }) => Call<void>;
  readonly rename: (id: ContainerId, name: string) => Call<void>;
  readonly setRestartPolicy: (id: ContainerId, policy: RestartPolicy) => Call<void>;
  /** Shortens every log that has grown past its limit. */
  readonly boundLogs: Call<void>;
}
