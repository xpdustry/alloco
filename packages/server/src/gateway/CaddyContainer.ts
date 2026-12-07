/**
 * Managed Caddy gateway container lifecycle: runs in the host network namespace with restart
 * policy `always`, pushes config on every start, heals manual stops/removals, and restarts the
 * container if its admin socket becomes unresponsive. Unmanaged when no image is configured.
 */
import { FileMode, Ownership, type System } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { Engine } from "#engine/Engine.ts";
import type { EngineFailure } from "#engine/Errors.ts";
import { specHash } from "#engine/Hardening.ts";
import { Label, objectName } from "#engine/Labels.ts";
import type {
  ContainerCreateSpec,
  ContainerId,
  ContainerInspect,
  ContainerSummary,
} from "#engine/Objects.ts";
import * as LockOrder from "#locks/LockOrder.ts";
import { Logger } from "#observability/Logger.ts";

import { MiB } from "./BoundedBody.ts";
import { CaddySync } from "./CaddySync.ts";
import { GatewayRuntimeFailed } from "./Errors.ts";
import * as Identity from "./Identity.ts";

interface Shape {
  readonly status: Effect.Effect<System.GatewayContainer>;
  /** Creates, replaces, or starts the gateway container to match this node's spec. */
  readonly ensureRunning: Effect.Effect<System.GatewayContainer, GatewayRuntimeFailed>;
  /** Stops the gateway container and disables automatic healing until `ensureRunning` is called. */
  readonly stop: Effect.Effect<System.GatewayContainer, GatewayRuntimeFailed>;
  /** Watches gateway container events and heals deaths/unresponsive admin sockets until the scope closes. */
  readonly keepRunning: Effect.Effect<void, never, Scope.Scope>;
}

export class CaddyContainer extends Context.Service<CaddyContainer, Shape>()(
  "alloco/gateway/CaddyContainer",
) {}

export interface Options {
  /** Pinned xcaddy image reference (never a floating tag). */
  readonly image: string;
  /** Admin unix socket path; its parent directory is bind-mounted at the same path inside the container. */
  readonly adminSocket: string;
  /** Directory for Caddy JSON logs, bind-mounted at the same path inside the container. */
  readonly logDir: string;
  /**
   * Where the engine finds the admin socket's directory and `logDir`, when this process sees them
   * elsewhere (the installed node, in its own container); the same paths when undefined.
   */
  readonly sources?: { readonly socketDir: string; readonly logDir: string } | undefined;
}

const GATEWAY = { [Label.kind]: "gateway" } as const;
const ROOT_UID = Ownership.containerUid(0);
const ROOT_GID = Ownership.containerGid(0);
const STOP_SECONDS = 10;
const PRIVATE_DIRECTORY = FileMode.of({ owner: { r: true, w: true, x: true } });
/** Readable by a log shipper running as another user, without `CAP_DAC_READ_SEARCH`. */
const LOG_DIRECTORY = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});

const unmanaged: System.GatewayContainer = {
  state: "unmanaged",
  image: null,
  startedAt: null,
  lastRestart: null,
};

const refused = (error: EngineFailure | { readonly _tag: string; readonly message: string }) =>
  GatewayRuntimeFailed.make({ detail: `${error._tag}: ${error.message}` });

/**
 * Runs as uid 0 with only `NET_BIND_SERVICE` to bind ports 80/443 in host networking (Docker
 * rejects unprivileged-port sysctls in host mode, and `no-new-privileges` ignores file caps).
 */
export const specOf = (installation: string, options: Options): ContainerCreateSpec => {
  const socketDir = options.adminSocket.slice(0, options.adminSocket.lastIndexOf("/")) || "/";
  return {
    name: objectName(installation, "gateway"),
    kind: "gateway",
    image: options.image,
    user: { uid: ROOT_UID, gid: ROOT_GID },
    capAdd: ["NET_BIND_SERVICE"],
    cmd: ["caddy", "run", "--resume"],
    env: {
      // Force the admin API onto the private unix socket before first push; in host networking,
      // Caddy's default `localhost:2019` would expose admin access to all local processes.
      CADDY_ADMIN: `unix/${options.adminSocket}`,
      XDG_DATA_HOME: "/data",
      XDG_CONFIG_HOME: "/config",
    },
    resources: { cpuMillis: 1000, memoryBytes: 512 * MiB },
    mounts: [
      { type: "volume", name: volumeNames(installation).data, target: "/data" },
      { type: "volume", name: volumeNames(installation).config, target: "/config" },
      { type: "folder", source: options.sources?.socketDir ?? socketDir, target: socketDir },
      { type: "folder", source: options.sources?.logDir ?? options.logDir, target: options.logDir },
    ],
    network: { mode: "host" },
  };
};

const volumeNames = (installation: string) => ({
  data: objectName(installation, "gateway", "data"),
  config: objectName(installation, "gateway", "config"),
});

/** Maps container list state: `restarting` counts as running (Docker handles restart), while `paused` requires unpause. */
const stateOf = (summary: ContainerSummary): System.GatewayContainerState => {
  if (summary.state === "paused") return "paused";
  return summary.state === "running" || summary.state === "restarting" ? "running" : "stopped";
};

/** Maps Docker inspect state: Docker sets `running: true` on restarting/paused containers, so check them first. */
export const inspectedStateOf = (
  state: ContainerInspect["state"],
): System.GatewayContainerState => {
  if (state.status === "restarting") return "restarting";
  if (state.paused) return "paused";
  return state.running ? "running" : "stopped";
};

const HEAL_RETRY = Schedule.exponential(Duration.seconds(1)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

const RECHECK_EVERY = Duration.seconds(30);
/** Threshold before restarting a running gateway whose admin socket is unresponsive. */
const UNRESPONSIVE_AFTER = Duration.minutes(2);

const WATCHED = ["start", "die", "destroy"];

const make = Effect.fn("CaddyContainer.make")(function* (options: Options) {
  const engine = yield* Engine;
  const caddySync = yield* CaddySync;
  const logger = yield* Logger;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spec = specOf(engine.installation, options);
  const specLabel = specHash(spec);
  const volumes = volumeNames(engine.installation);
  const changing = yield* LockOrder.mutex(LockOrder.Locks.gatewayRuntime);
  const lastRestart = yield* Ref.make<System.GatewayRestart | null>(null);

  /** Filters gateway containers through `Identity.whose` so foreign installations are never touched. */
  const own = Effect.suspend(() =>
    Effect.map(engine.listContainers(GATEWAY), (found) =>
      Arr.filter(
        found,
        (container) =>
          Identity.whose(engine.installation, { labels: container.labels }).kind === "ours",
      ),
    ),
  );
  const current = Effect.map(own, Arr.head);

  const describe = Effect.fn("CaddyContainer.describe")(function* (id: ContainerId) {
    const inspected = yield* engine.inspectContainer(id);
    const state = inspectedStateOf(inspected.state);
    const container: System.GatewayContainer = {
      state,
      image: inspected.image,
      startedAt:
        state === "running" && inspected.state.startedAt !== null
          ? DateTime.makeUnsafe(inspected.state.startedAt)
          : null,
      lastRestart: yield* Ref.get(lastRestart),
    };
    return container;
  });

  const absent = (state: "missing" | "engine_offline") =>
    Effect.map(Ref.get(lastRestart), (restart): System.GatewayContainer => ({
      state,
      image: options.image,
      startedAt: null,
      lastRestart: restart,
    }));

  const status: Shape["status"] = current.pipe(
    Effect.flatMap((found) =>
      found._tag === "None" ? absent("missing") : describe(found.value.id),
    ),
    Effect.catch((error) => absent(error._tag === "EngineOffline" ? "engine_offline" : "missing")),
  );

  const ensureImage = engine
    .inspectImage(options.image)
    .pipe(
      Effect.catchTags({ EngineNotFound: () => engine.pullImage(options.image) }),
      Effect.asVoid,
    );

  const ensureVolumes = Effect.forEach(
    [volumes.data, volumes.config],
    (name) =>
      engine.inspectVolume(name).pipe(
        Effect.asVoid,
        Effect.catchTags({
          EngineNotFound: () =>
            engine
              .createVolume({ name, kind: "gateway-volume" })
              .pipe(Effect.andThen(logger.emit("gateway.volume.created", { volume: name }))),
        }),
      ),
    { concurrency: 1, discard: true },
  );

  /** Recreates and chmods the bind-mounted directories on every start because `mkdir -p` preserves existing modes. */
  const ensureDirectories = Effect.forEach(
    [
      [path.dirname(options.adminSocket), PRIVATE_DIRECTORY],
      [options.logDir, LOG_DIRECTORY],
    ] as const,
    ([directory, mode]) =>
      fs
        .makeDirectory(directory, { recursive: true, mode })
        .pipe(Effect.andThen(fs.chmod(directory, mode))),
    { concurrency: 1, discard: true },
  ).pipe(Effect.mapError(refused));

  const startAndPush = (id: ContainerId) =>
    ensureDirectories.pipe(
      Effect.andThen(engine.startContainer(id)),
      Effect.andThen(caddySync.resync),
      Effect.andThen(describe(id)),
    );

  const create = Effect.gen(function* () {
    yield* ensureImage;
    yield* ensureDirectories;
    yield* ensureVolumes;
    const id = yield* engine.createContainer(spec);
    yield* logger.emit("gateway.container.created", { image: options.image });
    return yield* startAndPush(id);
  });

  const replace = (existing: ContainerSummary) =>
    engine.removeContainer(existing.id, { force: true }).pipe(Effect.andThen(create));

  /** Keeps the best matching container (current spec, running first) and force-removes duplicates. */
  const single = Effect.gen(function* () {
    const all = yield* own;
    const ranked = Arr.sort(
      all,
      Order.mapInput(Order.Number, (found: ContainerSummary) =>
        found.labels[Label.spec] === specLabel ? (stateOf(found) === "running" ? 0 : 1) : 2,
      ),
    );
    const [kept, ...extra] = ranked;
    yield* Effect.forEach(
      extra,
      (found) =>
        engine
          .removeContainer(found.id, { force: true })
          .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void })),
      { concurrency: 1, discard: true },
    );
    if (extra.length > 0) {
      yield* logger.emit("gateway.container.duplicates_removed", { count: extra.length });
    }
    return kept;
  });

  const wanted = yield* Ref.make(false);

  /** Checks `wanted` inside the mutex so a heal queued behind `stop` observes `wanted === false`. */
  const converge = (onlyIfWanted: boolean) =>
    changing
      .withPermit(
        Effect.gen(function* () {
          if (onlyIfWanted && !(yield* Ref.get(wanted))) return yield* status;
          const existing = yield* single;
          if (existing === undefined) return yield* create;
          if (existing.labels[Label.spec] !== specLabel) return yield* replace(existing);
          const state = stateOf(existing);
          if (state === "running") return yield* describe(existing.id);
          if (state !== "paused") return yield* startAndPush(existing.id);
          return yield* engine
            .unpauseContainer(existing.id)
            .pipe(
              Effect.andThen(logger.emit("gateway.container.unpaused", {})),
              Effect.andThen(caddySync.resync),
              Effect.andThen(describe(existing.id)),
            );
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "GatewayRuntimeFailed" ? error : refused(error),
        ),
      );

  const ensureRunning: Shape["ensureRunning"] = Ref.set(wanted, true).pipe(
    Effect.andThen(converge(false)),
  );

  const stop: Shape["stop"] = changing
    .withPermit(
      Ref.set(wanted, false).pipe(
        Effect.andThen(current),
        Effect.flatMap((found) =>
          found._tag === "None"
            ? status
            : engine
                .stopContainer(found.value.id, { timeoutSeconds: STOP_SECONDS })
                .pipe(Effect.andThen(describe(found.value.id))),
        ),
      ),
    )
    .pipe(Effect.mapError(refused));

  /** Coalesces concurrent death events into at most one queued heal. */
  const heals = yield* Queue.dropping<void>(1);
  const healSoon = Effect.asVoid(Queue.offer(heals, undefined));

  const heal = converge(true).pipe(
    Effect.tapError((error) => Effect.logWarning("gateway container not running; retrying", error)),
    Effect.retry(HEAL_RETRY),
  );

  /**
   * Subscribes to gateway container events: resyncs config on `start` and queues a heal on
   * `die`/`destroy`. Triggers a heal immediately after subscribing (and a resync after reconnect)
   * so events missed while disconnected are not lost.
   */
  const watch = Effect.gen(function* () {
    let reconnecting = false;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const stream = yield* engine.events({
          type: ["container"],
          event: WATCHED,
          labels: GATEWAY,
        });
        yield* healSoon;
        if (reconnecting) {
          yield* caddySync.resync;
          reconnecting = false;
        }
        yield* Stream.runForEach(stream, (event) =>
          event.action === "start"
            ? Effect.andThen(caddySync.resync, logger.emit("gateway.container.started", {}))
            : healSoon,
        );
        reconnecting = true;
      }),
    ).pipe(
      Effect.catch((error) => {
        reconnecting = true;
        return logger.emit("gateway.watch.failed", { reason: error._tag }, "warn");
      }),
      Effect.repeat(Schedule.spaced("5 seconds")),
    );
  });

  /** Restarts a running gateway whose admin socket has been unresponsive for `UNRESPONSIVE_AFTER` (rate-limited to once per interval). */
  const restartUnresponsive = Effect.gen(function* () {
    const { unreachableSince } = yield* caddySync.status;
    if (unreachableSince === null) return;
    const now = yield* Clock.currentTimeMillis;
    const quietFor = Duration.millis(now - unreachableSince);
    const previous = yield* Ref.get(lastRestart);
    const restartedRecently =
      previous !== null &&
      Duration.isLessThan(
        Duration.millis(now - DateTime.toEpochMillis(previous.at)),
        UNRESPONSIVE_AFTER,
      );
    if (Duration.isLessThan(quietFor, UNRESPONSIVE_AFTER) || restartedRecently) return;
    yield* changing.withPermit(
      Effect.gen(function* () {
        const found = yield* single;
        if (found === undefined || stateOf(found) !== "running") return;
        const since = DateTime.formatIso(DateTime.makeUnsafe(unreachableSince));
        yield* Ref.set(lastRestart, {
          at: DateTime.makeUnsafe(now),
          reason: `its admin socket answered nothing since ${since}`,
        });
        yield* logger.emit("gateway.admin.unresponsive", { since }, "warn");
        yield* engine.stopContainer(found.id, { timeoutSeconds: STOP_SECONDS });
        yield* startAndPush(found.id);
      }),
    );
  });

  const recheck = Effect.gen(function* () {
    if (!(yield* Ref.get(wanted))) return;
    const { state } = yield* status;
    if (state === "stopped" || state === "missing" || state === "paused") yield* healSoon;
    if (state === "running") {
      yield* restartUnresponsive.pipe(
        Effect.catch((error) =>
          Effect.logWarning("gateway restart after an unresponsive admin socket failed", error),
        ),
      );
    }
  }).pipe(Effect.delay(RECHECK_EVERY), Effect.forever);

  const keepRunning: Shape["keepRunning"] = Effect.gen(function* () {
    yield* Ref.set(wanted, true);
    yield* Queue.take(heals).pipe(
      Effect.andThen(heal),
      Effect.catchCause((cause) => Effect.logWarning("gateway container heal stopped", cause)),
      Effect.forever,
      Effect.forkScoped,
    );
    yield* Effect.forkScoped(watch);
    yield* Effect.forkScoped(recheck);
  });

  return CaddyContainer.of({ status, ensureRunning, stop, keepRunning });
});

/** Returns a no-op `unmanaged` service when `options` is undefined. */
export const layer = (options: Options | undefined) =>
  options === undefined
    ? Layer.succeed(
        CaddyContainer,
        CaddyContainer.of({
          status: Effect.succeed(unmanaged),
          ensureRunning: Effect.succeed(unmanaged),
          stop: Effect.succeed(unmanaged),
          keepRunning: Effect.void,
        }),
      )
    : Layer.effect(CaddyContainer, make(options));
