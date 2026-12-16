import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import * as AccessLayer from "#access/AccessLayer.ts";
import type * as Credentials from "#access/Credentials.ts";
import * as McpHttp from "#api/McpHttp.ts";
import type * as PanelAssets from "#api/PanelAssets.ts";
import * as Router from "#api/Router.ts";
import type * as Security from "#api/Security.ts";
import * as BackupStore from "#backup-store/BackupStore.ts";
import * as S3Reach from "#backup-store/S3Reach.ts";
import * as BuildDisks from "#builds/BuildDisks.ts";
import type { BuildKit } from "#builds/BuildKit.ts";
import * as BuildLogs from "#builds/BuildLogs.ts";
import * as Builds from "#builds/Builds.ts";
import * as BuildSteps from "#builds/BuildSteps.ts";
import * as RegistryAuths from "#builds/RegistryAuths.ts";
import * as AddressPool from "#catalog/AddressPool.ts";
import * as CatalogLayer from "#catalog/CatalogLayer.ts";
import { Domains } from "#catalog/Domains.ts";
import * as HostPorts from "#catalog/HostPorts.ts";
import * as ConsoleBroker from "#console/ConsoleBroker.ts";
import * as DiscordDelivery from "#discord/Delivery.ts";
import type { Discord } from "#discord/Webhook.ts";
import type { Engine } from "#engine/Engine.ts";
import type { SelfContainers } from "#engine/SelfContainers.ts";
import { CaddyContainer } from "#gateway/CaddyContainer.ts";
import type * as CaddyContainerOptions from "#gateway/CaddyContainer.ts";
import type { CloudflareDns } from "#gateway/CloudflareDns.ts";
import { Host } from "#host/Host.ts";
import * as QuotaGuard from "#host/QuotaGuard.ts";
import * as BackupPolicies from "#lifecycle/BackupPolicies.ts";
import * as Backups from "#lifecycle/Backups.ts";
import * as BackupScheduler from "#lifecycle/BackupScheduler.ts";
import * as BackupSteps from "#lifecycle/BackupSteps.ts";
import * as ConsoleAttach from "#lifecycle/ConsoleAttach.ts";
import { EngineWatcher } from "#lifecycle/EngineWatcher.ts";
import * as LifecycleLayer from "#lifecycle/LifecycleLayer.ts";
import { MetricsLoop } from "#lifecycle/MetricsLoop.ts";
import * as RecipeSteps from "#lifecycle/RecipeSteps.ts";
import * as RunLines from "#lifecycle/RunLines.ts";
import * as UnitChanges from "#lifecycle/UnitChanges.ts";
import * as UnitContainers from "#lifecycle/UnitContainers.ts";
import type * as UnitProbes from "#lifecycle/UnitProbes.ts";
import { UnitReconciler } from "#lifecycle/UnitReconciler.ts";
import * as UnitSteps from "#lifecycle/UnitSteps.ts";
import * as McpServer from "#mcp/Server.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as Files from "#storage/Files.ts";
import * as StorageLayer from "#storage/StorageLayer.ts";
import type * as LoginThrottle from "#system/LoginThrottle.ts";
import * as NodeBuild from "#system/NodeBuild.ts";
import * as NodeSettings from "#system/NodeSettings.ts";
import * as Retention from "#system/Retention.ts";
import * as SelfUpdate from "#system/SelfUpdate.ts";
import { SystemBackups } from "#system/SystemBackups.ts";
import * as SystemLayer from "#system/SystemLayer.ts";
import * as UpdateRecord from "#system/UpdateRecord.ts";
import type { WorkerRunner } from "#worker/WorkerRunner.ts";

import { convertLegacyFingerprints } from "./LegacyConversion.ts";
import * as ProjectBridges from "./ProjectBridges.ts";
import * as AppSteps from "./Steps.ts";

export interface NodeOptions {
  readonly volumesDir: string;
  readonly managedDir: string;
  readonly cgroupRoot: string;
  readonly usernsRemapOffset: number;
  readonly backupsDir: string;
  readonly consoleDir: string;
  /** Pinned alloco image used by contained archive workers, recipe install steps, and build git fetches. */
  readonly workerImage: string;
  readonly s3LoopbackOrigins?: ReadonlyArray<string> | undefined;
  /** The private `/16` new projects' subnets come from (`ALLOCO_ADDRESS_POOL`). */
  readonly addressPool?: AddressPool.Pool | undefined;
  /** Every CIDR a project bridge may use, walled off from backup destinations. */
  readonly projectNetworks?: ReadonlyArray<string> | undefined;
  /** Reads the host's Docker bridge subnets, walled off from backup destinations. */
  readonly dockerBridges?: S3Reach.Bridges | undefined;
  readonly passwordHash?: Credentials.PasswordHash | undefined;
  /** Port alloco listens on; excluded from organisation port ranges. */
  readonly allocoPort?: number | undefined;
  readonly systemBackupsDir?: string | undefined;
  readonly keepSystemBackups?: number | Effect.Effect<number> | undefined;
  readonly gateway?: CaddyContainerOptions.Options | undefined;
  readonly loginThrottle?: LoginThrottle.Options | undefined;
  /** Directory holding `update.json`; scheduled backups pause while an update is unsettled. */
  readonly dataDir?: string | undefined;
  readonly logDir?: string | undefined;
  readonly imageDigest?: string | undefined;
  readonly metrics?: LifecycleLayer.Options["metrics"] | undefined;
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
    /** The node's own Docker, which starts the updater container beside the node. */
    readonly selfContainers: Layer.Layer<SelfContainers, SE, SR>;
    /** Reaches the release feed on the public internet. */
    readonly releases: Layer.Layer<HttpClient.HttpClient, RE, RR>;
    /** Discord's webhooks, where organisations get their problems. */
    readonly discord: Layer.Layer<Discord, WE, WR>;
    /** How readiness checks ask a server on its bridge; the node's own sockets unless given. */
    readonly probe?: UnitProbes.Probe;
  },
) => {
  const lifecycle = {
    volumesDir: node.volumesDir,
    managedDir: node.managedDir,
    cgroupRoot: node.cgroupRoot,
    usernsRemapOffset: node.usernsRemapOffset,
    workerImage: node.workerImage,
    probe: platform.probe,
    ...(node.metrics === undefined ? {} : { metrics: node.metrics }),
  };
  const services = Layer.mergeAll(
    LifecycleLayer.top(lifecycle),
    Files.layer({
      volumesDir: node.volumesDir,
      usernsRemapOffset: node.usernsRemapOffset,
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
      usernsRemapOffset: node.usernsRemapOffset,
    }),
    RecipeSteps.layer,
    UnitSteps.layer,
    BuildSteps.layer({
      workerImage: node.workerImage,
    }).pipe(Layer.provide(RegistryAuths.layer)),
  );
  const system = Layer.merge(
    SystemLayer.layer({
      backups: {
        dir: node.systemBackupsDir ?? `${node.backupsDir}/system`,
        keepScheduled: node.keepSystemBackups,
      },
      gateway: node.gateway,
      loginThrottle: node.loginThrottle,
      logs: { dir: node.logDir },
    }),
    SelfUpdate.layer(node.update).pipe(
      Layer.provide(platform.selfContainers),
      Layer.provide(platform.releases),
    ),
  );
  const dataDir = node.dataDir;
  const scheduler = Layer.unwrap(
    Effect.gen(function* () {
      const host = yield* Host;
      const reconciler = yield* UnitReconciler;
      return BackupScheduler.layer({
        starting: reconciler.startsPending,
        held:
          dataDir === undefined
            ? undefined
            : Effect.provideService(UpdateRecord.unsettled(dataDir), Host, host),
      });
    }),
  );
  const retention = Retention.layer({ volumesDir: node.volumesDir });
  const discord = DiscordDelivery.layer.pipe(Layer.provide(platform.discord));
  return Layer.mergeAll(scheduler, retention, discord).pipe(
    Layer.provideMerge(services),
    // Placed below EngineWatcher and above OperationRunner.
    Layer.provideMerge(Builds.layer),
    Layer.provideMerge(system),
    Layer.provideMerge(AppSteps.layer),
    Layer.provideMerge(steps),
    Layer.provideMerge(UnitContainers.layer),
    Layer.provideMerge(BuildLogs.layer),
    Layer.provideMerge(LifecycleLayer.core(lifecycle)),
    Layer.provideMerge(ConsoleBroker.layer({ consoleDir: node.consoleDir })),
    Layer.provideMerge(
      StorageLayer.layer({
        volumesDir: node.volumesDir,
        managedDir: node.managedDir,
        usernsRemapOffset: node.usernsRemapOffset,
      }),
    ),
    Layer.provideMerge(
      BackupStore.layerWith(
        undefined,
        S3Reach.make(node.s3LoopbackOrigins ?? [], node.projectNetworks ?? [], node.dockerBridges),
      ).pipe(Layer.provide(platform.httpClient)),
    ),
    Layer.provideMerge(platform.gateway),
    Layer.provideMerge(CatalogLayer.layer.pipe(Layer.provideMerge(platform.cloudflareDns))),
    Layer.provideMerge(Layer.unwrap(Effect.map(Host, (host) => HostPorts.layer(host.portsInUse)))),
    Layer.provideMerge(ProjectBridges.layer),
    Layer.provideMerge(
      AccessLayer.layer({ passwordHash: node.passwordHash, allocoPort: node.allocoPort }),
    ),
    // Placed below NodeProbe so its builder check probes BuildKit.
    Layer.provideMerge(
      Layer.merge(
        platform.buildKit,
        BuildDisks.layer({
          volumesDir: node.volumesDir,
          usernsRemapOffset: node.usernsRemapOffset,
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
  ).pipe(Layer.provide(Layer.fresh(NodeHttpClient.layerNodeHttp)));

export const buildRouter = (options: Security.Options, panel?: PanelAssets.Options) =>
  Layer.merge(Router.layer(options, panel), mcpRoute(options));

const DNS_CHECK_EVERY = Duration.minutes(1);

const dnsChecks = Effect.gen(function* () {
  const domains = yield* Domains;
  yield* domains.checkWaiting.pipe(
    Effect.catchCause((cause) => Effect.logWarning("domain DNS check failed", cause)),
    Effect.andThen(Effect.sleep(DNS_CHECK_EVERY)),
    Effect.forever,
    Effect.forkScoped,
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
  yield* Effect.sleep(RESUME_EVERY).pipe(Effect.andThen(pass), Effect.forever, Effect.forkScoped);
});

const gatewayContainer = Effect.flatMap(
  CaddyContainer,
  (caddyContainer) => caddyContainer.keepRunning,
);

const APPLIED_LOOK_EVERY = Duration.seconds(2);

/**
 * Records what this boot runs with once the gateway runs to its spec. A gateway that never takes
 * the new limits leaves the record at what last worked, which a rollback then boots with.
 */
const recordApplied = Effect.gen(function* () {
  const caddyContainer = yield* CaddyContainer;
  const settings = yield* NodeSettings.NodeSettings;
  yield* caddyContainer.current.pipe(
    Effect.repeat({
      until: (current) => current,
      schedule: Schedule.spaced(APPLIED_LOOK_EVERY),
    }),
    Effect.andThen(settings.markApplied),
    Effect.forkScoped,
  );
});

/**
 * Hydrates runtime state from SQLite before serving requests, then forks background loops so the
 * API stays available while Docker is offline. Closing the layer scope interrupts all loops.
 */
export const background = Layer.effectDiscard(
  Effect.gen(function* () {
    const reconciler = yield* UnitReconciler;
    const watcher = yield* EngineWatcher;
    const metrics = yield* MetricsLoop;
    const scheduler = yield* BackupScheduler.BackupScheduler;
    const systemBackups = yield* SystemBackups;
    yield* convertLegacyFingerprints;
    yield* reconciler.boot;
    yield* watcher.start;
    yield* metrics.start;
    yield* (yield* Backups.Backups).dropUnfinishedUploads;
    yield* scheduler.start;
    yield* systemBackups.schedule;
    yield* (yield* Retention.Retention).start;
    yield* (yield* DiscordDelivery.DiscordDelivery).start;
    yield* dnsChecks;
    yield* resumeOperations;
    yield* gatewayContainer;
    yield* recordApplied;
  }),
);
