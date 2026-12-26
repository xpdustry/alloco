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
import type * as Credentials from "#access/CredentialSecrets.ts";
import type * as Security from "#api/HttpSecurity.ts";
import * as McpHttp from "#api/McpHttp.ts";
import type * as PanelAssets from "#api/PanelAssets.ts";
import * as Router from "#api/Router.ts";
import * as BackupPolicies from "#backups/BackupPolicies.ts";
import * as BackupScheduler from "#backups/BackupScheduler.ts";
import * as Backups from "#backups/BackupService.ts";
import * as BackupSteps from "#backups/BackupSteps.ts";
import * as BackupStore from "#backups/store/BackupStore.ts";
import * as S3Reach from "#backups/store/S3Reach.ts";
import * as BuildDisks from "#builds/BuildDisks.ts";
import type { BuildKit } from "#builds/BuildKit.ts";
import * as BuildLogs from "#builds/BuildLogs.ts";
import * as Builds from "#builds/BuildService.ts";
import * as BuildSteps from "#builds/BuildSteps.ts";
import * as RegistryAuths from "#builds/RegistryAuths.ts";
import * as AddressPool from "#catalog/AddressPool.ts";
import * as CatalogLayer from "#catalog/CatalogLayer.ts";
import * as HostPorts from "#catalog/HostPorts.ts";
import { CaddyContainer } from "#domains/CaddyContainer.ts";
import type * as CaddyContainerOptions from "#domains/CaddyContainer.ts";
import type { CloudflareDns } from "#domains/CloudflareDns.ts";
import { Domains } from "#domains/DomainService.ts";
import * as GatewayPorts from "#domains/GatewayPorts.ts";
import * as ModSources from "#mods/ModSources.ts";
import * as Mods from "#mods/ModsService.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TokenExpiry from "#ops/TokenExpiry.ts";
import * as RecipeSteps from "#recipes/RecipeSteps.ts";
import * as StorageLayer from "#storage/StorageLayer.ts";
import * as Files from "#storage/UnitFilesService.ts";
import * as DiscordDelivery from "#system/discord/DiscordDelivery.ts";
import type { Discord } from "#system/discord/DiscordWebhook.ts";
import * as Retention from "#system/HistoryRetention.ts";
import { MetricsLoop } from "#system/MetricsLoop.ts";
import * as NodeBuild from "#system/NodeBuild.ts";
import { NodeProbe } from "#system/NodeProbe.ts";
import * as NodeSettings from "#system/NodeSettings.ts";
import * as SelfUpdate from "#system/SelfUpdate.ts";
import { SystemBackups } from "#system/SystemBackups.ts";
import * as SystemLayer from "#system/SystemLayer.ts";
import * as UpdateRecord from "#system/UpdateRecord.ts";
import * as ConsoleAttach from "#units/ConsoleAttach.ts";
import { EngineWatcher } from "#units/EngineWatcher.ts";
import * as ProjectBridges from "#units/ProjectBridges.ts";
import * as RunLines from "#units/RunLines.ts";
import * as UnitChanges from "#units/UnitChanges.ts";
import * as UnitContainers from "#units/UnitContainers.ts";
import type * as UnitProbes from "#units/UnitProbes.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";
import * as UnitsLayer from "#units/UnitsLayer.ts";
import * as UnitSteps from "#units/UnitSteps.ts";
import * as VolumeMounters from "#units/VolumeMounters.ts";
import * as VolumeWatch from "#units/VolumeWatch.ts";

import * as StepRegistry from "./StepRegistry.ts";

export interface NodeOptions {
  readonly volumesDir: string;
  readonly managedDir: string;
  readonly backupsDir: string;
  readonly consoleDir: string;
  /** Where build output goes for log shippers. Without it, only the panel, CLI and MCP have it. */
  readonly engineDir?: string;
  /** Pinned alloco image used by contained archive workers, recipe install steps, and build git fetches. */
  readonly workerImage: string;
  readonly s3LoopbackOrigins?: ReadonlyArray<string> | undefined;
  /** The private `/16` new projects' subnets come from (`ALLOCO_ADDRESS_POOL`). */
  readonly addressPool?: AddressPool.Pool | undefined;
  /** Every CIDR a project bridge may use, walled off from backup destinations. */
  readonly projectNetworks?: ReadonlyArray<string> | undefined;
  readonly passwordHash?: Credentials.PasswordHash | undefined;
  /** Port alloco listens on; excluded from organisation port ranges. */
  readonly allocoPort?: number | undefined;
  readonly gatewayPorts?: GatewayPorts.GatewayPorts | undefined;
  readonly systemBackupsDir?: string | undefined;
  readonly keepSystemBackups?: number | Effect.Effect<number> | undefined;
  readonly gateway?: Omit<CaddyContainerOptions.Options, "gatewayPorts"> | undefined;
  /** Directory holding `update.json`; scheduled backups pause while an update is unsettled. */
  readonly dataDir?: string | undefined;
  readonly logDir?: string | undefined;
  readonly imageDigest?: string | undefined;
  readonly metrics?: UnitsLayer.Options["metrics"] | undefined;
  /** Release feed and data directory for one-click updates from Node › System. */
  readonly update?: SelfUpdate.Options | undefined;
}

export const buildDomain = <
  EA,
  EE,
  ER,
  HA,
  HE,
  HR,
  GA,
  GE,
  GR,
  CE,
  CR,
  BE,
  BR,
  DE,
  DR,
  SE,
  SR,
  RE,
  RR,
  WE,
  WR,
  ME,
  MR,
>(
  node: NodeOptions,
  platform: {
    readonly engine: Layer.Layer<EA | Engine | WorkerRunner, EE, ER>;
    readonly host: Layer.Layer<HA | Host, HE, HR>;
    readonly gateway: Layer.Layer<GA, GE, GR>;
    readonly httpClient: Layer.Layer<HttpClient.HttpClient, CE, CR>;
    /** Cloudflare's DNS API: what integrations check tokens against and provisioning writes to. */
    readonly cloudflareDns: Layer.Layer<CloudflareDns, DE, DR>;
    readonly buildKit: Layer.Layer<BuildKit, BE, BR>;
    /** Starts the updater container beside the node. */
    readonly selfContainers: Layer.Layer<SelfContainers, SE, SR>;
    /** Reaches the release feed on the public internet. */
    readonly releases: Layer.Layer<HttpClient.HttpClient, RE, RR>;
    /** Discord's webhooks, where organisations get their problems. */
    readonly discord: Layer.Layer<Discord, WE, WR>;
    /** Reaches GitHub, where mods and plugins come from. */
    readonly modSources: Layer.Layer<HttpClient.HttpClient, ME, MR>;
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
    Files.layer({
      volumesDir: node.volumesDir,
      workerImage: node.workerImage,
    }),
    Backups.layer({
      workerImage: node.workerImage,
      backupsDir: node.backupsDir,
      volumesDir: node.volumesDir,
    }),
    BackupPolicies.layer,
    ConsoleAttach.layer,
    RunLines.layer,
    UnitChanges.layer({ workerImage: node.workerImage, volumesDir: node.volumesDir }),
  );
  const steps = Layer.mergeAll(
    BackupSteps.layer({
      volumesDir: node.volumesDir,
      backupsDir: node.backupsDir,
    }),
    RecipeSteps.layer,
    UnitSteps.layer,
    Layer.unwrap(
      Effect.map(NodeProbe, ({ runSystem }) =>
        BuildSteps.layer({
          workerImage: node.workerImage,
          checkHealth: Effect.catch(Effect.asVoid(runSystem), (error) =>
            Effect.logWarning("node health kept its old sizes", error),
          ),
        }),
      ),
    ).pipe(Layer.provide(RegistryAuths.layer)),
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
            keepScheduled: node.keepSystemBackups,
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
  const retention = Retention.layer({ volumesDir: node.volumesDir });
  const discord = DiscordDelivery.layer.pipe(Layer.provide(platform.discord));
  const mods = Mods.layer.pipe(
    Layer.provide(ModSources.layer.pipe(Layer.provide(platform.modSources))),
  );
  return Layer.mergeAll(
    scheduler,
    VolumeWatch.layer,
    TokenExpiry.layer,
    retention,
    discord,
    mods,
  ).pipe(
    Layer.provideMerge(services),
    // Placed below EngineWatcher and above OperationRunner.
    Layer.provideMerge(Builds.layer),
    Layer.provideMerge(system),
    Layer.provideMerge(StepRegistry.layer),
    Layer.provideMerge(steps),
    Layer.provideMerge(UnitContainers.layer),
    Layer.provideMerge(
      Layer.merge(
        BuildLogs.layer,
        node.engineDir === undefined
          ? BuildOutput.layerNone
          : BuildOutput.layer({ engineDir: node.engineDir }),
      ),
    ),
    Layer.provideMerge(UnitsLayer.core(lifecycle)),
    Layer.provideMerge(ConsoleBroker.layer({ consoleDir: node.consoleDir })),
    Layer.provideMerge(
      StorageLayer.layer({
        volumesDir: node.volumesDir,
        managedDir: node.managedDir,
      }),
    ),
    Layer.provideMerge(
      BackupStore.layerWith(
        undefined,
        S3Reach.make(node.s3LoopbackOrigins ?? [], node.projectNetworks ?? []),
      ).pipe(Layer.provide(platform.httpClient)),
    ),
    Layer.provideMerge(platform.gateway),
    Layer.provideMerge(CatalogLayer.layer.pipe(Layer.provideMerge(platform.cloudflareDns))),
    Layer.provideMerge(Layer.unwrap(Effect.map(Host, (host) => HostPorts.layer(host.portsInUse)))),
    Layer.provideMerge(ProjectBridges.layer),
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
 * The MCP tools at `/v1/mcp`, the same as `alloco mcp` serves on stdio. They call the node on
 * loopback with each request's own bearer, through every check `/v1` makes of any client.
 */
const mcpRoute = (options: Security.Options) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const api = yield* McpHttp.client(options.port);
      const origin = yield* McpHttp.originOf(options.origins);
      const maxSessions = yield* McpHttp.MaxSessions;
      return McpServer.http({ api, origin, path: McpHttp.PATH, maxSessions }).pipe(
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
    yield* VolumeMounters.thawInterrupted;
    yield* reconciler.boot;
    yield* watcher.start;
    yield* metrics.start;
    yield* scheduler.start;
    yield* (yield* VolumeWatch.VolumeWatch).start;
    yield* (yield* TokenExpiry.TokenExpiry).start;
    yield* systemBackups.schedule;
    yield* (yield* Retention.Retention).start;
    yield* (yield* DiscordDelivery.DiscordDelivery).start;
    yield* dnsChecks;
    yield* resumeOperations;
    yield* gatewayContainer;
    yield* NodeSettings.recordApplied;
  }),
);
