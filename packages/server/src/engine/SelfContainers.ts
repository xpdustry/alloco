/** Unfiltered Docker client for alloco's own containers (`alloco`, `alloco-old`), used only by the installer and updater because `Engine` hides unlabelled containers. */
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import * as Bounded from "#fibers/Bounded.ts";

import { EngineError, type EngineFailure, EngineOffline } from "./Errors.ts";
import { LOG_CONFIG } from "./Hardening.ts";
import type { Labels } from "./Labels.ts";
import { API_VERSION, decoded, lines, refusalOf } from "./Live.ts";
import * as Multiplexed from "./Multiplexed.ts";
import { ContainerId } from "./Objects.ts";
import { Progress } from "./Wire.ts";

export type RestartPolicy = "always" | "unless-stopped" | "on-failure" | "no";

/** A bind mount whose host source must already exist: Docker refuses to start the container rather than make an empty directory there. */
export interface BindMount {
  readonly source: string;
  readonly target: string;
  readonly readOnly: boolean;
}

export interface SelfContainer {
  readonly id: ContainerId;
  readonly name: string;
  readonly image: string;
  readonly imageId: string;
  readonly env: Readonly<Record<string, string>>;
  /** Remains true while restarting; check `restarting` as well. */
  readonly running: boolean;
  readonly restarting: boolean;
  readonly restartCount: number;
  readonly restartPolicy: string;
  readonly labels: Labels;
  readonly binds: ReadonlyArray<string>;
  readonly mounts: ReadonlyArray<BindMount>;
}

export const ImageId = Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/u)).pipe(
  Schema.brand("ImageId"),
);
export type ImageId = typeof ImageId.Type;

export interface SelfSpec {
  readonly name: string;
  readonly image: ImageId;
  readonly env: Readonly<Record<string, string>>;
  readonly binds: ReadonlyArray<string>;
  readonly mounts?: ReadonlyArray<BindMount> | undefined;
  readonly networkMode: string;
  readonly usernsMode?: string | undefined;
  readonly labels: Labels;
  readonly restartPolicy: RestartPolicy;
  readonly capAdd?: ReadonlyArray<string> | undefined;
  /** Replaces the image's `CMD`; the image's own when unset. */
  readonly cmd?: ReadonlyArray<string> | undefined;
}

export interface ImageFound {
  readonly id: ImageId;
  readonly repoDigests: ReadonlyArray<string>;
  readonly labels: Labels;
}

export interface EngineInfo {
  readonly cgroupVersion: string;
  readonly securityOptions: ReadonlyArray<string>;
  readonly rootDir: string;
}

type Call<A> = Effect.Effect<A, EngineFailure>;

export interface EngineVersion {
  readonly version: string;
  readonly apiVersion: string;
}

export const apiAtLeast = (found: string, wanted: string = API_VERSION) => {
  const [major = 0, minor = 0] = found.split(".").map(Number);
  const [wantedMajor = 0, wantedMinor = 0] = wanted.split(".").map(Number);
  return major !== wantedMajor ? major > wantedMajor : minor >= wantedMinor;
};

export { API_VERSION };

export interface SelfContainersShape {
  /** Queries unversioned `GET /version` so daemons older than `API_VERSION` still respond. */
  readonly version: Call<EngineVersion>;
  readonly info: Call<EngineInfo>;
  readonly pullImage: (ref: string) => Call<void>;
  readonly inspect: (ref: string) => Call<Option.Option<SelfContainer>>;
  readonly inspectImage: (ref: string) => Call<Option.Option<ImageFound>>;
  readonly create: (spec: SelfSpec) => Call<ContainerId>;
  readonly start: (id: ContainerId) => Call<void>;
  readonly stop: (id: ContainerId, options: { readonly timeoutSeconds: number }) => Call<void>;
  /** Force-removes the container whether running or stopped. */
  readonly remove: (id: ContainerId) => Call<void>;
  readonly rename: (id: ContainerId, name: string) => Call<void>;
  readonly setRestartPolicy: (id: ContainerId, policy: RestartPolicy) => Call<void>;
  /** Returns the timestamp of the last line `docker logs` can read (Docker's `json-file` reader stops at the first torn record after ENOSPC). */
  readonly lastLogAt: (id: ContainerId) => Call<Option.Option<number>>;
}

type Shape = SelfContainersShape;

export class SelfContainers extends Context.Service<SelfContainers, Shape>()(
  "alloco/engine/SelfContainers",
) {}

const HOST = "http://docker";
const BASE = `${HOST}/v${API_VERSION}`;
const CONTROL_TIMEOUT = Duration.seconds(30);
const PULL_TIMEOUT = Duration.minutes(5);
const STOP_SLACK_SECONDS = 15;

const Labelled = Schema.Record(Schema.String, Schema.String).pipe(
  Schema.NullOr,
  Schema.optionalKey,
);
const Inspected = Schema.Struct({
  Id: ContainerId,
  Name: Schema.String,
  Image: Schema.String,
  RestartCount: Schema.Int.pipe(Schema.optionalKey),
  Config: Schema.Struct({
    Image: Schema.String,
    Env: Schema.Array(Schema.String).pipe(Schema.NullOr, Schema.optionalKey),
    Labels: Labelled,
  }),
  State: Schema.Struct({
    Running: Schema.Boolean,
    Restarting: Schema.Boolean.pipe(Schema.optionalKey),
  }),
  HostConfig: Schema.Struct({
    RestartPolicy: Schema.Struct({ Name: Schema.String }).pipe(Schema.NullOr, Schema.optionalKey),
    Binds: Schema.Array(Schema.String).pipe(Schema.NullOr, Schema.optionalKey),
    Mounts: Schema.Array(
      Schema.Struct({
        Type: Schema.String,
        Source: Schema.String.pipe(Schema.optionalKey),
        Target: Schema.String,
        ReadOnly: Schema.Boolean.pipe(Schema.optionalKey),
      }),
    ).pipe(Schema.NullOr, Schema.optionalKey),
  }),
});
const ImageInspected = Schema.Struct({
  Id: ImageId,
  RepoDigests: Schema.Array(Schema.String).pipe(Schema.NullOr, Schema.optionalKey),
  Config: Schema.Struct({ Labels: Labelled }).pipe(Schema.NullOr, Schema.optionalKey),
});
const Info = Schema.Struct({
  CgroupVersion: Schema.String.pipe(Schema.optionalKey),
  SecurityOptions: Schema.Array(Schema.String).pipe(Schema.NullOr, Schema.optionalKey),
  DockerRootDir: Schema.String,
});
const Created = Schema.Struct({ Id: ContainerId });
const Version = Schema.Struct({ Version: Schema.String, ApiVersion: Schema.String });
const envOf = (entries: ReadonlyArray<string>) =>
  Record.fromEntries(
    Arr.map(entries, (entry) => {
      const at = entry.indexOf("=");
      return at < 0 ? [entry, ""] : [entry.slice(0, at), entry.slice(at + 1)];
    }),
  );
const unslashed = (name: string) => (Str.startsWith("/")(name) ? Str.slice(1)(name) : name);

// Moby pulls every tag if neither tag nor digest is specified; default to `:latest`.
const tagged = (ref: string) =>
  ref.includes("@") || ref.lastIndexOf(":") > ref.lastIndexOf("/") ? ref : `${ref}:latest`;

const containerPath = (id: string, action?: string) =>
  `/containers/${encodeURIComponent(id)}${action === undefined ? "" : `/${action}`}`;

const absent = <A>(effect: Call<A>): Call<Option.Option<A>> =>
  effect.pipe(Effect.asSome, Effect.catchTags({ EngineNotFound: () => Effect.succeedNone }));

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const client = http.pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl(BASE)));

  const call = Effect.fnUntraced(function* (
    operation: string,
    ref: string,
    request: HttpClientRequest.HttpClientRequest,
    budget: Duration.Duration = CONTROL_TIMEOUT,
  ) {
    const response = yield* client.execute(request).pipe(
      Effect.mapError((cause) => EngineOffline.make({ operation, cause })),
      Effect.timeoutOrElse({
        duration: budget,
        orElse: () => Effect.fail(EngineOffline.make({ operation, cause: "no answer" })),
      }),
    );
    if (response.status >= 400) {
      return yield* yield* refusalOf(operation, response, { kind: "container", id: ref });
    }
    return response;
  });

  const control = (
    operation: string,
    id: ContainerId,
    request: HttpClientRequest.HttpClientRequest,
    budget?: Duration.Duration,
  ) => call(operation, id, request, budget).pipe(Effect.asVoid);

  const inspect: SelfContainersShape["inspect"] = (ref) =>
    call("self.inspect", ref, HttpClientRequest.get(containerPath(ref, "json"))).pipe(
      Effect.flatMap(decoded("self.inspect", Inspected)),
      Effect.map((raw): SelfContainer => ({
        id: raw.Id,
        name: unslashed(raw.Name),
        image: raw.Config.Image,
        imageId: raw.Image,
        env: envOf(raw.Config.Env ?? []),
        running: raw.State.Running,
        restarting: raw.State.Restarting ?? false,
        restartCount: raw.RestartCount ?? 0,
        restartPolicy: raw.HostConfig.RestartPolicy?.Name ?? "no",
        labels: raw.Config.Labels ?? {},
        binds: raw.HostConfig.Binds ?? [],
        mounts: Arr.filterMap(raw.HostConfig.Mounts ?? [], (mount) =>
          mount.Type === "bind" && mount.Source !== undefined
            ? Result.succeed({
                source: mount.Source,
                target: mount.Target,
                readOnly: mount.ReadOnly ?? false,
              })
            : Result.failVoid,
        ),
      })),
      absent,
    );

  const inspectImage: SelfContainersShape["inspectImage"] = (ref) =>
    call(
      "self.inspectImage",
      ref,
      HttpClientRequest.get(`/images/${encodeURIComponent(ref)}/json`),
    ).pipe(
      Effect.flatMap(decoded("self.inspectImage", ImageInspected)),
      Effect.map((raw): ImageFound => ({
        id: raw.Id,
        repoDigests: raw.RepoDigests ?? [],
        labels: raw.Config?.Labels ?? {},
      })),
      absent,
    );

  const create: SelfContainersShape["create"] = (spec) =>
    call(
      "self.create",
      spec.name,
      HttpClientRequest.post("/containers/create").pipe(
        HttpClientRequest.setUrlParam("name", spec.name),
        HttpClientRequest.bodyJsonUnsafe({
          Image: spec.image,
          ...(spec.cmd === undefined ? {} : { Cmd: spec.cmd }),
          Env: Arr.map(Record.toEntries(spec.env), ([key, value]) => `${key}=${value}`),
          Labels: spec.labels,
          HostConfig: {
            Binds: spec.binds,
            ...(spec.mounts === undefined || spec.mounts.length === 0
              ? {}
              : {
                  // Bind mounts never create a missing source unless `CreateMountpoint` says so (API 1.42+).
                  Mounts: Arr.map(spec.mounts, (mount) => ({
                    Type: "bind",
                    Source: mount.source,
                    Target: mount.target,
                    ReadOnly: mount.readOnly,
                    BindOptions: { CreateMountpoint: false },
                  })),
                }),
            NetworkMode: spec.networkMode,
            ...(spec.usernsMode === undefined ? {} : { UsernsMode: spec.usernsMode }),
            RestartPolicy: { Name: spec.restartPolicy },
            ...(spec.capAdd === undefined ? {} : { CapAdd: spec.capAdd }),
            LogConfig: LOG_CONFIG,
          },
        }),
      ),
    ).pipe(
      Effect.flatMap(decoded("self.create", Created)),
      Effect.map((created) => created.Id),
    );

  const version: SelfContainersShape["version"] = http
    .execute(HttpClientRequest.get(`${HOST}/version`))
    .pipe(
      Effect.mapError((cause) => EngineOffline.make({ operation: "self.version", cause })),
      Effect.timeoutOrElse({
        duration: CONTROL_TIMEOUT,
        orElse: () =>
          Effect.fail(EngineOffline.make({ operation: "self.version", cause: "no answer" })),
      }),
      Effect.flatMap(decoded("self.version", Version)),
      Effect.map((raw): EngineVersion => ({ version: raw.Version, apiVersion: raw.ApiVersion })),
    );

  const info: SelfContainersShape["info"] = call(
    "self.info",
    "info",
    HttpClientRequest.get("/info"),
  ).pipe(
    Effect.flatMap(decoded("self.info", Info)),
    Effect.map((raw): EngineInfo => ({
      cgroupVersion: raw.CgroupVersion ?? "1",
      securityOptions: raw.SecurityOptions ?? [],
      rootDir: raw.DockerRootDir,
    })),
  );

  const pullImage: SelfContainersShape["pullImage"] = (ref) =>
    Effect.scoped(
      Effect.gen(function* () {
        const response = yield* call(
          "self.pullImage",
          ref,
          HttpClientRequest.post("/images/create").pipe(
            HttpClientRequest.setUrlParam("fromImage", tagged(ref)),
          ),
          PULL_TIMEOUT,
        );
        yield* response.stream.pipe(
          Stream.mapError((cause) => EngineOffline.make({ operation: "self.pullImage", cause })),
          lines("self.pullImage", Progress),
          Bounded.each((progress) => {
            const detail = progress.errorDetail?.message ?? progress.error;
            return detail === undefined
              ? Effect.void
              : Effect.fail(EngineError.make({ operation: "self.pullImage", detail }));
          }),
        );
      }),
    ).pipe(
      // Bound the full pull including progress streaming so a stalled daemon cannot hold the update lock forever.
      Effect.timeoutOrElse({
        duration: PULL_TIMEOUT,
        orElse: () =>
          Effect.fail(EngineOffline.make({ operation: "self.pullImage", cause: "timed out" })),
      }),
    );

  const lastLogAt: SelfContainersShape["lastLogAt"] = (id) =>
    Effect.scoped(
      Effect.gen(function* () {
        const response = yield* call(
          "self.logs",
          id,
          HttpClientRequest.get(containerPath(id, "logs")).pipe(
            HttpClientRequest.setUrlParams({ stdout: "true", stderr: "true", timestamps: "true" }),
          ),
        );
        return yield* response.stream.pipe(
          Stream.mapError((cause) => EngineOffline.make({ operation: "self.logs", cause })),
          Multiplexed.demultiplex("self.logs"),
          Stream.runFold(Option.none<number>, (last, output) => {
            const text = new TextDecoder().decode(output.chunk.subarray(0, 40));
            const at = Date.parse(text.slice(0, text.indexOf(" ")));
            return Number.isNaN(at) ? last : Option.some(at);
          }),
        );
      }),
    );

  return SelfContainers.of({
    version,
    lastLogAt,
    info,
    pullImage,
    inspect,
    inspectImage,
    create,
    start: (id) => control("self.start", id, HttpClientRequest.post(containerPath(id, "start"))),
    stop: (id, { timeoutSeconds }) =>
      control(
        "self.stop",
        id,
        HttpClientRequest.post(containerPath(id, "stop")).pipe(
          HttpClientRequest.setUrlParam("t", String(timeoutSeconds)),
        ),
        Duration.seconds(timeoutSeconds + STOP_SLACK_SECONDS),
      ),
    remove: (id) =>
      control(
        "self.remove",
        id,
        HttpClientRequest.delete(containerPath(id)).pipe(
          HttpClientRequest.setUrlParam("force", "true"),
        ),
      ),
    rename: (id, name) =>
      control(
        "self.rename",
        id,
        HttpClientRequest.post(containerPath(id, "rename")).pipe(
          HttpClientRequest.setUrlParam("name", name),
        ),
      ),
    setRestartPolicy: (id, policy) =>
      control(
        "self.update",
        id,
        HttpClientRequest.post(containerPath(id, "update")).pipe(
          HttpClientRequest.bodyJsonUnsafe({ RestartPolicy: { Name: policy } }),
        ),
      ),
  });
});

/** Built fresh so the Docker socket's agent is never shared with other HTTP clients. */
export const layer = (options: { readonly socketPath: string }) =>
  Layer.effect(SelfContainers, make).pipe(
    Layer.provide(
      Layer.fresh(NodeHttpClient.layerNodeHttpOptions({ socketPath: options.socketPath })),
    ),
  );
