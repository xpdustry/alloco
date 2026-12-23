import { Ownership } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Bytes from "effect/Bytes";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as TxScope from "#locks/TxScope.ts";

import { Engine } from "./Engine.ts";
import {
  EngineBadRequest,
  EngineConflict,
  EngineError,
  EngineNotFound,
  EngineOffline,
  registryTimeout,
  RootlessEngine,
} from "./Errors.ts";
import * as Hardening from "./Hardening.ts";
import { repositoryOf } from "./ImageRef.ts";
import { Label, type Labels, type ResourceType, carries, isOwned, isOwnedEvent } from "./Labels.ts";
import { registryAuthHeader } from "./Live.ts";
import {
  ContainerId,
  type ContainerInspect,
  type ContainerStats,
  type EngineEvent,
  type EngineInfo,
  type EngineShape,
  type ExecSpec,
  type ExecState,
  type ImageInspect,
  type Mount,
  NetworkId,
  type NetworkInspect,
  type OutputChunk,
  type PathStat,
  type RegistryAuth,
  type VolumeInspect,
} from "./Objects.ts";
import * as Policy from "./Policy.ts";

type Status = "created" | "running" | "paused" | "exited";

interface FakeContainer {
  readonly id: ContainerId;
  name: string;
  readonly image: string;
  readonly labels: Labels;
  readonly resolved: Policy.Resolved;
  status: Status;
  exitCode: number;
  oomKilled: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  limits: Policy.Limits;
  exited: Deferred.Deferred<number>;
  readonly stdin: Array<Uint8Array>;
  output: Queue.Queue<OutputChunk, Cause.Done>;
  attaches: number;
  readonly logs: Array<OutputChunk>;
  readonly followers: Set<Queue.Queue<OutputChunk, Cause.Done>>;
  stats: ContainerStats;
  readonly detachedFrom: Set<string>;
  ignoresStop: boolean;
  /** Done once a signal it ignores came. */
  readonly signalled: Deferred.Deferred<void>;
  health: string | null;
  /** Reported as Docker's `restarting`, between a restart policy's stop and start. */
  restarting: boolean;
}

interface Created {
  readonly id: ContainerId;
  readonly name: string;
  readonly resolved: Policy.Resolved;
}

/**
 * `created` with its env as the process sees it, for a test that scans what was created for a
 * secret: a Redacted value serializes the same whatever it holds, so it would hide one.
 */
export const revealed = (created: Created) => ({
  ...created,
  resolved: {
    ...created.resolved,
    process: { ...created.resolved.process, env: Policy.envLines(created.resolved.process) },
  },
});

interface Archive {
  readonly stat: PathStat;
  readonly chunks: ReadonlyArray<Uint8Array>;
}

/** What a scripted `exec` prints, then its exit code; `null` runs until something ends it. */
export interface FakeExec {
  readonly output: ReadonlyArray<OutputChunk>;
  readonly exitCode: number | null;
  /** Ends, with exit code 137, every started exec in the container whose env holds this entry. */
  readonly kills?: string;
  /** Has no process, so no killer finds it, until this many inspects have seen it starting. */
  readonly startsAfterInspects?: number;
  /** Reports `running: false` while it has no process, as Docker does before a start begins. */
  readonly startsIdle?: boolean;
  /** How long each inspect of it takes. */
  readonly inspectTakes?: Duration.Input;
}

interface Shape {
  readonly created: Effect.Effect<ReadonlyArray<Created>>;
  readonly limitsOf: (id: ContainerId) => Effect.Effect<Policy.Limits>;
  readonly calls: Effect.Effect<ReadonlyArray<string>>;
  readonly disconnect: Effect.Effect<void>;
  readonly reconnect: Effect.Effect<void>;
  readonly setRootless: (rootless: boolean) => Effect.Effect<void>;
  readonly setSecurityOptions: (options: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly setCgroupDriver: (driver: "cgroupfs" | "systemd") => Effect.Effect<void>;
  readonly setCapacity: (capacity: {
    readonly ncpu: number;
    readonly memTotalBytes: number;
  }) => Effect.Effect<void>;
  readonly addImage: (ref: string, image?: Partial<ImageInspect>) => Effect.Effect<void>;
  /** Declares `VOLUME` paths on an image already added, found by ref, ID or digest. */
  readonly declareVolumes: (ref: string, volumes: ReadonlyArray<string>) => Effect.Effect<void>;
  /**
   * Makes every repository under `prefix` private: resolving or pulling there is refused (HTTP 401)
   * unless the call carries `username`'s credentials.
   */
  readonly requireAuth: (prefix: string, username: string) => Effect.Effect<void>;
  /**
   * Every resolve and pull so far, with the username it carried and the `X-Registry-Auth` header
   * the live engine would send for it (`null` when anonymous).
   */
  readonly registryAuths: Effect.Effect<
    ReadonlyArray<{
      readonly operation: string;
      readonly ref: string;
      readonly username: string | null;
      readonly header: string | null;
    }>
  >;
  /** Moves the registry's `ref` to a new image, leaving what the engine holds; answers its digest. */
  readonly publish: (ref: string, image?: Partial<ImageInspect>) => Effect.Effect<string>;
  /** Publishes `ref` anew right after the registry next answers for it, as a push racing a lookup. */
  readonly publishAfterNextResolve: (ref: string) => Effect.Effect<void>;
  /** Marks `ref` absent until pulled (as `image` says), causing `createContainer` to fail with `EngineNotFound`. */
  readonly missingImage: (ref: string, image?: Partial<ImageInspect>) => Effect.Effect<void>;
  readonly setImageSize: (ref: string, bytes: number) => Effect.Effect<void>;
  /** Fails the next `times` calls to `operation` before acting (`"offline"` -> `EngineOffline`, `"server"` -> HTTP 500, `"registry-timeout"` -> a registry that stayed silent). */
  readonly failNext: (
    operation: string,
    times?: number,
    as?: "offline" | "server" | "registry-timeout",
  ) => Effect.Effect<void>;
  /** Holds the next call to `operation` once it reaches the engine, until `release` completes. */
  readonly pauseNext: (operation: string) => Effect.Effect<{
    readonly reached: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  }>;
  /** Creates the container on the next `times` calls, then fails with `EngineOffline` to simulate a lost response. */
  readonly loseCreateAnswers: (times?: number) => Effect.Effect<void>;
  readonly setArchive: (image: string, path: string, archive: Archive) => Effect.Effect<void>;
  readonly holds: (image: string, path: string) => Effect.Effect<boolean>;
  readonly setImageFile: (image: string, path: string, text: string) => Effect.Effect<void>;
  readonly imageFile: (image: string, path: string) => Effect.Effect<Option.Option<string>>;
  readonly setStats: (id: ContainerId, stats: ContainerStats) => Effect.Effect<void>;
  readonly appendLogs: (id: ContainerId, chunks: ReadonlyArray<OutputChunk>) => Effect.Effect<void>;
  readonly writeOutput: (id: ContainerId, chunk: OutputChunk) => Effect.Effect<void>;
  readonly stdinOf: (id: ContainerId) => Effect.Effect<ReadonlyArray<Uint8Array>>;
  /** Decides what each later `exec` prints and how it ends; by default nothing, exit code 0. */
  readonly scriptExec: (script: (spec: ExecSpec) => FakeExec) => Effect.Effect<void>;
  readonly execs: Effect.Effect<
    ReadonlyArray<{ readonly id: ContainerId; readonly spec: ExecSpec; readonly state: ExecState }>
  >;
  readonly detachNetwork: (id: ContainerId, network: string) => Effect.Effect<void>;
  /** Makes `id` ignore SIGTERM so `stopContainer` waits out its timeout before sending SIGKILL. */
  readonly ignoreStopSignal: (id: ContainerId) => Effect.Effect<void>;
  /** Waits until `id`, made to ignore SIGTERM, is sent one by `killContainer`. */
  readonly signalled: (id: ContainerId) => Effect.Effect<void>;
  /** `docker restart` by hand: a stop as `stopContainer` makes it, a start, then `restart`. */
  readonly restart: (id: ContainerId) => Effect.Effect<void>;
  /** Reports `id` as Docker's `restarting`, as a restart policy leaves it between runs, until unset. */
  readonly setRestarting: (id: ContainerId, restarting: boolean) => Effect.Effect<void>;
  /** Sets what the container's `HEALTHCHECK` reports, saying so as Docker does (`health_status: …`). */
  readonly setHealth: (id: ContainerId, status: string | null) => Effect.Effect<void>;
  readonly exit: (
    id: ContainerId,
    outcome: { readonly exitCode: number; readonly oomKilled?: boolean },
  ) => Effect.Effect<void>;
  /** Ends `id` without emitting an engine event. */
  readonly exitUnseen: (id: ContainerId) => Effect.Effect<void>;
  /** Replaces `id` with a new container ID (simulating VM snapshot restore) without emitting events. */
  readonly recreate: (id: ContainerId) => Effect.Effect<ContainerId>;
  /** Plants an unowned container mounting `mounts` (default image `"foreign"`). */
  readonly plantForeignContainer: (
    name: string,
    labels: Labels,
    options?: { readonly image?: string; readonly mounts?: ReadonlyArray<Mount> },
  ) => Effect.Effect<ContainerId>;
  readonly plantForeignNetwork: (name: string, labels: Labels) => Effect.Effect<NetworkId>;
  /** Lists `container` among `network`'s, as `docker network connect` would. */
  readonly connectNetwork: (network: NetworkId, container: ContainerId) => Effect.Effect<void>;
  readonly plantForeignVolume: (name: string, labels: Labels) => Effect.Effect<void>;
  readonly emit: (event: Omit<EngineEvent, "timeNano">) => Effect.Effect<void>;
  /** Waits until at least `count` event streams have subscribed. */
  readonly eventsOpened: (count: number) => Effect.Effect<void>;
  /** Simulates a daemon restart (live-restore off): stops running containers (exit 143), runs `during` without emitting events, closes active event streams, and clears the `since` ring. */
  readonly restartDaemon: (during?: Effect.Effect<void>) => Effect.Effect<void>;
}

export class FakeEngineControl extends Context.Service<FakeEngineControl, Shape>()(
  "alloco/engine/FakeEngineControl",
) {}

export interface FakeEngineOptions {
  readonly installation?: string;
}

const hexId = (prefix: string, n: number) => `${prefix}${Str.padStart(63, "0")(n.toString(16))}`;

const DAEMON_RESTARTED: EngineEvent = {
  type: "daemon",
  action: "restart",
  id: "",
  attributes: {},
  timeNano: 0n,
};

/** Docker's events name a signal by its number, however the kill request spelled it. */
const SIGNAL_NUMBERS: Readonly<Record<string, string>> = {
  HUP: "1",
  INT: "2",
  QUIT: "3",
  KILL: "9",
  USR1: "10",
  USR2: "12",
  TERM: "15",
};
const signalNumber = (signal: string) =>
  SIGNAL_NUMBERS[Str.toUpperCase(signal).replace(/^SIG/u, "")] ?? signal;

const STOP_EXIT_CODE = 143;
const KILL_EXIT_CODE = 137;
const DOCKER_STOP_TIMEOUT_SECONDS = 10;

const emptyStats: ContainerStats = {
  networks: { rxBytes: 0, txBytes: 0 },
  cpuUsageNanos: 0,
  memoryBytes: 0,
  pids: 0,
};

const TAR_BLOCK = 512;

const decodeManifest = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        Config: Schema.String,
        RepoTags: Schema.Array(Schema.String).pipe(Schema.NullOr, Schema.optionalKey),
      }),
    ),
  ),
);

const loadedImage = (bytes: Uint8Array) => {
  const decoder = new TextDecoder();
  const field = (start: number, length: number) =>
    decoder
      .decode(bytes.subarray(start, start + length))
      .split("\u0000")[0]
      ?.trim() ?? "";
  let offset = 0;
  while (offset + TAR_BLOCK <= bytes.length) {
    const name = field(offset, 100);
    if (name === "") return undefined;
    const size = Number.parseInt(field(offset + 124, 12), 8);
    const start = offset + TAR_BLOCK;
    if (name === "manifest.json") {
      const decoded = decodeManifest(decoder.decode(bytes.subarray(start, start + size)));
      const entry = Result.isSuccess(decoded) ? decoded.success[0] : undefined;
      if (entry === undefined) return undefined;
      return { id: `sha256:${entry.Config.split("/").pop() ?? ""}`, tags: entry.RepoTags ?? [] };
    }
    offset = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  return undefined;
};

const isUp = (status: Status) => status === "running" || status === "paused";

const isLogged = (container: FakeContainer) => container.resolved.output === "logged";

const stateOf = (container: FakeContainer): ContainerInspect["state"] => ({
  status: container.restarting ? "restarting" : container.status,
  running: container.restarting || isUp(container.status),
  paused: container.status === "paused",
  oomKilled: container.oomKilled,
  exitCode: container.exitCode,
  startedAt: container.startedAt,
  finishedAt: container.finishedAt,
  pid: isUp(container.status) ? 4242 : 0,
  health: container.health,
});

const networksOf = (container: FakeContainer): ContainerInspect["networks"] => {
  const network = container.resolved.network;
  return network.mode !== "bridge" || container.detachedFrom.has(network.network)
    ? {}
    : {
        [network.network]: {
          ipv4Address: network.ipv4Address ?? "",
          aliases: network.aliases ?? [],
        },
      };
};

const inspectOf = (container: FakeContainer): ContainerInspect => ({
  id: container.id,
  name: container.name,
  image: container.image,
  labels: container.labels,
  state: stateOf(container),
  mounts: Arr.map(container.resolved.mounts, (mount) => ({
    type: mount.kind,
    name: mount.kind === "volume" ? mount.source : null,
    source: mount.source,
    destination: mount.target,
    readOnly: mount.readOnly,
  })),
  networks: networksOf(container),
  // Docker's inspect shape: what it was created and last updated with.
  hostConfig: {
    memory: container.limits.memoryBytes,
    memorySwap: container.limits.memoryBytes + container.limits.swapBytes,
    cpuPeriod: container.limits.cpuPeriodMicros,
    cpuQuota: container.limits.cpuQuotaMicros,
    pidsLimit: container.limits.pids,
    restartPolicy: container.resolved.restart === "always" ? "always" : "no",
    tmpfs: Hardening.tmpfsBodyOf(container.resolved.tmpfs),
    shmSize: container.resolved.shmBytes,
  },
});

const make = Effect.fn("FakeEngine.make")(function* (options: FakeEngineOptions) {
  const installation = options.installation ?? "test";
  const owner: Labels = { [Label.installation]: installation };
  const containers = new Map<ContainerId, FakeContainer>();
  const networks = new Map<NetworkId, NetworkInspect>();
  const volumes = new Map<string, VolumeInspect>();
  const images = new Map<string, ImageInspect>();
  /** What the registry holds: each tag's digest, and what pulling `repository@digest` gives. */
  const published = new Map<string, string>();
  const publishAfterResolve = new Set<string>();
  const paused = new Map<
    string,
    { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
  >();
  const manifests = new Map<string, Partial<ImageInspect>>();
  const missingImages = new Map<string, Partial<ImageInspect>>();
  const imageSizes = new Map<string, number>();
  const privateRepositories = new Map<string, string>();
  const registryAuths: Array<{
    operation: string;
    ref: string;
    username: string | null;
    header: string | null;
  }> = [];
  const archives = new Map<string, Archive>();
  const imageFiles = new Map<string, string>();
  const created: Array<Created> = [];
  const calls: Array<string> = [];
  const execs: Array<{
    readonly id: ContainerId;
    readonly spec: ExecSpec;
    readonly env: ReadonlyArray<string>;
    state: ExecState;
  }> = [];
  let execScript: (spec: ExecSpec) => FakeExec = () => ({ output: [], exitCode: 0 });
  const counter = yield* Ref.make(0);
  const online = yield* Ref.make(true);
  const rootless = yield* Ref.make(false);
  const securityOptions = yield* Ref.make<ReadonlyArray<string>>([
    "name=apparmor",
    "name=seccomp,profile=builtin",
  ]);
  const cgroupDriver = yield* Ref.make<string>("cgroupfs");
  const capacity = yield* Ref.make({ ncpu: 8, memTotalBytes: 16 * 1024 ** 3 });
  const events = yield* PubSub.unbounded<EngineEvent>();
  const opened = yield* SubscriptionRef.make(0);
  let restarting = false;

  const nextId = Ref.updateAndGet(counter, (n) => n + 1);
  const lastTime = yield* Ref.make(0n);
  const nextTime = Effect.flatMap(Clock.currentTimeNanos, (at) =>
    Ref.updateAndGet(lastTime, (last) => (at > last ? at : last + 1n)),
  );
  const now = Effect.map(nextTime, (at) =>
    DateTime.formatIso(DateTime.makeUnsafe(Number(at / 1_000_000n))).replace(
      /\.\d{3}Z$/u,
      `.${String(at % 1_000_000_000n).padStart(9, "0")}Z`,
    ),
  );

  const daemonStartedAt = yield* Effect.flatMap(now, (at) => Ref.make(at));

  let recent: Array<EngineEvent> = [];
  const RECENT_KEPT = 256;

  const publish = (event: Omit<EngineEvent, "timeNano">) =>
    Effect.flatMap(nextTime, (timeNano) => {
      if (restarting) return Effect.void;
      const stamped = { ...event, timeNano };
      recent = [...recent.slice(-(RECENT_KEPT - 1)), stamped];
      return PubSub.publish(events, stamped);
    });

  const failing = new Map<string, Array<"offline" | "server" | "registry-timeout">>();
  let lostCreates = 0;

  const reach = (operation: string) =>
    Effect.flatMap(
      TxScope.assertOutsideWriteTx(`Engine.${operation}`).pipe(
        Effect.andThen(Effect.sync(() => calls.push(operation))),
        Effect.andThen(
          Effect.suspend(() => {
            const pause = paused.get(operation);
            if (pause === undefined) return Effect.void;
            paused.delete(operation);
            return Deferred.succeed(pause.reached, undefined).pipe(
              Effect.andThen(Deferred.await(pause.release)),
            );
          }),
        ),
      ),
      () =>
        Effect.flatMap(Ref.get(online), (up): Effect.Effect<void, EngineOffline | EngineError> => {
          if (!up) return Effect.fail(EngineOffline.make({ operation, cause: "disconnected" }));
          const due = failing.get(operation)?.shift();
          if (due === "server") {
            return Effect.fail(EngineError.make({ operation, detail: "HTTP 500" }));
          }
          if (due === "registry-timeout") {
            return Effect.fail(registryTimeout(operation, "2 minutes"));
          }
          return due === undefined
            ? Effect.void
            : Effect.fail(EngineOffline.make({ operation, cause: "disconnected" }));
        }),
    );

  const info: EngineShape["info"] = Effect.gen(function* () {
    yield* reach("info");
    const hostCapacity = yield* Ref.get(capacity);
    return {
      serverVersion: "29.10.0",
      apiVersion: "1.52",
      rootless: yield* Ref.get(rootless),
      cgroupDriver: yield* Ref.get(cgroupDriver),
      cgroupVersion: "2",
      securityOptions: yield* Ref.get(securityOptions),
      loggingDriver: "json-file",
      ncpu: hostCapacity.ncpu,
      memTotalBytes: hostCapacity.memTotalBytes,
      daemonStartedAt: yield* Ref.get(daemonStartedAt),
    } satisfies EngineInfo;
  });

  const gate = Effect.fn("FakeEngine.gate")(function* (operation: string) {
    yield* reach(operation);
    if (yield* Ref.get(rootless)) {
      return yield* RootlessEngine.make({ serverVersion: "29.10.0" });
    }
    const options = yield* Ref.get(securityOptions);
    return { installation, lsm: Policy.lsmOf(options) };
  });

  const notFound = (operation: string, kind: EngineNotFound["kind"], id: string) =>
    EngineNotFound.make({ operation, kind, id });

  const owned = Effect.fnUntraced(function* (operation: string, id: ContainerId) {
    yield* gate(operation);
    const container = containers.get(id);
    if (container === undefined || !isOwned("container", installation, container.labels)) {
      return yield* notFound(operation, "container", id);
    }
    return container;
  });

  const containerEvent = (container: FakeContainer, action: string, extra: Labels = {}) =>
    publish({
      type: "container",
      action,
      id: container.id,
      attributes: { ...container.labels, name: container.name, image: container.image, ...extra },
    });

  const endRun = Effect.fnUntraced(function* (
    container: FakeContainer,
    exitCode: number,
    oomKilled: boolean,
  ) {
    container.status = "exited";
    container.exitCode = exitCode;
    container.oomKilled = oomKilled;
    container.finishedAt = yield* now;
    if (oomKilled) yield* containerEvent(container, "oom");
    yield* containerEvent(container, "die", { exitCode: String(exitCode) });
    yield* Deferred.succeed(container.exited, exitCode);
    yield* Queue.end(container.output);
    for (const follower of container.followers) yield* Queue.end(follower);
    container.followers.clear();
    container.output = yield* Queue.unbounded<OutputChunk, Cause.Done>();
  });

  const stoppedGoingDown = Effect.fnUntraced(function* (container: FakeContainer) {
    yield* containerEvent(container, "kill", { signal: "15" });
    if (container.status === "paused") {
      container.status = "running";
      yield* containerEvent(container, "unpause");
    }
    yield* endRun(container, STOP_EXIT_CODE, false);
    yield* containerEvent(container, "stop");
  });

  const newContainer = Effect.fn("FakeEngine.newContainer")(function* (
    prefix: string,
    name: string,
    labels: Labels,
    resolved: Policy.Resolved,
  ) {
    const n = yield* nextId;
    const container: FakeContainer = {
      id: ContainerId.make(hexId(prefix, n)),
      name,
      image: resolved.image,
      labels,
      resolved,
      status: "created",
      exitCode: 0,
      oomKilled: false,
      startedAt: null,
      finishedAt: null,
      limits: resolved.limits,
      exited: yield* Deferred.make<number>(),
      stdin: [],
      output: yield* Queue.unbounded<OutputChunk, Cause.Done>(),
      attaches: 0,
      logs: [],
      followers: new Set(),
      stats: emptyStats,
      detachedFrom: new Set(),
      ignoresStop: false,
      signalled: yield* Deferred.make<void>(),
      health: null,
      restarting: false,
    };
    return container;
  });

  const createMissingVolumes = (resolved: Policy.Resolved) => {
    for (const mount of resolved.mounts) {
      if (mount.kind !== "volume" || volumes.has(mount.source)) continue;
      volumes.set(mount.source, {
        name: mount.source,
        labels: {},
        mountpoint: `/var/lib/docker/volumes/${mount.source}/_data`,
        options: {},
      });
    }
  };

  const insert = Effect.fnUntraced(function* (name: string, resolved: Policy.Resolved) {
    if (Arr.some(Array.from(containers.values()), (container) => container.name === name)) {
      return yield* EngineConflict.make({
        operation: "create container",
        detail: `Conflict. The container name "/${name}" is already in use`,
      });
    }
    if (lookupImage(resolved.image) === undefined) {
      return yield* notFound("create container", "image", resolved.image);
    }
    const container = yield* newContainer("c", name, resolved.labels, resolved);
    const id = container.id;
    createMissingVolumes(resolved);
    containers.set(id, container);
    created.push({ id, name, resolved });
    yield* containerEvent(container, "create");
    return id;
  });

  const requireState = (
    operation: string,
    container: FakeContainer,
    states: ReadonlyArray<Status>,
  ) =>
    states.includes(container.status)
      ? Effect.void
      : Effect.fail(
          EngineConflict.make({
            operation,
            detail: `container ${container.id} is ${container.status}`,
          }),
        );

  const ownedNetwork = Effect.fnUntraced(function* (operation: string, id: NetworkId) {
    yield* gate(operation);
    const network = networks.get(id);
    if (network === undefined || !isOwned("network", installation, network.labels)) {
      return yield* notFound(operation, "network", id);
    }
    return network;
  });

  const ownedVolume = Effect.fnUntraced(function* (operation: string, name: string) {
    yield* gate(operation);
    const volume = volumes.get(name);
    if (volume === undefined || !isOwned("volume", installation, volume.labels)) {
      return yield* notFound(operation, "volume", name);
    }
    return volume;
  });

  const matching = <A extends { readonly labels: Labels }>(
    resource: ResourceType,
    found: Iterable<A>,
    labels: Labels | undefined,
  ) =>
    Arr.filter(
      Array.from(found),
      (item) =>
        isOwned(resource, installation, item.labels) &&
        carries(item.labels, { ...labels, ...owner }),
    );

  const lookupImage = (ref: string) =>
    images.get(ref) ??
    Array.from(images.values()).find(
      (found) => found.id === ref || found.repoDigests.includes(ref),
    );

  const publishAs = (ref: string, partial: Partial<ImageInspect>) => {
    const digest = `sha256:${hexId("f", manifests.size + 1)}`;
    published.set(ref, digest);
    manifests.set(`${repositoryOf(ref)}@${digest}`, partial);
    return digest;
  };

  /** Records the call's credentials, refusing it when its repository is private to someone else. */
  const signIn = (operation: string, ref: string, auth: RegistryAuth | undefined) =>
    Effect.suspend(() => {
      const username = auth?.username ?? null;
      const header = auth === undefined ? null : registryAuthHeader(auth);
      registryAuths.push({ operation, ref, username, header });
      const owner = Array.from(privateRepositories).find(([prefix]) => ref.startsWith(prefix));
      return owner === undefined || owner[1] === username
        ? Effect.void
        : Effect.fail(EngineError.make({ operation, detail: "unauthorized", status: 401 }));
    });

  /**
   * A tag never published resolves to what the engine already holds under it; a digest resolves to
   * itself while the registry or the engine knows it.
   */
  const resolved = (ref: string) => {
    const at = ref.indexOf("@");
    if (at !== -1) {
      const known = manifests.has(ref) || missingImages.has(ref) || lookupImage(ref) !== undefined;
      return known ? ref.slice(at + 1) : undefined;
    }
    const known = published.get(ref);
    if (known !== undefined) return known;
    const prefix = `${repositoryOf(ref)}@`;
    const held = images.get(ref)?.repoDigests.find((digest) => digest.startsWith(prefix));
    if (held !== undefined) return held.slice(prefix.length);
    const missing = missingImages.get(ref);
    return missing === undefined ? undefined : publishAs(ref, missing);
  };

  const pulledImage = (ref: string): ImageInspect => {
    const partial = missingImages.get(ref) ?? manifests.get(ref);
    missingImages.delete(ref);
    const pulled: ImageInspect = {
      id: `sha256:${hexId("", images.size + 1)}`,
      repoDigests: [ref],
      volumes: [],
      user: "",
      entrypoint: [],
      cmd: [],
      ...partial,
    };
    images.set(ref, pulled);
    return pulled;
  };

  const image = Effect.fnUntraced(function* (operation: string, ref: string) {
    yield* gate(operation);
    const found = lookupImage(ref);
    return found === undefined ? yield* notFound(operation, "image", ref) : found;
  });

  const engine: EngineShape = {
    installation,
    ping: reach("ping"),
    info,
    events: Effect.fn("FakeEngine.events")(function* (filters) {
      yield* gate("events");
      const subscription = yield* PubSub.subscribe(events);
      yield* SubscriptionRef.update(opened, (n) => n + 1);
      const since = filters?.since;
      const replayed = since === undefined ? [] : recent.filter((event) => event.timeNano >= since);
      const last = replayed.at(-1)?.timeNano ?? -1n;
      const live = Stream.fromSubscription(subscription).pipe(
        Stream.takeWhile((event) => event !== DAEMON_RESTARTED),
        Stream.filter((event) => event.timeNano > last),
      );
      return Stream.concat(Stream.fromIterable(replayed), live).pipe(
        Stream.filter(
          (event) =>
            (filters?.type === undefined ||
              Arr.some(filters.type, (type) => type === event.type)) &&
            (filters?.event === undefined || filters.event.includes(event.action)) &&
            isOwnedEvent(installation, event) &&
            carries(event.attributes, { ...filters?.labels, ...owner }),
        ),
      );
    }),

    createNetwork: Effect.fn("FakeEngine.createNetwork")(function* (spec) {
      yield* gate("create network");
      if (Arr.some(Array.from(networks.values()), (network) => network.name === spec.name)) {
        return yield* EngineConflict.make({
          operation: "create network",
          detail: `network with name ${spec.name} already exists`,
        });
      }
      const n = yield* nextId;
      const id = NetworkId.make(hexId("n", n));
      networks.set(id, {
        id,
        name: spec.name,
        labels: { ...spec.labels, ...owner, [Label.kind]: spec.kind },
        subnets: [
          ...(spec.subnet === undefined ? [] : [spec.subnet]),
          ...(spec.ipv6 === undefined ? [] : [spec.ipv6.subnet]),
        ],
        ipv6: spec.ipv6 !== undefined,
        containers: [],
      });
      return id;
    }),
    inspectNetwork: (id) => ownedNetwork("inspect network", id),
    listNetworks: (labels) =>
      Effect.map(gate("list networks"), () => matching("network", networks.values(), labels)),
    removeNetwork: (id) =>
      Effect.map(ownedNetwork("remove network", id), () => {
        networks.delete(id);
      }),

    createVolume: Effect.fn("FakeEngine.createVolume")(function* (spec) {
      yield* gate("create volume");
      const labels = { ...spec.labels, ...owner, [Label.kind]: spec.kind };
      const existing = volumes.get(spec.name);
      if (existing !== undefined) {
        const ours = carries(existing.labels, labels);
        if (ours && [undefined, existing.options["device"]].includes(spec.device)) return existing;
        return yield* EngineConflict.make({
          operation: "create volume",
          detail: `volume ${spec.name} exists ${ours ? "over another directory" : "without alloco's labels"}`,
        });
      }
      const volume: VolumeInspect = {
        name: spec.name,
        labels,
        mountpoint: spec.device ?? `/var/lib/docker/volumes/${spec.name}/_data`,
        options: spec.device === undefined ? {} : { type: "none", o: "bind", device: spec.device },
      };
      volumes.set(spec.name, volume);
      return volume;
    }),
    inspectVolume: (name) => ownedVolume("inspect volume", name),
    listVolumes: (labels) =>
      Effect.map(gate("list volumes"), () => matching("volume", volumes.values(), labels)),
    removeVolume: Effect.fn("FakeEngine.removeVolume")(function* (name) {
      yield* ownedVolume("remove volume", name);
      const user = Arr.findFirst(Array.from(containers.values()), (container) =>
        Arr.some(
          container.resolved.mounts,
          (mount) => mount.kind === "volume" && mount.source === name,
        ),
      );
      if (user._tag === "Some") {
        return yield* EngineConflict.make({
          operation: "remove volume",
          detail: `volume is in use - [${user.value.id}]`,
        });
      }
      volumes.delete(name);
    }),

    resolveImage: Effect.fn("FakeEngine.resolveImage")(function* (ref, auth) {
      yield* gate("resolve image");
      yield* signIn("resolve image", ref, auth);
      const digest = resolved(ref);
      if (digest === undefined) return yield* notFound("resolve image", "image", ref);
      if (publishAfterResolve.delete(ref)) publishAs(ref, {});
      return digest;
    }),
    pullImage: (ref, auth) =>
      Effect.suspend(() =>
        missingImages.has(ref) || (manifests.has(ref) && lookupImage(ref) === undefined)
          ? gate("pull image").pipe(
              Effect.andThen(signIn("pull image", ref, auth)),
              Effect.andThen(Effect.sync(() => pulledImage(ref))),
            )
          : image("pull image", ref),
      ),
    inspectImage: (ref) => image("inspect image", ref),
    loadImage: Effect.fn("FakeEngine.loadImage")(function* (tar) {
      yield* gate("load image");
      const parts = yield* Stream.runCollect(tar);
      const loaded = loadedImage(Bytes.concat(parts));
      if (loaded === undefined) {
        return yield* EngineError.make({ operation: "load image", detail: "no manifest.json" });
      }
      for (const tag of loaded.tags) {
        images.set(tag, {
          id: loaded.id,
          repoDigests: [],
          volumes: [],
          user: "",
          entrypoint: [],
          cmd: [],
        });
      }
    }),
    listImageTags: (repository) =>
      Effect.andThen(
        reach("list images"),
        Effect.sync(() =>
          Array.from(images.keys()).filter((tag) => tag.startsWith(`${repository}:`)),
        ),
      ),
    listImages: Effect.andThen(
      reach("list images"),
      Effect.sync(() => {
        const byId = new Map<string, { tags: Array<string>; image: ImageInspect }>();
        for (const [tag, each] of images) {
          const entry = byId.get(each.id) ?? { tags: [], image: each };
          entry.tags.push(tag);
          byId.set(each.id, entry);
        }
        return Array.from(byId.values(), ({ tags, image: each }) => ({
          id: each.id,
          repoTags: Arr.filter(tags, (tag) => !tag.startsWith("sha256:")),
          repoDigests: each.repoDigests,
          sizeBytes: imageSizes.get(each.id) ?? 0,
        }));
      }),
    ),
    removeImage: Effect.fn("FakeEngine.removeImage")(function* (ref) {
      const found = yield* image("remove image", ref);
      const names = Array.from(images).filter(([, each]) => each.id === found.id);
      if (images.has(ref) && names.length > 1) {
        images.delete(ref);
        return;
      }
      if (!images.has(ref) && names.length > 1) {
        return yield* EngineConflict.make({
          operation: "remove image",
          detail: `image ${found.id} is referenced in multiple repositories`,
        });
      }
      const user = Array.from(containers.values()).find(
        (container) => lookupImage(container.image)?.id === found.id,
      );
      if (user !== undefined) {
        return yield* EngineConflict.make({
          operation: "remove image",
          detail: `image is being used by container ${user.id}`,
        });
      }
      for (const [tag] of names) images.delete(tag);
    }),

    createContainer: Effect.fn("FakeEngine.createContainer")(function* (spec) {
      const context = yield* gate("create container");
      const refused = Hardening.createRefusal(spec);
      if (refused !== undefined) {
        return yield* EngineBadRequest.make({ operation: "create container", detail: refused });
      }
      if (missingImages.has(spec.image))
        return yield* notFound("create container", "image", spec.image);
      const uncovered = Hardening.uncoveredVolumes(spec, images.get(spec.image)?.volumes ?? []);
      if (uncovered.length > 0) {
        return yield* EngineBadRequest.make({
          operation: "create container",
          detail: Hardening.uncoveredVolumesDetail(spec.image, uncovered),
        });
      }
      const id = yield* insert(spec.name, Policy.resolve(spec, context));
      if (lostCreates > 0) {
        lostCreates -= 1;
        return yield* EngineOffline.make({ operation: "create container", cause: "answer lost" });
      }
      return id;
    }),
    inspectContainer: (id) => Effect.map(owned("inspect container", id), inspectOf),
    listContainers: (labels) =>
      Effect.map(gate("list containers"), () =>
        Arr.map(matching("container", containers.values(), labels), (container) => ({
          id: container.id,
          name: container.name,
          image: container.image,
          state: container.restarting ? "restarting" : container.status,
          labels: container.labels,
        })),
      ),
    listLiveMounters: Effect.map(gate("list live mounters"), () =>
      Arr.filterMap(Array.from(containers.values()), (container) =>
        isUp(container.status)
          ? Result.succeed({
              id: container.id,
              name: container.name,
              state: container.status === "paused" ? ("paused" as const) : ("running" as const),
              labels: container.labels,
              mounts: Arr.map(container.resolved.mounts, (mount) => ({
                type: mount.kind,
                name: mount.kind === "volume" ? mount.source : null,
                source: mount.source,
                readOnly: mount.readOnly,
              })),
            })
          : Result.failVoid,
      ),
    ),
    startContainer: Effect.fn("FakeEngine.startContainer")(function* (id) {
      const container = yield* owned("start container", id);
      if (container.status === "running") return;
      yield* requireState("start container", container, ["created", "exited"]);
      container.status = "running";
      container.exitCode = 0;
      container.oomKilled = false;
      container.startedAt = yield* now;
      container.exited = yield* Deferred.make<number>();
      // A new run's `HEALTHCHECK` starts over.
      if (container.health !== null) container.health = "starting";
      yield* containerEvent(container, "start");
    }),
    stopContainer: Effect.fn("FakeEngine.stopContainer")(function* (id, stop) {
      const container = yield* owned("stop container", id);
      if (container.status === "exited" || container.status === "created") return;
      yield* containerEvent(container, "kill", { signal: "15" });
      // The SIGTERM waits in the frozen cgroup: Docker thaws it to deliver it.
      if (container.status === "paused") {
        container.status = "running";
        yield* containerEvent(container, "unpause");
      }
      if (container.ignoresStop) {
        const timeout = stop?.timeoutSeconds ?? DOCKER_STOP_TIMEOUT_SECONDS;
        const exited = yield* Deferred.await(container.exited).pipe(
          Effect.timeoutOption(Duration.seconds(Math.max(timeout, 0))),
        );
        if (Option.isNone(exited)) {
          yield* containerEvent(container, "kill", { signal: "9" });
          yield* endRun(container, KILL_EXIT_CODE, false);
        }
      } else {
        yield* endRun(container, STOP_EXIT_CODE, false);
      }
      yield* containerEvent(container, "stop");
    }),
    killContainer: Effect.fn("FakeEngine.killContainer")(function* (id, signal = "SIGKILL") {
      const container = yield* owned("kill container", id);
      yield* requireState("kill container", container, ["running", "paused"]);
      yield* containerEvent(container, "kill", { signal: signalNumber(signal) });
      if (container.ignoresStop && signal !== "SIGKILL") {
        yield* Deferred.succeed(container.signalled, undefined);
        return;
      }
      yield* endRun(container, KILL_EXIT_CODE, false);
    }),
    pauseContainer: Effect.fn("FakeEngine.pauseContainer")(function* (id) {
      const container = yield* owned("pause container", id);
      yield* requireState("pause container", container, ["running"]);
      container.status = "paused";
      yield* containerEvent(container, "pause");
    }),
    unpauseContainer: Effect.fn("FakeEngine.unpauseContainer")(function* (id) {
      const container = yield* owned("unpause container", id);
      // Not a 409: moby answers this one with a plain 500 (`daemon/unpause.go`).
      if (container.status !== "paused") {
        return yield* EngineError.make({
          operation: "unpause container",
          status: 500,
          detail: `Container ${id} is not paused`,
        });
      }
      container.status = "running";
      yield* containerEvent(container, "unpause");
    }),
    removeContainer: Effect.fn("FakeEngine.removeContainer")(function* (id, remove) {
      const container = yield* owned("remove container", id);
      if (remove?.force !== true) {
        yield* requireState("remove container", container, ["created", "exited"]);
      } else if (container.status === "running" || container.status === "paused") {
        yield* endRun(container, KILL_EXIT_CODE, false);
      }
      containers.delete(id);
      yield* containerEvent(container, "destroy");
    }),
    updateContainer: (id, resources) =>
      Effect.map(owned("update container", id), (container) => {
        container.limits = Policy.limitsOf(resources);
      }),
    waitContainer: Effect.fn("FakeEngine.waitContainer")(function* (id) {
      const container = yield* owned("wait container", id);
      if (container.status === "exited" || container.status === "created") {
        return { exitCode: container.exitCode };
      }
      return { exitCode: yield* Deferred.await(container.exited) };
    }),
    stats: (id) => Effect.map(owned("stats", id), (container) => container.stats),
    logs: (id, logOptions) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const container = yield* owned("logs", id);
          if (!isLogged(container)) {
            return yield* EngineError.make({
              operation: "logs",
              detail: "configured logging driver does not support reading",
            });
          }
          if (logOptions?.follow !== true || !isUp(container.status)) {
            return Stream.fromIterable([...container.logs]);
          }
          const follower = yield* Queue.unbounded<OutputChunk, Cause.Done>();
          container.followers.add(follower);
          return Stream.concat(
            Stream.fromIterable([...container.logs]),
            Stream.fromQueue(follower),
          ).pipe(
            Stream.ensuring(
              Effect.sync(() => {
                container.followers.delete(follower);
              }),
            ),
          );
        }),
      ),
    attach: Effect.fn("FakeEngine.attach")(function* (id) {
      const container = yield* owned("attach", id);
      const run = yield* Effect.acquireRelease(
        Effect.sync(() => {
          container.attaches += 1;
          return container.output;
        }),
        () =>
          Effect.sync(() => {
            container.attaches -= 1;
          }),
      );
      return {
        output: Stream.fromQueue(run),
        write: TxScope.fenced("Engine.attach.write", (bytes: Uint8Array) =>
          Effect.flatMap(Ref.get(online), (up) =>
            up
              ? Effect.sync(() => {
                  container.stdin.push(bytes);
                })
              : Effect.fail(EngineOffline.make({ operation: "attach", cause: "disconnected" })),
          ),
        ),
      };
    }),
    exec: Effect.fn("FakeEngine.exec")(function* (id, spec) {
      const container = yield* owned("exec", id);
      if (container.status !== "running") {
        return yield* EngineConflict.make({
          operation: "exec",
          detail: `container ${id} is not running`,
        });
      }
      const run = execScript(spec);
      const { kills } = run;
      if (kills !== undefined) {
        for (const other of execs) {
          if (other.id === id && other.state.pid !== null && other.env.includes(kills)) {
            other.state = { running: false, pid: other.state.pid, exitCode: 137 };
          }
        }
      }
      const pid = execs.length + 1;
      const began: ExecState = { running: run.exitCode === null, pid, exitCode: run.exitCode };
      let starting = run.startsAfterInspects ?? 0;
      const live = {
        id,
        spec,
        env: spec.env ?? [],
        state:
          starting > 0 ? { running: run.startsIdle !== true, pid: null, exitCode: null } : began,
      };
      execs.push(live);
      const printed = Stream.fromIterable(run.output);
      const look = Effect.sync(() => {
        if (starting > 0) {
          starting -= 1;
          if (starting === 0) live.state = began;
        }
        return live.state;
      });
      return {
        output: run.exitCode === null ? Stream.concat(printed, Stream.never) : printed,
        inspect:
          run.inspectTakes === undefined
            ? look
            : Effect.andThen(Effect.sleep(run.inspectTakes), look),
      };
    }),
    readArchive: Effect.fn("FakeEngine.readArchive")(function* (id, path) {
      const container = yield* owned("read archive", id);
      const archive = archives.get(`${container.image}\u0000${path}`);
      if (archive === undefined) {
        return yield* notFound("read archive", "path", path);
      }
      return { stat: archive.stat, tar: Stream.fromIterable(archive.chunks) };
    }),
  };

  const existing = (id: ContainerId) =>
    Effect.suspend(() => {
      const container = containers.get(id);
      return container === undefined
        ? Effect.die(EngineError.make({ operation: "fake", detail: `no container ${id}` }))
        : Effect.succeed(container);
    });

  const control: Shape = {
    created: Effect.sync(() => [...created]),
    limitsOf: (id) => Effect.map(existing(id), (container) => container.limits),
    calls: Effect.sync(() => [...calls]),
    disconnect: Ref.set(online, false),
    reconnect: Ref.set(online, true),
    setRootless: (value) => Ref.set(rootless, value),
    setSecurityOptions: (value) => Ref.set(securityOptions, value),
    setCgroupDriver: (driver) => Ref.set(cgroupDriver, driver),
    setCapacity: (next) => Ref.set(capacity, next),
    failNext: (operation, times = 1, as = "offline") =>
      Effect.sync(() => {
        failing.set(operation, [
          ...(failing.get(operation) ?? []),
          ...Arr.replicate(as, Math.max(times, 0)),
        ]);
      }),
    loseCreateAnswers: (times = 1) =>
      Effect.sync(() => {
        lostCreates += times;
      }),
    missingImage: (ref, image = {}) =>
      Effect.sync(() => {
        missingImages.set(ref, image);
      }),
    addImage: (ref, partial) =>
      Effect.sync(() => {
        images.set(ref, {
          id: `sha256:${hexId("", images.size + 1)}`,
          repoDigests: [
            ref.includes("@") ? ref : `${repositoryOf(ref)}@sha256:${hexId("", images.size + 1)}`,
          ],
          volumes: [],
          user: "",
          entrypoint: [],
          cmd: [],
          ...partial,
        });
      }),
    publish: (ref, image = {}) => Effect.sync(() => publishAs(ref, image)),
    pauseNext: Effect.fn("FakeEngine.pauseNext")(function* (operation) {
      const pause = {
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      paused.set(operation, pause);
      return pause;
    }),
    publishAfterNextResolve: (ref) =>
      Effect.sync(() => {
        publishAfterResolve.add(ref);
      }),
    requireAuth: (prefix, username) =>
      Effect.sync(() => {
        privateRepositories.set(prefix, username);
      }),
    registryAuths: Effect.sync(() => [...registryAuths]),
    declareVolumes: (ref, volumes) =>
      Effect.sync(() => {
        const found = lookupImage(ref);
        for (const [key, image] of images) {
          if (image === found) images.set(key, { ...image, volumes });
        }
      }),
    setImageSize: (ref, bytes) =>
      Effect.sync(() => {
        imageSizes.set(lookupImage(ref)?.id ?? ref, bytes);
      }),
    holds: (imageRef, path) => Effect.sync(() => archives.has(`${imageRef}\u0000${path}`)),
    setImageFile: (imageRef, path, text) =>
      Effect.sync(() => {
        imageFiles.set(`${lookupImage(imageRef)?.id ?? imageRef}\u0000${path}`, text);
      }),
    imageFile: (imageRef, path) =>
      Effect.sync(() =>
        Option.fromNullishOr(
          imageFiles.get(`${lookupImage(imageRef)?.id ?? imageRef}\u0000${path}`),
        ),
      ),
    setArchive: (imageRef, path, archive) =>
      Effect.sync(() => {
        archives.set(`${imageRef}\u0000${path}`, archive);
      }),
    setStats: (id, stats) =>
      Effect.map(existing(id), (container) => {
        container.stats = stats;
      }),
    appendLogs: (id, chunks) =>
      Effect.map(existing(id), (container) => {
        container.logs.push(...chunks);
      }),
    writeOutput: (id, chunk) =>
      Effect.flatMap(existing(id), (container) => {
        if (isLogged(container)) {
          container.logs.push(chunk);
          for (const follower of container.followers) Queue.offerUnsafe(follower, chunk);
        }
        return container.attaches > 0 ? Queue.offer(container.output, chunk) : Effect.void;
      }),
    stdinOf: (id) => Effect.map(existing(id), (container) => [...container.stdin]),
    scriptExec: (script) =>
      Effect.sync(() => {
        execScript = script;
      }),
    execs: Effect.sync(() => Arr.map(execs, ({ id, spec, state }) => ({ id, spec, state }))),
    detachNetwork: (id, network) =>
      Effect.map(existing(id), (container) => {
        container.detachedFrom.add(network);
      }),
    exit: (id, outcome) =>
      Effect.flatMap(existing(id), (container) =>
        endRun(container, outcome.exitCode, outcome.oomKilled === true),
      ),
    restart: Effect.fn("FakeEngine.restart")(function* (id) {
      yield* engine.stopContainer(id).pipe(Effect.orDie);
      yield* engine.startContainer(id).pipe(Effect.orDie);
      const container = yield* existing(id);
      yield* containerEvent(container, "restart");
    }),
    signalled: (id) =>
      Effect.flatMap(existing(id), (container) => Deferred.await(container.signalled)),
    ignoreStopSignal: (id) =>
      Effect.map(existing(id), (container) => {
        container.ignoresStop = true;
      }),
    setRestarting: (id, restarting) =>
      Effect.map(existing(id), (container) => {
        container.restarting = restarting;
      }),
    setHealth: (id, status) =>
      Effect.flatMap(existing(id), (container) => {
        container.health = status;
        return status === null
          ? Effect.void
          : Effect.asVoid(containerEvent(container, `health_status: ${status}`));
      }),
    exitUnseen: (id) =>
      Effect.flatMap(existing(id), (container) =>
        Effect.suspend(() => {
          restarting = true;
          return endRun(container, 1, false);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              restarting = false;
            }),
          ),
        ),
      ),
    recreate: Effect.fn("FakeEngine.recreate")(function* (id) {
      const old = yield* existing(id);
      const container = yield* newContainer("c", old.name, old.labels, old.resolved);
      container.limits = old.limits;
      for (const network of old.detachedFrom) container.detachedFrom.add(network);
      if (isUp(old.status)) {
        container.status = "running";
        container.startedAt = yield* now;
      }
      containers.delete(id);
      containers.set(container.id, container);
      return container.id;
    }),
    plantForeignContainer: Effect.fn("FakeEngine.plantForeignContainer")(
      function* (name, labels, options) {
        const resolved = Policy.resolve(
          {
            name,
            kind: "helper",
            labels,
            image: options?.image ?? "foreign",
            user: { uid: Ownership.containerUid(0), gid: Ownership.containerGid(0) },
            resources: { cpuMillis: 100, memoryBytes: 64 * 1024 * 1024 },
            network: { mode: "none" },
            ...(options?.mounts === undefined ? {} : { mounts: options.mounts }),
          },
          { installation: "foreign", lsm: "none" },
        );
        createMissingVolumes(resolved);
        const container = yield* newContainer("f", name, labels, resolved);
        container.status = "running";
        containers.set(container.id, container);
        return container.id;
      },
    ),
    plantForeignNetwork: Effect.fn("FakeEngine.plantForeignNetwork")(function* (name, labels) {
      const n = yield* nextId;
      const id = NetworkId.make(hexId("fn", n));
      networks.set(id, { id, name, labels, subnets: [], ipv6: false, containers: [] });
      return id;
    }),
    connectNetwork: (network, container) =>
      Effect.sync(() => {
        const found = networks.get(network);
        if (found !== undefined) {
          networks.set(network, { ...found, containers: [...found.containers, container] });
        }
      }),
    plantForeignVolume: (name, labels) =>
      Effect.sync(() => {
        volumes.set(name, {
          name,
          labels,
          mountpoint: `/var/lib/docker/volumes/${name}/_data`,
          options: {},
        });
      }),
    emit: publish,
    eventsOpened: (count) =>
      SubscriptionRef.changes(opened).pipe(
        Stream.takeUntil((n) => n >= count),
        Stream.runDrain,
      ),
    restartDaemon: (during = Effect.void) =>
      // Going down with live-restore off, Docker stops every container it runs as `docker stop`
      // does, and publishes it (`kill`, `die`, `stop`, as Docker 29 does); then nothing is heard
      // until it is back, and what it kept for `since` is gone.
      Effect.forEach(
        Arr.filter(
          Array.from(containers.values()),
          (container) => container.status === "running" || container.status === "paused",
        ),
        (container) => stoppedGoingDown(container),
        { concurrency: 1, discard: true },
      ).pipe(
        Effect.andThen(
          Effect.sync(() => {
            restarting = true;
            recent = [];
          }),
        ),
        Effect.andThen(during),
        Effect.andThen(Effect.flatMap(now, (at) => Ref.set(daemonStartedAt, at))),
        Effect.ensuring(
          Effect.sync(() => {
            restarting = false;
          }),
        ),
        Effect.andThen(PubSub.publish(events, DAEMON_RESTARTED)),
        Effect.asVoid,
      ),
  };

  return { engine, control };
});

export const layer = (options: FakeEngineOptions = {}) =>
  Layer.effectContext(
    Effect.map(make(options), ({ engine, control }) =>
      Context.make(Engine, engine).pipe(Context.add(FakeEngineControl, control)),
    ),
  );
