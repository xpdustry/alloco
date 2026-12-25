/**
 * Managed Caddy gateway container lifecycle: runs in the host network namespace with restart
 * policy `always`, pushes config on every start, heals manual stops/removals, and restarts the
 * container if its admin socket becomes unresponsive, up to `MAX_ADMIN_RESTARTS` times in a row
 * before leaving it serving. Unmanaged when no image is configured.
 */
import { FileMode, Ownership, type System } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { MiB } from "@alloco/core/http/BoundedBody.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { EngineFailure } from "@alloco/runtime/engine/EngineErrors.ts";
import type {
  ContainerCreateSpec,
  ContainerId,
  ContainerInspect,
  ContainerSummary,
} from "@alloco/runtime/engine/EngineTypes.ts";
import { specHash } from "@alloco/runtime/engine/Hardening.ts";
import { Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import { gatewayMounts } from "@alloco/runtime/engine/VolumePresence.ts";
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

import { CaddySync } from "./CaddySync.ts";
import { GatewayRuntimeFailed } from "./DomainErrors.ts";
import * as Identity from "./DomainIdentity.ts";
import * as Limits from "./GatewayLimits.ts";
import * as GatewayPorts from "./GatewayPorts.ts";

interface Observation {
  readonly container: System.GatewayContainer;
  readonly current: boolean;
  readonly sync: Effect.Success<CaddySync["Service"]["status"]>;
}

interface Instance {
  readonly id: ContainerId;
  readonly key: string;
  readonly cpuLimitCores: number | null;
}

interface Shape {
  /** Last observed running instance, so metrics can read its cgroup without polling the engine. */
  readonly instance: Effect.Effect<Instance | null>;
  readonly status: Effect.Effect<System.GatewayContainer>;
  /**
   * Whether the gateway running is the one this node's spec describes, its limits included: false
   * while an older one still serves, before or after a replacement that has not finished.
   */
  readonly current: Effect.Effect<boolean>;
  /**
   * One consistent observation of the gateway container, whether it runs to this node's spec, and
   * its sync state after accounting for any container replacement or restart.
   */
  readonly observe: Effect.Effect<Observation>;
  /**
   * Whether the gateway runs to this node's spec and Caddy was seen running a config of this node
   * since that container last started: one replaced or restarted since counts only once read.
   * `restarting` is not running.
   */
  readonly serving: Effect.Effect<boolean>;
  /** Creates, replaces, or starts the gateway container to match this node's spec; rearms held restarts, restarting a gateway they were held on. The config push that follows is the caller's. */
  readonly ensureRunning: Effect.Effect<System.GatewayContainer, GatewayRuntimeFailed>;
  /** Stops the gateway container and disables automatic healing until `ensureRunning` is called. */
  readonly stop: Effect.Effect<System.GatewayContainer, GatewayRuntimeFailed>;
  /** Watches gateway container events and heals deaths/unresponsive admin sockets until the scope closes. */
  readonly keepRunning: Effect.Effect<void, never, Scope.Scope>;
}

export class CaddyContainer extends Context.Service<CaddyContainer, Shape>()(
  "alloco/domains/CaddyContainer",
) {}

export interface Options {
  /** Pinned xcaddy image reference (never a floating tag). */
  readonly image: string;
  /** Admin unix socket path; its parent directory is bind-mounted at the same path inside the container. */
  readonly adminSocket: string;
  /** Directory for Caddy JSON logs, bind-mounted at the same path inside the container. */
  readonly logDir: string;
  /** CPU and memory caps for the container; defaults to `DEFAULT_RESOURCES`. */
  readonly resources?: Resources | undefined;
  readonly gatewayPorts?: GatewayPorts.GatewayPorts | undefined;
}

export interface Resources {
  readonly cpuMillis: number;
  readonly memoryBytes: number;
}

export const DEFAULT_RESOURCES: Resources = {
  cpuMillis: Limits.CPU_MILLIS.fallback,
  memoryBytes: Limits.MEMORY_MIB.fallback * MiB,
};

/** The container's limits from the node settings' `gatewayCpuMillis` and `gatewayMemoryMib`. */
export const resourcesOf = (limits: {
  readonly gatewayCpuMillis: number;
  readonly gatewayMemoryMib: number;
}): Resources => ({
  cpuMillis: limits.gatewayCpuMillis,
  memoryBytes: limits.gatewayMemoryMib * MiB,
});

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
  restartsHeldSince: null,
};

const refused = (error: EngineFailure | { readonly _tag: string; readonly message: string }) =>
  GatewayRuntimeFailed.make({ detail: `${error._tag}: ${error.message}` });

/** Runs as root to bind ports below 1024: `no_new_privs` makes the kernel ignore file capabilities. */
export const specOf = (installation: string, options: Options): ContainerCreateSpec<"gateway"> => {
  const socketDir = options.adminSocket.slice(0, options.adminSocket.lastIndexOf("/")) || "/";
  const labels = GatewayPorts.labelsOf(options.gatewayPorts ?? GatewayPorts.DEFAULT);
  return {
    name: objectName(installation, "gateway"),
    kind: "gateway",
    ...(labels === undefined ? {} : { labels }),
    image: options.image,
    readOnlyRootfs: true,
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
    resources: options.resources ?? DEFAULT_RESOURCES,
    mounts: [
      { type: "volume", name: volumeNames(installation).data, target: "/data" },
      { type: "volume", name: volumeNames(installation).config, target: "/config" },
      { type: "folder", source: socketDir, target: socketDir },
      { type: "folder", source: options.logDir, target: options.logDir },
    ],
    network: { mode: "host" },
  };
};

const volumeNames = (installation: string) => ({
  data: objectName(installation, "gateway", "data"),
  config: objectName(installation, "gateway", "config"),
});

/** The engine restarts a `restarting` gateway by itself, while a `paused` one stays paused. */
const stateOf = (summary: ContainerSummary): System.GatewayContainerState => {
  if (summary.state === "paused") return "paused";
  return summary.state === "running" || summary.state === "restarting" ? "running" : "stopped";
};

/** `running` is also true for a restarting or paused container. */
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
/** Restarts in a row for one silence; each waits twice as long as the last before it. */
export const MAX_ADMIN_RESTARTS = 3;
/**
 * How long the admin socket must answer every pass before restarts rearm: a Caddy that answers
 * briefly after each restart, then goes deaf again, would otherwise be restarted forever.
 */
const RECOVERED_AFTER = Duration.minutes(15);

interface AdminRestarts {
  /** Restarts made since the admin socket last answered for `RECOVERED_AFTER`. */
  readonly inRow: number;
  /** When alloco stopped restarting after `MAX_ADMIN_RESTARTS`. */
  readonly heldSince: number | null;
}

const ARMED: AdminRestarts = { inRow: 0, heldSince: null };

/** Silence to wait out after the `inRow`-th restart before the next one: 2, 4, 8 minutes. */
const restartWait = (inRow: number) =>
  Duration.times(UNRESPONSIVE_AFTER, 2 ** Math.max(inRow - 1, 0));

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
  const changing = yield* Lease.mutex(LockOrder.Locks.gatewayRuntime);
  /** What only runs while holding `changing`. */
  type Changing<S> = Lease.Locked<typeof LockOrder.Locks.gatewayRuntime, void, S>;
  const lastRestart = yield* Ref.make<System.GatewayRestart | null>(null);
  const adminRestarts = yield* Ref.make(ARMED);
  const heldSince = Effect.map(Ref.get(adminRestarts), ({ heldSince: held }) =>
    held === null ? null : DateTime.makeUnsafe(held),
  );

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
  const current = Effect.map(own, (all) =>
    Arr.head(
      Arr.sort(
        all,
        Order.mapInput(Order.Number, (found: ContainerSummary) =>
          found.labels[Label.spec] === specLabel ? (found.state === "running" ? 0 : 1) : 2,
        ),
      ),
    ),
  );

  /**
   * The running container Caddy's config was last read under, as `id@startedAt`; `null` before
   * alloco has observed one or once it starts one. Any unseen instance voids earlier reads.
   */
  const instance = yield* Ref.make<Instance | null>(null);
  const forgetGateway = Ref.set(instance, null).pipe(Effect.andThen(caddySync.forget));
  const noteInstance = (inspected: ContainerInspect) => {
    const {
      id,
      state: { startedAt },
      hostConfig: { cpuPeriod, cpuQuota },
    } = inspected;
    const cpuLimitCores = cpuPeriod > 0 && cpuQuota > 0 ? cpuQuota / cpuPeriod : null;
    const seen = `${id}@${startedAt ?? ""}`;
    return Ref.getAndSet(instance, { id, key: seen, cpuLimitCores }).pipe(
      Effect.flatMap((before) =>
        before?.key === seen ? Effect.void : Effect.andThen(caddySync.forget, caddySync.wake),
      ),
      Effect.as(seen),
    );
  };

  const inspectDetail = Effect.fn("CaddyContainer.inspectDetail")(function* (id: ContainerId) {
    const inspected = yield* engine.inspectContainer(id);
    const state = inspectedStateOf(inspected.state);
    const seen = state === "running" ? yield* noteInstance(inspected) : null;
    const container: System.GatewayContainer = {
      state,
      image: inspected.image,
      startedAt:
        state === "running" && inspected.state.startedAt !== null
          ? DateTime.makeUnsafe(inspected.state.startedAt)
          : null,
      lastRestart: yield* Ref.get(lastRestart),
      restartsHeldSince: yield* heldSince,
    };
    return {
      container,
      current: state === "running" && inspected.labels[Label.spec] === specLabel,
      seen,
    };
  });

  const describe = (id: ContainerId) => Effect.map(inspectDetail(id), ({ container }) => container);

  const absent = (state: "missing" | "engine_offline") =>
    Effect.zipWith(Ref.get(lastRestart), heldSince, (restart, held): System.GatewayContainer => ({
      state,
      image: options.image,
      startedAt: null,
      lastRestart: restart,
      restartsHeldSince: held,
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
      Effect.andThen(forgetGateway),
      Effect.andThen(engine.startContainer(id)),
      Effect.andThen(describe(id)),
      Effect.tap(() => caddySync.resync),
    );

  const create = Effect.gen(function* () {
    yield* ensureImage;
    yield* ensureDirectories;
    yield* ensureVolumes;
    const mounts = yield* gatewayMounts(engine, spec.mounts ?? []).pipe(Effect.mapError(refused));
    const id = yield* engine.createContainer({ ...spec, mounts });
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

  /** Checks `wanted` under the mutex so a heal queued behind `stop` observes `wanted === false`. */
  const convergeLocked = Effect.fn("CaddyContainer.convergeLocked")(function* <S>(
    lease: Changing<S>,
    onlyIfWanted: boolean,
  ) {
    yield* lease.value;
    if (onlyIfWanted && !(yield* Ref.get(wanted))) return yield* status;
    const existing = yield* single;
    if (existing === undefined) return yield* create;
    if (existing.labels[Label.spec] !== specLabel) return yield* replace(existing);
    const state = stateOf(existing);
    if (state === "running") return yield* describe(existing.id);
    if (state !== "paused") return yield* startAndPush(existing.id);
    return yield* engine.unpauseContainer(existing.id).pipe(
      Effect.andThen(logger.emit("gateway.container.unpaused", {})),
      Effect.andThen(describe(existing.id)),
      Effect.tap(() => caddySync.resync),
    );
  });

  const locked = <A>(
    use: Lease.Use<
      typeof LockOrder.Locks.gatewayRuntime,
      void,
      A,
      EngineFailure | GatewayRuntimeFailed
    >,
  ) =>
    changing
      .use(use)
      .pipe(
        Effect.mapError((error): GatewayRuntimeFailed =>
          error._tag === "GatewayRuntimeFailed" ? error : refused(error),
        ),
      );

  const converge = (onlyIfWanted: boolean) =>
    locked((lease) => convergeLocked(lease, onlyIfWanted));

  /**
   * Stops and starts a gateway whose admin socket went silent at `unreachableSince`, counting the
   * restart. The config push is the caller's.
   */
  const restartSilent = Effect.fn("CaddyContainer.restartSilent")(function* <S>(
    lease: Changing<S>,
    id: ContainerId,
    unreachableSince: number,
  ) {
    yield* lease.value;
    const now = yield* Clock.currentTimeMillis;
    const since = DateTime.formatIso(DateTime.makeUnsafe(unreachableSince));
    yield* Ref.set(lastRestart, {
      at: DateTime.makeUnsafe(now),
      reason: `its admin socket answered nothing since ${since}`,
    });
    const restart = yield* Ref.modify(adminRestarts, (current) => [
      current.inRow + 1,
      { inRow: current.inRow + 1, heldSince: null },
    ]);
    yield* logger.emit("gateway.admin.unresponsive", { since, restart }, "warn");
    yield* forgetGateway;
    yield* engine.stopContainer(id, { timeoutSeconds: STOP_SECONDS });
    yield* ensureDirectories;
    yield* engine.startContainer(id);
    yield* describe(id);
  });

  /**
   * Rearms held restarts. A gateway they were held on is restarted before this answers, so the
   * sync the caller follows with reaches the Caddy that came back, not the silent one going down.
   */
  const ensureRunning: Shape["ensureRunning"] = Ref.set(wanted, true).pipe(
    Effect.andThen(
      locked((lease) =>
        Effect.gen(function* () {
          const before = yield* Ref.getAndSet(adminRestarts, ARMED);
          if (before.heldSince !== null) {
            const { unreachableSince } = yield* caddySync.status;
            const found = yield* single;
            if (
              unreachableSince !== null &&
              found !== undefined &&
              found.labels[Label.spec] === specLabel &&
              stateOf(found) === "running"
            ) {
              yield* restartSilent(lease, found.id, unreachableSince);
              return yield* describe(found.id);
            }
          }
          return yield* convergeLocked(lease, false);
        }),
      ),
    ),
  );

  const stop: Shape["stop"] = changing
    .use(() =>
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
    Loops.retry({ schedule: HEAL_RETRY }),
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
        yield* Loops.each(stream, (event) =>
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
      Loops.repeat({ schedule: Schedule.spaced("5 seconds") }),
    );
  });

  /**
   * Restarts a running gateway whose admin socket has been unresponsive for `UNRESPONSIVE_AFTER`,
   * backing off between restarts. After `MAX_ADMIN_RESTARTS` it holds: a gateway that keeps
   * serving traffic is not cut off forever for a socket a restart does not fix. Decides and
   * restarts under `changing`, so a Sync gateway's rearm is never overwritten by a stale count.
   */
  const restartUnresponsive = changing.use((lease) =>
    Effect.gen(function* () {
      const { unreachableSince, answeringSince } = yield* caddySync.status;
      const now = yield* Clock.currentTimeMillis;
      if (unreachableSince === null) {
        const recovered =
          answeringSince !== null &&
          !Duration.isLessThan(Duration.millis(now - answeringSince), RECOVERED_AFTER);
        if (recovered) yield* Ref.set(adminRestarts, ARMED);
        return;
      }
      const { inRow, heldSince: held } = yield* Ref.get(adminRestarts);
      if (held !== null) return;
      if (Duration.isLessThan(Duration.millis(now - unreachableSince), UNRESPONSIVE_AFTER)) return;
      const previous = yield* Ref.get(lastRestart);
      if (
        inRow > 0 &&
        previous !== null &&
        Duration.isLessThan(
          Duration.millis(now - DateTime.toEpochMillis(previous.at)),
          restartWait(inRow),
        )
      ) {
        return;
      }
      if (inRow >= MAX_ADMIN_RESTARTS) {
        yield* Ref.set(adminRestarts, { inRow, heldSince: now });
        const since = DateTime.formatIso(DateTime.makeUnsafe(unreachableSince));
        return yield* logger.emit(
          "gateway.admin.restarts_held",
          { since, restarts: inRow },
          "warn",
        );
      }
      const found = yield* single;
      if (found === undefined || stateOf(found) !== "running") return;
      yield* restartSilent(lease, found.id, unreachableSince);
      yield* caddySync.resync;
    }),
  );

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
  }).pipe(Effect.delay(RECHECK_EVERY), Loops.forever);

  const keepRunning: Shape["keepRunning"] = Effect.gen(function* () {
    yield* Ref.set(wanted, true);
    yield* Queue.take(heals).pipe(
      Effect.andThen(heal),
      Effect.catchCause((cause) => Effect.logWarning("gateway container heal stopped", cause)),
      Loops.forever,
      Background.forkScoped,
    );
    yield* Background.forkScoped(watch);
    yield* Background.forkScoped(recheck);
  });

  const runsToSpec: Shape["current"] = own.pipe(
    Effect.map((all) =>
      all.some((found) => found.labels[Label.spec] === specLabel && found.state === "running"),
    ),
    Effect.orElseSucceed(() => false),
  );

  const observe: Shape["observe"] = Effect.gen(function* () {
    const looked = yield* current.pipe(
      Effect.flatMap((found) =>
        found._tag === "None"
          ? Effect.map(absent("missing"), (container) => ({
              container,
              current: false,
              seen: null,
            }))
          : inspectDetail(found.value.id),
      ),
      Effect.catch((error) =>
        Effect.map(
          absent(error._tag === "EngineOffline" ? "engine_offline" : "missing"),
          (container) => ({
            container,
            current: false,
            seen: null,
          }),
        ),
      ),
    );
    const sync = yield* caddySync.status;
    if (looked.seen !== null && (yield* Ref.get(instance))?.key !== looked.seen) {
      return {
        container: looked.container,
        current: false,
        sync: { ...sync, appliedRevision: null },
      };
    }
    return { container: looked.container, current: looked.current, sync };
  });

  const serving: Shape["serving"] = Effect.map(
    observe,
    ({ container, current: runsCurrent, sync }) =>
      runsCurrent && container.state === "running" && sync.appliedRevision !== null,
  );

  return CaddyContainer.of({
    instance: Ref.get(instance),
    status,
    current: runsToSpec,
    observe,
    serving,
    ensureRunning,
    stop,
    keepRunning,
  });
});

/** Returns a no-op `unmanaged` service when `options` is undefined. */
export const layer = (options: Options | undefined) =>
  options === undefined
    ? Layer.effect(
        CaddyContainer,
        Effect.map(CaddySync, (caddySync) =>
          CaddyContainer.of({
            instance: Effect.succeed(null),
            status: Effect.succeed(unmanaged),
            current: Effect.succeed(true),
            observe: Effect.map(caddySync.status, (sync) => ({
              container: unmanaged,
              current: true,
              sync,
            })),
            serving: Effect.succeed(true),
            ensureRunning: Effect.succeed(unmanaged),
            stop: Effect.succeed(unmanaged),
            keepRunning: Effect.void,
          }),
        ),
      )
    : Layer.effect(CaddyContainer, make(options));
