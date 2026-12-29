import * as NodeOS from "node:os";
import * as NodeURL from "node:url";

import { VERSION } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import * as LiveLevel from "@alloco/core/observability/LiveLevel.ts";
import * as Logger from "@alloco/core/observability/Logger.ts";
import * as Telemetry from "@alloco/core/observability/Telemetry.ts";
import { Settings } from "@alloco/runtime/engine/EngineSettings.ts";
import * as SelfContainers from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import * as HostLayer from "@alloco/runtime/host/Host.ts";
import * as LogFile from "@alloco/runtime/host/LogFile.ts";
import * as WorkerRunner from "@alloco/runtime/worker/WorkerRunner.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import * as Router from "#api/Router.ts";
import * as WebSocketTransport from "#api/WebSocketTransport.ts";
import * as S3Reach from "#backups/store/S3Reach.ts";
import * as BuildKit from "#builds/BuildKit.ts";
import * as AddressPool from "#catalog/AddressPool.ts";
import * as UnitSecrets from "#catalog/UnitSecrets.ts";
import * as Caddy from "#domains/Caddy.ts";
import * as GatewayConfigRender from "#domains/CaddyConfig.ts";
import * as CaddyContainer from "#domains/CaddyContainer.ts";
import * as CloudflareDns from "#domains/CloudflareDns.ts";
import * as CloudflareIps from "#domains/CloudflareIps.ts";
import * as DnsCheck from "#domains/DnsCheck.ts";
import * as DomainsLayer from "#domains/DomainsLayer.ts";
import * as GatewayPorts from "#domains/GatewayPorts.ts";
import * as NodeIdentity from "#domains/NodeIdentity.ts";
import * as Commit from "#store/Commit.ts";
import * as KeyRing from "#store/KeyRing.ts";
import * as ReadDb from "#store/ReadDb.ts";
import * as Secrets from "#store/Secrets.ts";
import * as WriteDb from "#store/WriteDb.ts";
import * as BootGuard from "#system/BootGuard.ts";
import * as BootstrapCode from "#system/BootstrapCode.ts";
import * as DiscordWebhook from "#system/discord/DiscordWebhook.ts";
import * as NodeEngine from "#system/NodeEngine.ts";
import * as NodeSettings from "#system/NodeSettings.ts";
import * as UpdateRecord from "#system/UpdateRecord.ts";

import * as Assembly from "./Assembly.ts";
import * as BuiltinRecipes from "./BuiltinRecipes.ts";
import * as NodeSelfLive from "./NodeSelfLive.ts";

const listed = (name: string) =>
  Config.String(name).pipe(
    Config.withDefault(""),
    Config.map((value) => Arr.filter(Arr.map(Str.split(value, ","), Str.trim), Str.isNonEmpty)),
  );

const orElse = (name: string, fallback: string) =>
  Config.String(name).pipe(Config.withDefault(fallback));

const optional = (name: string) =>
  Config.option(Config.NonEmptyString(name)).pipe(Config.map(Option.getOrUndefined));

const DataDir = orElse("ALLOCO_DATA_DIR", ".alloco-data");
const NodeContainer = optional("ALLOCO_NODE_CONTAINER");

const Env = Config.all({
  dataDir: DataDir,
  nodeContainer: NodeContainer,
  origins: listed("ALLOCO_ORIGINS").pipe(Config.map(Arr.map((origin) => new URL(origin)))),
  panelPort: GatewayPorts.panelPort,
  panelDir: orElse(
    "ALLOCO_PANEL_DIR",
    NodeURL.fileURLToPath(new URL("../../../panel/dist", import.meta.url)),
  ),
  recipesDir: orElse("ALLOCO_RECIPES_DIR", BuiltinRecipes.DEFAULT_DIR),
  volumesDir: orElse("ALLOCO_VOLUMES_DIR", "/srv/alloco/volumes"),
  backupsDir: orElse("ALLOCO_BACKUPS_DIR", "/srv/alloco/backups"),
  systemBackupsDir: optional("ALLOCO_SYSTEM_BACKUPS_DIR"),
  engine: Settings,
  workerImage: Config.NonEmptyString("ALLOCO_IMAGE"),
  imageDigest: optional("ALLOCO_IMAGE_DIGEST"),
  builderImage: optional("ALLOCO_BUILDER_IMAGE"),
  updateId: optional("ALLOCO_UPDATE_ID"),
  manifestUrl: optional("ALLOCO_UPDATE_MANIFEST_URL"),
  s3LoopbackOrigins: listed("ALLOCO_S3_LOOPBACK_ORIGINS").pipe(
    Config.map((origins) => [...S3Reach.originsOf(origins)]),
  ),
  addressPool: orElse("ALLOCO_ADDRESS_POOL", AddressPool.format(AddressPool.DEFAULT)).pipe(
    Config.mapEffect((text) =>
      Effect.mapError(
        Effect.fromResult(AddressPool.parse(text)),
        (reason) =>
          new Config.ConfigError(
            new ConfigProvider.SourceError({ message: `ALLOCO_ADDRESS_POOL: ${reason}` }),
          ),
      ),
    ),
  ),
  nodeAddresses: listed("ALLOCO_NODE_ADDRESSES"),
  gatewayPorts: GatewayPorts.config,
  gatewayImage: optional("ALLOCO_GATEWAY_IMAGE"),
  gatewayLogDir: Config.NonEmptyString("ALLOCO_GATEWAY_LOG_DIR").pipe(
    Config.withDefault(GatewayConfigRender.LOG_DIR),
  ),
});

const Files = Layer.merge(BunFileSystem.layer, BunPath.layer);

/** Built fresh so internet-facing HTTP requests never share a connection to a local socket. */
const PublicHttp = Layer.fresh(Client.layer);

const HostLive = HostLayer.layer();

/** Says that the last update went back to this version. The previous node boots before it is over. */
const announce = Effect.fn("Boot.announce")(function* (dataDir: string) {
  const logger = yield* Logger.Logger;
  const { bootEpoch } = yield* EventBus.EventBus;
  yield* logger.emit("node.boot", { version: VERSION, dataDir, bootEpoch });
  const update = yield* UpdateRecord.read(dataDir).pipe(Effect.option, Effect.map(Option.flatten));
  if (Option.isNone(update)) return;
  const { stage, updateId, to, failure, updatedAt } = update.value;
  if (stage !== "rolled_back" && stage !== "rolling_back") return;
  const at = DateTime.formatIso(DateTime.makeUnsafe(updatedAt));
  yield* Effect.logWarning("update.rolled_back").pipe(
    Effect.annotateLogs({ updateId, version: to.version, failure: failure ?? "", at }),
  );
});

/** Exports to the collector the node settings named when the node booted, if any. */
const Exporter = Layer.unwrap(
  Effect.gen(function* () {
    const settings = yield* NodeSettings.NodeSettings;
    const level = yield* LiveLevel.LiveLevel;
    const endpoint = settings.boot.otlpEndpoint;
    // Never one that could carry credentials into a URL the exporter appends to and logs.
    if (endpoint === null || Telemetry.endpointProblem(endpoint) !== undefined) return Layer.empty;
    const headers = yield* settings.bootHeaders;
    return Telemetry.layer({
      baseUrl: new URL(endpoint).href,
      headers: Option.getOrUndefined(headers),
      serviceVersion: VERSION,
      instanceId: yield* ReadDb.installationId,
      // The exporter's resource is fixed once built, so a rename shows from the next boot.
      nodeName: yield* settings.nodeName,
      level: level.get,
    }).pipe(Layer.provide(PublicHttp));
  }),
);

const nodeOf = (env: Config.Success<typeof Env>) => {
  const { dataDir, volumesDir, backupsDir, engine, panelPort, gatewayPorts, updateId } = env;
  const managedDir = NodeEngine.managedDirOf(engine.stateDir);
  const consoleDir = `${dataDir}/console`;
  const adminSocketIn = (installation: string) =>
    `${NodeEngine.gatewaySocketDirOf(engine.stateDir)}/${installation}.admin.sock`;

  const guard = BootGuard.layer({
    dataDir,
    updateId,
    systemBackupsDir: env.systemBackupsDir ?? `${backupsDir}/system`,
  }).pipe(Layer.provide(HostLive));

  /** Opens and migrates SQLite, then verifies `master.key` against the database before anything listens. */
  const store = Secrets.layer.pipe(
    Layer.provideMerge(KeyRing.layer({ path: `${dataDir}/master.key` })),
    Layer.provideMerge(Commit.layer),
    Layer.provideMerge(ReadDb.layer),
    Layer.provideMerge(WriteDb.layer({ filename: `${dataDir}/alloco.db` })),
    Layer.provideMerge(EventBus.layer()),
    Layer.provide(guard),
    Layer.provide(Files),
  );

  const serverEngine = Layer.unwrap(
    Effect.gen(function* () {
      const installation = yield* ReadDb.installationId;
      const readDb = yield* ReadDb.ReadDb;
      const claimed = yield* readDb.read(GatewayPorts.claimOn(gatewayPorts));
      if (Option.isSome(claimed)) return yield* claimed.value;
      return NodeEngine.layer(installation, gatewayPorts);
    }),
  ).pipe(Layer.provide(UnitSecrets.layer), Layer.provide(store));

  const settings = NodeSettings.layer({
    hostName: NodeOS.hostname(),
    previous: updateId?.endsWith(".previous") ?? false,
  }).pipe(Layer.provide(store));

  const gateway = Layer.unwrap(
    Effect.gen(function* () {
      const { nodeName } = yield* NodeSettings.NodeSettings;
      const installation = yield* ReadDb.installationId;
      const adminSocket = adminSocketIn(installation);
      const { accessLog, tlsLog } = GatewayConfigRender.logFilesIn(env.gatewayLogDir);
      const { httpsPort } = gatewayPorts;
      return DomainsLayer.layer({
        adminSocket,
        accessLog,
        panelPort,
        gatewayPorts,
        panelHostnames: Arr.map(env.origins, (origin) => origin.hostname),
      }).pipe(
        Layer.provideMerge(Caddy.layer({ socketPath: adminSocket, tlsLog, httpsPort })),
        Layer.provideMerge(CloudflareIps.layer().pipe(Layer.provide(PublicHttp))),
        Layer.provideMerge(DnsCheck.layer({ nodeAddresses: env.nodeAddresses })),
        Layer.provideMerge(NodeIdentity.layer({ name: nodeName, addresses: env.nodeAddresses })),
      );
    }),
  ).pipe(Layer.provide(settings));

  const domain = Layer.unwrap(
    Effect.gen(function* () {
      const { boot } = yield* NodeSettings.NodeSettings;
      const installation = yield* ReadDb.installationId;
      // Projects made under an earlier pool keep their subnets: wall those off from backups too.
      const subnets = yield* ReadDb.ReadDb.use((readDb) => readDb.read(AddressPool.projectSubnets));
      const projectNetworks = AddressPool.projectNetworks(env.addressPool, subnets);
      return Assembly.buildDomain(
        {
          volumesDir,
          managedDir,
          backupsDir,
          consoleDir,
          engineDir: engine.engineDir,
          dataDir,
          workerImage: env.workerImage,
          addressPool: env.addressPool,
          systemBackupsDir: env.systemBackupsDir,
          gateway:
            env.gatewayImage === undefined
              ? undefined
              : {
                  image: env.gatewayImage,
                  adminSocket: adminSocketIn(installation),
                  logDir: env.gatewayLogDir,
                  resources: CaddyContainer.resourcesOf(boot),
                },
          logDir: `${dataDir}/${LogFile.DIRECTORY}`,
          imageDigest: env.imageDigest,
          allocoPort: panelPort,
          gatewayPorts,
          update: { dataDir, manifestUrl: env.manifestUrl, imageDigest: env.imageDigest },
        },
        {
          engine: WorkerRunner.layer.pipe(Layer.provideMerge(serverEngine)),
          host: HostLive,
          gateway,
          httpClient: S3Reach.httpClient(env.s3LoopbackOrigins, { projectNetworks }),
          cloudflareDns: CloudflareDns.layer().pipe(Layer.provide(PublicHttp)),
          buildKit: BuildKit.layer({ builderImage: env.builderImage }),
          selfContainers: SelfContainers.layer({ socketPath: engine.socketPath }),
          releases: PublicHttp,
          discord: DiscordWebhook.layer().pipe(Layer.provide(PublicHttp)),
        },
      );
    }),
  ).pipe(Layer.provide(settings), Layer.provide(store));

  const router = Assembly.buildRouter(
    { port: panelPort, origins: env.origins },
    { dir: env.panelDir },
  );
  // Routes open only once the setup code is written or cleared, so a ready node has its setup link.
  const routes = HttpRouter.serve(router, Router.SERVE).pipe(
    Layer.provide(BootstrapCode.layer({ dataDir })),
  );
  const self = NodeSelfLive.layer({
    dataDir,
    socketPath: engine.socketPath,
    nodeContainer: env.nodeContainer,
  }).pipe(Layer.provide(HostLive));

  return Layer.mergeAll(
    routes,
    Layer.effectDiscard(announce(dataDir)),
    Layer.effectDiscard(BuiltinRecipes.seed(env.recipesDir)),
  ).pipe(
    Layer.provide(Assembly.background),
    Layer.provide(WebSocketTransport.layer(panelPort)),
    Layer.provide(domain),
    Layer.provide(settings),
    Layer.provide(self),
    Layer.provide(store),
    Layer.provide(Files),
    Layer.provide(Exporter.pipe(Layer.provide(settings), Layer.provide(store))),
  );
};

/** Logs at `info` until the node settings open and set their level, which then changes live. */
const NodeLog = Layer.unwrap(
  Effect.map(
    Config.all({ nodeContainer: NodeContainer, dataDir: DataDir }),
    ({ nodeContainer, dataDir }) =>
      Logger.liveKeepingLayer(LogFile.writer(`${dataDir}/${LogFile.DIRECTORY}`).write, {
        stdoutLevel: nodeContainer === undefined ? "Trace" : "Warn",
      }),
  ),
);

/**
 * Formats expected boot refusals as a single structured JSON log line with a fix;
 * defects keep their stack trace.
 */
const reportFailure = <A, E, R>(boot: Effect.Effect<A, E, R>) =>
  Effect.tapCause(boot, (cause) => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.void;
    const refusal = Cause.findError(cause);
    if (Result.isFailure(refusal) || Cause.hasDies(cause)) {
      return Effect.logError("boot.failed", cause);
    }
    const error: unknown = refusal.success;
    const fix = BootGuard.fixOf(error);
    return Effect.logError("boot.refused").pipe(
      Effect.annotateLogs({
        reason: error instanceof Error ? error.message : String(error),
        ...(fix === undefined ? {} : { fix }),
      }),
    );
  });

const Main = Layer.launch(Layer.unwrap(Effect.map(Env, nodeOf)));

// Outside `reportFailure`, so boot refusals reach the node's log file as well.
// oxlint-disable-next-line effecttsgo/strict-effect-provide -- the node's entry point, which `alloco serve` runs.
export const serve = Main.pipe(reportFailure, Effect.provide(NodeLog));
