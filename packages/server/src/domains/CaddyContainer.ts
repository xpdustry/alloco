/** The gateway container: made and started when it is not there, restarted when Caddy stops answering. */
import { FileMode, Ownership, System } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { MiB } from "@alloco/core/http/BoundedBody.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { specHash } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import type {
  ContainerCreateSpec,
  ContainerId,
  ContainerInspect,
  ContainerSummary,
} from "@alloco/runtime/engine/EngineTypes.ts";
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

import { PRIVATE_DIRECTORY } from "#store/Preflight.ts";

import { CaddySync } from "./CaddySync.ts";
import { GatewayRuntimeFailed } from "./DomainErrors.ts";
import * as GatewayPorts from "./GatewayPorts.ts";

export interface Options {
  readonly image: string;
  /** Its directory is mounted at the same path inside the container, as is `logDir`. */
  readonly adminSocket: string;
  readonly logDir: string;
  readonly resources?: Resources | undefined;
  readonly gatewayPorts?: GatewayPorts.GatewayPorts | undefined;
}

export interface Resources {
  readonly cpuMillis: number;
  readonly memoryBytes: number;
}

export const DEFAULT_RESOURCES: Resources = {
  cpuMillis: System.DEFAULT_NODE_SETTINGS.gatewayCpuMillis,
  memoryBytes: System.DEFAULT_NODE_SETTINGS.gatewayMemoryMib * MiB,
};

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
/** Readable by a log shipper running as another user, without `CAP_DAC_READ_SEARCH`. */
const LOG_DIRECTORY = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});

/** How many restarts in a row a silent admin socket gets before the gateway is left serving. */
export const MAX_ADMIN_RESTARTS = 3;
const MINUTE = 60_000;
/** Shorter answers would let a gateway that goes silent after each restart be restarted forever. */
const RECOVERED_AFTER = 15 * MINUTE;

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

/** `running` is also true for a restarting or paused container. */
const inspectedStateOf = (state: ContainerInspect["state"]): System.GatewayContainerState => {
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

/** The engine starts a `restarting` gateway again by itself. */
const runs = ({ state }: ContainerSummary) => state === "running" || state === "restarting";

const make = Effect.fn("CaddyContainer.make")(function* (options: Options) {
  const engine = yield* Engine;
  const caddySync = yield* CaddySync;
  const logger = yield* Logger;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spec = specOf(engine.installation, options);
  const specLabel = specHash(spec);
  const changing = yield* Lease.mutex(LockOrder.Locks.gatewayRuntime);
  const lastRestart = yield* Ref.make<System.GatewayRestart | null>(null);
  const restarts = yield* Ref.make<{ readonly inRow: number; readonly heldSince: number | null }>({
    inRow: 0,
    heldSince: null,
  });
  /** The running container last seen, by ID and start time; what Caddy said before is void. */
  const instance = yield* Ref.make<{
    readonly id: ContainerId;
    readonly key: string;
    readonly cpuLimitCores: number | null;
  } | null>(null);

  /** This installation's gateway containers, the one to keep first. */
  const own = Effect.gen(function* () {
    const found = yield* engine.listContainers(GATEWAY);
    const ours = Arr.filter(
      found,
      ({ labels }) => labels[Label.installation] === engine.installation,
    );
    const unknown = ours.find(({ state }) => state === "unknown");
    if (unknown !== undefined) {
      const { id: containerId, state: cause } = unknown;
      return yield* EngineOffline.make({ operation: "inspect gateway", containerId, cause });
    }
    return Arr.sort(
      ours,
      Order.mapInput(Order.Number, (each: ContainerSummary) =>
        each.labels[Label.spec] !== specLabel ? 2 : runs(each) ? 0 : 1,
      ),
    );
  });

  const describe = (state: System.GatewayContainerState, image: string, startedAt: string | null) =>
    Effect.zipWith(
      Ref.get(lastRestart),
      Ref.get(restarts),
      (restart, { heldSince }): System.GatewayContainer => ({
        state,
        image,
        startedAt: startedAt === null ? null : DateTime.makeUnsafe(startedAt),
        lastRestart: restart,
        restartsHeldSince: heldSince === null ? null : DateTime.makeUnsafe(heldSince),
      }),
    );

  const inspect = Effect.fn("CaddyContainer.inspect")(function* (id: ContainerId) {
    const inspected = yield* engine.inspectContainer(id);
    const state = inspectedStateOf(inspected.state);
    const key = state === "running" ? `${id}@${inspected.state.startedAt ?? ""}` : null;
    if (key !== null) {
      const { cpuPeriod, cpuQuota } = inspected.hostConfig;
      const cpuLimitCores = cpuPeriod > 0 && cpuQuota > 0 ? cpuQuota / cpuPeriod : null;
      const before = yield* Ref.getAndSet(instance, { id, key, cpuLimitCores });
      if (before?.key !== key) yield* Effect.andThen(caddySync.forget, caddySync.wake);
    }
    const {
      image,
      state: { startedAt },
    } = inspected;
    const container = yield* describe(state, image, state === "running" ? startedAt : null);
    return { container, key, current: key !== null && inspected.labels[Label.spec] === specLabel };
  });

  const absent = (state: "missing" | "engine_offline") =>
    Effect.map(describe(state, options.image, null), (container) => ({
      container,
      key: null,
      current: false,
    }));

  const look = own.pipe(
    Effect.flatMap(([kept]) => (kept === undefined ? absent("missing") : inspect(kept.id))),
    Effect.catch((error) => absent(error._tag === "EngineOffline" ? "engine_offline" : "missing")),
  );

  /** `mkdir` leaves an existing directory's mode as it is. */
  const ensureDirectories = Effect.forEach(
    [
      [path.dirname(options.adminSocket), PRIVATE_DIRECTORY],
      [options.logDir, LOG_DIRECTORY],
    ] as const,
    ([directory, mode]) =>
      Effect.andThen(
        fs.makeDirectory(directory, { recursive: true, mode }),
        fs.chmod(directory, mode),
      ),
    { concurrency: 1, discard: true },
  );

  const ensureVolume = (name: string) =>
    engine.inspectVolume(name).pipe(
      Effect.asVoid,
      Effect.catchTags({
        EngineNotFound: () =>
          Effect.andThen(
            engine.createVolume({ name, kind: "gateway-volume" }),
            logger.emit("gateway.volume.created", { volume: name }),
          ),
      }),
    );

  const start = Effect.fn("CaddyContainer.start")(function* (id: ContainerId) {
    yield* ensureDirectories;
    yield* Ref.set(instance, null);
    yield* caddySync.forget;
    yield* engine.startContainer(id);
    return (yield* inspect(id)).container;
  });

  const startAndPush = (id: ContainerId) => Effect.tap(start(id), () => caddySync.reconcileNow);

  const create = Effect.gen(function* () {
    yield* engine
      .inspectImage(options.image)
      .pipe(
        Effect.asVoid,
        Effect.catchTags({ EngineNotFound: () => engine.pullImage(options.image) }),
      );
    yield* ensureDirectories;
    const { data, config } = volumeNames(engine.installation);
    yield* Effect.andThen(ensureVolume(data), ensureVolume(config));
    // Another image may lack a module that the saved config names, and Caddy would never start on it.
    const saved = yield* engine.inspectVolume(config);
    yield* fs.remove(path.join(saved.mountpoint, "caddy/autosave.json"), { force: true });
    const mounts = yield* gatewayMounts(engine, spec.mounts ?? []);
    const id = yield* engine.createContainer({ ...spec, mounts });
    yield* logger.emit("gateway.container.created", { image: options.image });
    return yield* startAndPush(id);
  });

  /** Removes every gateway of this installation but the one it returns. */
  const single = Effect.gen(function* () {
    const [kept, ...extra] = yield* own;
    for (const { id } of extra) {
      yield* engine
        .removeContainer(id, { force: true })
        .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }));
    }
    if (extra.length > 0) {
      yield* logger.emit("gateway.container.duplicates_removed", { count: extra.length });
    }
    return kept;
  });

  const converge = Effect.gen(function* () {
    const existing = yield* single;
    if (existing === undefined) return yield* create;
    if (existing.labels[Label.spec] !== specLabel) {
      yield* engine.removeContainer(existing.id, { force: true });
      return yield* create;
    }
    if (existing.state === "paused") {
      yield* engine.unpauseContainer(existing.id);
      yield* logger.emit("gateway.container.unpaused", {});
      yield* caddySync.reconcileNow;
    } else if (!runs(existing)) {
      return yield* startAndPush(existing.id);
    }
    return (yield* inspect(existing.id)).container;
  }).pipe(Effect.withSpan("CaddyContainer.converge"));

  /** Restarts a gateway silent since `since`, unless it is gone or has answered in the meantime. */
  const restartSilent = Effect.fn("CaddyContainer.restartSilent")(function* (
    since: number,
    inRow: number,
  ) {
    const found = yield* single;
    if (found === undefined || (yield* inspect(found.id)).container.state !== "running") return;
    if ((yield* caddySync.status).unreachableSince !== since) return;
    const iso = DateTime.formatIso(DateTime.makeUnsafe(since));
    yield* Ref.set(lastRestart, {
      at: yield* DateTime.now,
      reason: `its admin socket answered nothing since ${iso}`,
    });
    yield* Ref.set(restarts, { inRow, heldSince: null });
    yield* logger.emit("gateway.admin.unresponsive", { since: iso, restart: inRow }, "warn");
    yield* engine.stopContainer(found.id, { timeoutSeconds: STOP_SECONDS });
    yield* start(found.id);
  });

  /** Makes the gateway run to this node's spec. Asked for on held restarts, it restarts once more. */
  const ensureRunning = changing
    .use(
      Effect.gen(function* () {
        const { heldSince } = yield* Ref.getAndSet(restarts, { inRow: 0, heldSince: null });
        const { unreachableSince } = yield* caddySync.status;
        if (heldSince !== null && unreachableSince !== null) {
          yield* restartSilent(unreachableSince, 1);
        }
        return yield* converge;
      }),
    )
    .pipe(
      Effect.mapError((error) =>
        GatewayRuntimeFailed.make({ detail: `${error._tag}: ${error.message}` }),
      ),
    );

  /** Several deaths at once need one heal. */
  const heals = yield* Queue.dropping<void>(1);
  const healSoon = Effect.asVoid(Queue.offer(heals, undefined));
  const heal = changing.use(converge).pipe(
    Effect.tapError((error) => Effect.logWarning("gateway container not running; retrying", error)),
    Loops.retry({ schedule: HEAL_RETRY }),
  );

  /** Each new subscription looks at the gateway once, for what it missed before. */
  const watch = Effect.gen(function* () {
    const events = yield* engine.events({
      type: ["container"],
      event: ["start", "die", "destroy"],
      labels: GATEWAY,
    });
    yield* healSoon;
    yield* Loops.each(events, (event) =>
      event.action === "start"
        ? Effect.andThen(caddySync.reconcileNow, logger.emit("gateway.container.started", {}))
        : healSoon,
    );
  }).pipe(
    Effect.scoped,
    Effect.catch((error) => logger.emit("gateway.watch.failed", { reason: error._tag }, "warn")),
    Loops.repeat({ schedule: Schedule.spaced("5 seconds") }),
  );

  const restartUnresponsive = Effect.gen(function* () {
    const { unreachableSince: since, answeringSince } = yield* caddySync.status;
    const now = yield* Clock.currentTimeMillis;
    const { inRow, heldSince } = yield* Ref.get(restarts);
    if (since === null) {
      if (answeringSince !== null && now - answeringSince >= RECOVERED_AFTER) {
        yield* Ref.set(restarts, { inRow: 0, heldSince: null });
      }
      return;
    }
    const last = yield* Ref.get(lastRestart);
    const restartedAt = inRow === 0 || last === null ? -Infinity : DateTime.toEpochMillis(last.at);
    if (heldSince !== null || now - since < 2 * MINUTE) return;
    if (now - restartedAt < 2 ** inRow * MINUTE) return;
    if (inRow < MAX_ADMIN_RESTARTS) return yield* restartSilent(since, inRow + 1);
    yield* Ref.set(restarts, { inRow, heldSince: now });
    yield* logger.emit("gateway.admin.restarts_held", { restarts: inRow }, "warn");
  });

  const recheck = Effect.gen(function* () {
    const { state } = (yield* look).container;
    if (state === "stopped" || state === "missing" || state === "paused") yield* healSoon;
    if (state === "running") {
      yield* changing
        .use(restartUnresponsive)
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("gateway restart after an unresponsive admin socket failed", error),
          ),
        );
    }
  }).pipe(Effect.delay(RECHECK_EVERY), Loops.forever);

  const observe = Effect.gen(function* () {
    const { container, key, current } = yield* look;
    const sync = yield* caddySync.status;
    // Restarted while this looked, its Caddy has yet to be read.
    return key !== null && (yield* Ref.get(instance))?.key !== key
      ? { container, current: false, sync: { ...sync, appliedRevision: null } }
      : { container, current, sync };
  });

  return {
    /** The running container last seen, for metrics. */
    instance: Ref.get(instance),
    status: Effect.map(look, ({ container }) => container),
    /** The container, whether it runs to this node's spec, and where its Caddy stands. */
    observe,
    ensureRunning,
    /** Keeps the gateway running until the scope closes. */
    keepRunning: Effect.gen(function* () {
      yield* Queue.take(heals).pipe(
        Effect.andThen(heal),
        Effect.catchCause((cause) => Effect.logWarning("gateway container heal stopped", cause)),
        Loops.forever,
        Background.forkScoped,
      );
      yield* Background.forkScoped(watch);
      yield* Background.forkScoped(recheck);
    }),
  };
});

export class CaddyContainer extends Context.Service<CaddyContainer>()(
  "alloco/domains/CaddyContainer",
  { make },
) {}

const unmanaged = Effect.map(CaddySync, (caddySync): CaddyContainer["Service"] => {
  const container: System.GatewayContainer = {
    state: "unmanaged",
    image: null,
    startedAt: null,
    lastRestart: null,
    restartsHeldSince: null,
  };
  return {
    instance: Effect.succeed(null),
    status: Effect.succeed(container),
    observe: Effect.map(caddySync.status, (sync) => ({ container, current: true, sync })),
    ensureRunning: Effect.succeed(container),
    keepRunning: Effect.void,
  };
});

/** Without `options` the gateway is somebody else's to run. */
export const layer = (options: Options | undefined) =>
  Layer.effect(CaddyContainer, options === undefined ? unmanaged : make(options));
