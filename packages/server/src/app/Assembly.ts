import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import * as McpServer from "@alloco/mcp/McpServer.ts";
import * as ConsoleBroker from "@alloco/runtime/console/ConsoleBroker.ts";
import * as BuildOutput from "@alloco/runtime/engine/BuildOutput.ts";
import type { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as QuotaGuard from "@alloco/runtime/host/QuotaGuard.ts";
import type { WorkerRunner } from "@alloco/runtime/worker/WorkerRunner.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";

import * as AccessLayer from "#access/AccessLayer.ts";
import type * as Credentials from "#access/Credentials.ts";
import type * as Security from "#api/HttpSecurity.ts";
import * as McpHttp from "#api/McpHttp.ts";
import type * as PanelAssets from "#api/PanelAssets.ts";
import * as Router from "#api/Router.ts";
import * as Backups from "#backups/Backups.ts";
import * as BackupScheduler from "#backups/BackupScheduler.ts";
import * as BackupSteps from "#backups/BackupSteps.ts";
import * as BackupStore from "#backups/store/BackupStore.ts";
import * as BuildDisks from "#builds/BuildDisks.ts";
import type { BuildKit } from "#builds/BuildKit.ts";
import * as BuildLogs from "#builds/BuildLogs.ts";
import * as Builds from "#builds/Builds.ts";
import * as BuildSteps from "#builds/BuildSteps.ts";
import * as AddressPool from "#catalog/AddressPool.ts";
import * as HostPorts from "#catalog/HostPorts.ts";
import * as ProjectNetworks from "#catalog/ProjectNetworks.ts";
import { CaddyContainer } from "#domains/CaddyContainer.ts";
import type * as CaddyContainerOptions from "#domains/CaddyContainer.ts";
import type { CloudflareDns } from "#domains/CloudflareDns.ts";
import { Domains } from "#domains/Domains.ts";
import * as GatewayPorts from "#domains/GatewayPorts.ts";
import * as RouteSignal from "#domains/RouteSignal.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TokenExpiry from "#ops/TokenExpiry.ts";
import * as StorageLayer from "#storage/StorageLayer.ts";
import * as UnitFiles from "#storage/UnitFiles.ts";
import * as DiscordDelivery from "#system/discord/DiscordDelivery.ts";
import type { Discord } from "#system/discord/DiscordWebhook.ts";
import { ensureBackupAlert } from "#system/MasterKey.ts";
import { MetricsLoop } from "#system/MetricsLoop.ts";
import * as NodeBuild from "#system/NodeBuild.ts";
import { NodeProbe } from "#system/NodeProbe.ts";
import * as NodeRetention from "#system/NodeRetention.ts";
import * as SelfUpdate from "#system/SelfUpdate.ts";
import { SystemBackups } from "#system/SystemBackups.ts";
import * as SystemLayer from "#system/SystemLayer.ts";
import * as UpdateRecord from "#system/UpdateRecord.ts";
import * as ConsoleAttach from "#units/ConsoleAttach.ts";
import { EngineWatcher } from "#units/EngineWatcher.ts";
import * as RunLines from "#units/RunLines.ts";
import * as UnitChanges from "#units/UnitChanges.ts";
import type * as UnitProbes from "#units/UnitProbes.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";
import * as UnitsLayer from "#units/UnitsLayer.ts";
import * as VolumeMounters from "#units/VolumeMounters.ts";
import * as VolumeWatch from "#units/VolumeWatch.ts";

import * as StepRegistry from "./StepRegistry.ts";

export interface NodeOptions {
  readonly volumesDir: string;
  readonly managedDir: string;
  readonly backupsDir: string;
  readonly consoleDir: string;
  /** Where the output of builds goes for log shippers, if it goes anywhere. */
  readonly engineDir?: string | undefined;
  /** Pinned alloco image used by contained archive workers, recipe install steps, and build git fetches. */
  readonly workerImage: string;
  /** The private `/16` new projects' subnets come from (`ALLOCO_ADDRESS_POOL`). */
  readonly addressPool?: AddressPool.Pool | undefined;
  readonly passwordHash?: Credentials.PasswordHash | undefined;
  /** Port alloco listens on; excluded from organisation port ranges. */
  readonly allocoPort?: number | undefined;
  readonly gatewayPorts?: GatewayPorts.GatewayPorts | undefined;
  readonly systemBackupsDir?: string | undefined;
  readonly gateway?: Omit<CaddyContainerOptions.Options, "gatewayPorts"> | undefined;
  readonly dataDir?: string | undefined;
  readonly logDir?: string | undefined;
  readonly imageDigest?: string | undefined;
  readonly metrics?: UnitsLayer.Options["metrics"] | undefined;
  /** Release feed and data directory for one-click updates from Node › System. */
  readonly update?: SelfUpdate.Options | undefined;
}

export const buildDomain = <EA, EE, ER, HA, GA, GE, GR, BR, SR, DR>(
  node: NodeOptions,
  platform: {
    readonly engine: Layer.Layer<EA | Engine | WorkerRunner, EE, ER>;
    readonly host: Layer.Layer<HA | Host>;
    readonly gateway: Layer.Layer<GA, GE, GR>;
    readonly httpClient: Layer.Layer<HttpClient.HttpClient>;
    /** Cloudflare's DNS API: what integrations check tokens against and provisioning writes to. */
    readonly cloudflareDns: Layer.Layer<CloudflareDns>;
    readonly buildKit: Layer.Layer<BuildKit, never, BR>;
    /** Starts the updater container beside the node. */
    readonly selfContainers: Layer.Layer<SelfContainers, never, SR>;
    /** Reaches the release feed on the public internet. */
    readonly releases: Layer.Layer<HttpClient.HttpClient>;
    /** Discord's webhooks, where organisations get their problems. */
    readonly discord: Layer.Layer<Discord, never, DR>;
    /** How readiness checks ask a server on its bridge; the node's own sockets unless given. */
    readonly probe?: UnitProbes.Probe;
  },
) => {
  const lifecycle = {
    volumesDir: node.volumesDir,
    backupsDir: node.backupsDir,
    gatewayPorts: node.gatewayPorts,
    managedDir: node.managedDir,
    workerImage: node.workerImage,
    probe: platform.probe,
    ...(node.metrics === undefined ? {} : { metrics: node.metrics }),
  };
  const services = Layer.mergeAll(
    UnitsLayer.top(lifecycle),
    UnitFiles.layer({
      volumesDir: node.volumesDir,
      workerImage: node.workerImage,
    }),
    Backups.layer({
      workerImage: node.workerImage,
      backupsDir: node.backupsDir,
      volumesDir: node.volumesDir,
    }),
    ConsoleAttach.layer,
    RunLines.layer,
    UnitChanges.layer({ workerImage: node.workerImage, volumesDir: node.volumesDir }),
  );
  const steps = Layer.mergeAll(
    BackupSteps.layer({
      volumesDir: node.volumesDir,
      backupsDir: node.backupsDir,
    }),
    Layer.unwrap(
      Effect.map(NodeProbe, ({ runSystem }) =>
        BuildSteps.layer({
          workerImage: node.workerImage,
          checkHealth: Effect.catch(Effect.asVoid(runSystem), (error) =>
            Effect.logWarning("node health kept its old sizes", error),
          ),
        }),
      ),
    ),
  );
  const dataDir = node.dataDir;
  /** An update or restart not settled yet, which scheduled backups wait out. */
  const unsettled = Effect.map(Host, (host) =>
    dataDir === undefined
      ? undefined
      : Effect.provideService(UpdateRecord.unsettled(dataDir), Host, host),
  );
  const system = Layer.merge(
    Layer.unwrap(
      Effect.map(unsettled, (held) =>
        SystemLayer.layer({
          backups: {
            dir: node.systemBackupsDir ?? `${node.backupsDir}/system`,
            held,
          },
          gateway:
            node.gateway === undefined
              ? undefined
              : { ...node.gateway, gatewayPorts: node.gatewayPorts },
          logs: { dir: node.logDir },
        }),
      ),
    ),
    SelfUpdate.layer(node.update).pipe(
      Layer.provide(platform.selfContainers),
      Layer.provide(platform.releases),
    ),
  );
  const scheduler = Layer.unwrap(
    Effect.gen(function* () {
      const reconciler = yield* UnitReconciler;
      const watcher = yield* EngineWatcher;
      return BackupScheduler.layer({
        starting: reconciler.startsPending,
        held: yield* unsettled,
        engineReady: Effect.map(watcher.status, (status) => status === "ready"),
      });
    }),
  );
  const retention = NodeRetention.layer({ volumesDir: node.volumesDir });
  const discord = DiscordDelivery.layer.pipe(Layer.provide(platform.discord));
  return Layer.mergeAll(scheduler, retention, discord).pipe(
    Layer.provideMerge(services),
    // Placed below EngineWatcher and above OperationRunner.
    Layer.provideMerge(Builds.layer),
    Layer.provideMerge(system),
    Layer.provideMerge(StepRegistry.layer),
    Layer.provideMerge(steps),
    Layer.provideMerge(BuildLogs.layer),
    Layer.provideMerge(
      node.engineDir === undefined ? BuildOutput.layerNone : BuildOutput.layer(node.engineDir),
    ),
    Layer.provideMerge(UnitsLayer.core(lifecycle)),
    Layer.provideMerge(ConsoleBroker.layer({ consoleDir: node.consoleDir })),
    Layer.provideMerge(
      StorageLayer.layer({
        volumesDir: node.volumesDir,
        managedDir: node.managedDir,
      }),
    ),
    Layer.provideMerge(BackupStore.layer.pipe(Layer.provide(platform.httpClient))),
    Layer.provideMerge(platform.gateway),
    Layer.provideMerge(Layer.merge(RouteSignal.layer, platform.cloudflareDns)),
    Layer.provideMerge(Layer.unwrap(Effect.map(Host, (host) => HostPorts.layer(host.portsInUse)))),
    Layer.provideMerge(ProjectNetworks.layer),
    Layer.provideMerge(
      AccessLayer.layer({
        passwordHash: node.passwordHash,
        allocoPort: node.allocoPort,
        gatewayPorts: GatewayPorts.listOf(node.gatewayPorts ?? GatewayPorts.DEFAULT),
      }),
    ),
    // Placed below NodeProbe so its builder check probes BuildKit.
    Layer.provideMerge(
      Layer.merge(
        platform.buildKit,
        BuildDisks.layer({
          volumesDir: node.volumesDir,
        }),
      ),
    ),
    // One guard: NodeProbe settles it for volumes' and builds' quotas alike.
    Layer.provideMerge(Layer.merge(QuotaGuard.layer, platform.engine)),
    Layer.provideMerge(platform.host),
    Layer.provideMerge(
      Layer.merge(
        NodeBuild.layer({ imageDigest: node.imageDigest }),
        Layer.succeed(AddressPool.AddressPool, node.addressPool ?? AddressPool.DEFAULT),
      ),
    ),
  );
};

/**
 * The MCP tools at `/api/mcp`, the same as `alloco mcp` serves on stdio. They call the node on
 * loopback with each request's own bearer, through every check `/api` makes of any client.
 */
const mcpRoute = (options: Security.Options) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const http = yield* McpHttp.client(options.port);
      const origin = yield* McpHttp.originOf(options.origins);
      const maxSessions = yield* McpHttp.MaxSessions;
      return McpServer.http({ http, origin, path: McpHttp.PATH, maxSessions }).pipe(
        Layer.provide(McpHttp.guard),
      );
    }),
  ).pipe(Layer.provide(Layer.fresh(Client.layer)));

export const buildRouter = (options: Security.Options, panel?: PanelAssets.Options) =>
  Layer.merge(Router.layer(options, panel), mcpRoute(options));

const DNS_CHECK_EVERY = Duration.minutes(1);

const dnsChecks = Effect.gen(function* () {
  const domains = yield* Domains;
  yield* domains.checkWaiting.pipe(
    Effect.catchCause((cause) => Effect.logWarning("domain DNS check failed", cause)),
    Effect.andThen(Effect.sleep(DNS_CHECK_EVERY)),
    Loops.forever,
    Background.forkScoped,
  );
});

const tokenWarnings = TokenExpiry.pass.pipe(
  Effect.catchCause((cause) => Effect.logWarning("token expiry pass failed", cause)),
  Effect.andThen(Effect.sleep(Duration.minutes(10))),
  Loops.forever,
  Background.forkScoped,
);

const RESUME_EVERY = Duration.minutes(1);

/** Periodically adopts operations left running after a driver defect while the engine is ready. */
const resumeOperations = Effect.gen(function* () {
  const operationRunner = yield* OperationRunner;
  const watcher = yield* EngineWatcher;
  const pass = Effect.gen(function* () {
    if ((yield* watcher.status) !== "ready") return;
    yield* operationRunner.resumeAll;
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("operation resume pass failed", cause)));
  yield* Effect.sleep(RESUME_EVERY).pipe(
    Effect.andThen(pass),
    Loops.forever,
    Background.forkScoped,
  );
});

const gatewayContainer = Effect.flatMap(
  CaddyContainer,
  (caddyContainer) => caddyContainer.keepRunning,
);

/**
 * Hydrates runtime state from SQLite before serving requests, then forks background loops so the
 * API stays available while containerd is offline. Closing the layer scope interrupts all loops.
 */
export const background = Layer.effectDiscard(
  Effect.gen(function* () {
    const reconciler = yield* UnitReconciler;
    const watcher = yield* EngineWatcher;
    const metrics = yield* MetricsLoop;
    const scheduler = yield* BackupScheduler.BackupScheduler;
    const systemBackups = yield* SystemBackups;
    yield* ensureBackupAlert;
    yield* VolumeMounters.thawInterrupted;
    yield* reconciler.boot;
    yield* watcher.start;
    yield* metrics.start;
    yield* scheduler.start;
    yield* VolumeWatch.start;
    yield* systemBackups.schedule;
    yield* (yield* NodeRetention.NodeRetention).start;
    yield* (yield* DiscordDelivery.DiscordDelivery).start;
    yield* dnsChecks;
    yield* tokenWarnings;
    yield* resumeOperations;
    yield* gatewayContainer;
  }),
);
