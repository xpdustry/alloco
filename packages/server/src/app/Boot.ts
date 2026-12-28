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
import { Host } from "@alloco/runtime/host/Host.ts";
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
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import * as Router from "#api/Router.ts";
import * as WebSocketTransport from "#api/WebSocketTransport.ts";
import * as S3Reach from "#backups/store/S3Reach.ts";
import * as BuildKit from "#builds/BuildKit.ts";
import * as AddressPool from "#catalog/AddressPool.ts";
import * as ServerSecrets from "#catalog/UnitSecrets.ts";
import * as Caddy from "#domains/Caddy.ts";
import * as GatewayConfigRender from "#domains/CaddyConfig.ts";
import * as CaddyContainer from "#domains/CaddyContainer.ts";
import * as CaddySync from "#domains/CaddySync.ts";
import * as CloudflareDns from "#domains/CloudflareDns.ts";
import * as CloudflareIps from "#domains/CloudflareIps.ts";
import * as DnsCheck from "#domains/DnsCheck.ts";
import * as Identity from "#domains/DomainIdentity.ts";
import * as DomainsLayer from "#domains/DomainsLayer.ts";
import * as GatewayClaims from "#domains/GatewayClaims.ts";
import * as GatewayPorts from "#domains/GatewayPorts.ts";
import * as NodeIdentity from "#domains/NodeIdentity.ts";
import * as Commit from "#store/Commit.ts";
import * as Failpoints from "#store/Failpoints.ts";
import * as KeyRing from "#store/KeyRing.ts";
import * as ReadDb from "#store/ReadDb.ts";
import * as Secrets from "#store/Secrets.ts";
import * as WriteDb from "#store/WriteDb.ts";
import * as BootGuard from "#system/BootGuard.ts";
import * as BootstrapCode from "#system/BootstrapCode.ts";
import * as DiscordWebhook from "#system/discord/DiscordWebhook.ts";
import * as IdGuard from "#system/IdGuard.ts";
import * as NodeEngine from "#system/NodeEngine.ts";
import * as NodeSettings from "#system/NodeSettings.ts";
import * as UpdateRecord from "#system/UpdateRecord.ts";

import * as Assembly from "./Assembly.ts";
import * as BuiltinRecipes from "./BuiltinRecipes.ts";
import * as NodeSelfLive from "./NodeSelfLive.ts";

/** Supplies operator fix hints for `boot.refused` errors whose own messages do not include one. */
const refusalFixOf = (error: unknown): string | undefined => {
  const tag =
    typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : "";
  const operation =
    typeof error === "object" && error !== null && "operation" in error
      ? String(error.operation)
      : undefined;
  switch (tag) {
    case "StoreError":
      return operation === "migrate"
        ? "This build cannot migrate the database. Run the previous build or restore one of its backups with `alloco recover restore-db`. Updates roll back automatically."
        : undefined;
    case "StoreFull":
      return "Free up space on the data directory's filesystem (`df -h`), then start alloco again.";
    case "LockHeld":
      return "Another alloco instance is using this data directory. Run `alloco node list` to find it. Run only one instance per data directory.";
    default:
      return undefined;
  }
};

const listed = (name: string) =>
  Config.String(name).pipe(
    Config.withDefault(""),
    Config.map((value) => Arr.filter(Arr.map(Str.split(value, ","), Str.trim), Str.isNonEmpty)),
  );

const Origins = listed("ALLOCO_ORIGINS").pipe(
  Config.map((origins) => Arr.map(origins, (origin) => new URL(origin))),
);

const PanelDir = Config.String("ALLOCO_PANEL_DIR").pipe(
  Config.withDefault(NodeURL.fileURLToPath(new URL("../../../panel/dist", import.meta.url))),
);

const RecipesDir = Config.String("ALLOCO_RECIPES_DIR").pipe(
  Config.withDefault(BuiltinRecipes.DEFAULT_DIR),
);

const Routes = Layer.unwrap(
  Effect.map(
    Config.all({ port: GatewayPorts.panelPort, origins: Origins, panelDir: PanelDir }),
    (options) =>
      HttpRouter.serve(
        Assembly.buildRouter(
          { port: options.port, origins: options.origins },
          { dir: options.panelDir },
        ),
        Router.SERVE,
      ),
  ),
);

const Server = Layer.unwrap(Effect.map(GatewayPorts.panelPort, WebSocketTransport.layer));

const DataDir = Config.String("ALLOCO_DATA_DIR").pipe(Config.withDefault(".alloco-data"));

const ProjectPool = Config.String("ALLOCO_ADDRESS_POOL").pipe(
  Config.withDefault(AddressPool.format(AddressPool.DEFAULT)),
  Config.mapEffect((text) =>
    Result.match(AddressPool.parse(text), {
      onFailure: (reason) =>
        Effect.fail(
          new Config.ConfigError(
            new ConfigProvider.SourceError({ message: `ALLOCO_ADDRESS_POOL: ${reason}` }),
          ),
        ),
      onSuccess: Effect.succeed,
    }),
  ),
);

const NodeContainer = Config.option(Config.NonEmptyString("ALLOCO_NODE_CONTAINER"));

const Node = Config.all({
  volumesDir: Config.String("ALLOCO_VOLUMES_DIR").pipe(Config.withDefault("/srv/alloco/volumes")),
  engine: Settings,
  backupsDir: Config.String("ALLOCO_BACKUPS_DIR").pipe(Config.withDefault("/srv/alloco/backups")),
  builderImage: Config.option(Config.NonEmptyString("ALLOCO_BUILDER_IMAGE")),
  workerImage: Config.NonEmptyString("ALLOCO_IMAGE"),
  systemBackupsDir: Config.option(Config.NonEmptyString("ALLOCO_SYSTEM_BACKUPS_DIR")),
  updateId: Config.option(Config.NonEmptyString("ALLOCO_UPDATE_ID")),
  nodeContainer: NodeContainer,
  imageDigest: Config.option(Config.NonEmptyString("ALLOCO_IMAGE_DIGEST")),
  s3LoopbackOrigins: listed("ALLOCO_S3_LOOPBACK_ORIGINS").pipe(
    Config.map((origins) => [...S3Reach.originsOf(origins)]),
  ),
  manifestUrl: Config.option(Config.NonEmptyString("ALLOCO_UPDATE_MANIFEST_URL")),
  addressPool: ProjectPool,
});

const GatewayConfig = Config.all({
  nodeAddresses: listed("ALLOCO_NODE_ADDRESSES"),
  panelPort: GatewayPorts.panelPort,
  ports: GatewayPorts.config,
  image: Config.option(Config.NonEmptyString("ALLOCO_GATEWAY_IMAGE")),
  logDir: Config.NonEmptyString("ALLOCO_GATEWAY_LOG_DIR").pipe(
    Config.withDefault(GatewayConfigRender.LOG_DIR),
  ),
});

/** Built fresh so internet-facing HTTP requests never share a connection to a local socket. */
const PublicHttp = Layer.fresh(Client.layer);

const HostLive = HostLayer.layer();

const Guard = Layer.unwrap(
  Effect.gen(function* () {
    const dataDir = yield* DataDir;
    const { updateId, systemBackupsDir, backupsDir } = yield* Node;
    return BootGuard.layer({
      dataDir,
      updateId: Option.getOrUndefined(updateId),
      systemBackupsDir: Option.getOrElse(systemBackupsDir, () => `${backupsDir}/system`),
    });
  }),
).pipe(Layer.provide(HostLive));

/** Opens and migrates SQLite, then verifies `master.key` against the database before anything listens. */
const Store = Layer.unwrap(
  Effect.gen(function* () {
    const dataDir = yield* DataDir;
    const path = yield* Path.Path;
    return Secrets.layer.pipe(
      Layer.provideMerge(KeyRing.layer({ path: path.join(dataDir, "master.key") })),
      Layer.provideMerge(Commit.layer),
      Layer.provideMerge(ReadDb.layer),
      Layer.provideMerge(WriteDb.layer({ filename: path.join(dataDir, "alloco.db") })),
      Layer.provide(Failpoints.layer),
    );
  }),
).pipe(
  Layer.provideMerge(EventBus.layer()),
  Layer.provide(Guard),
  Layer.provide(BunFileSystem.layer),
  Layer.provide(BunPath.layer),
);

const ServerEngine = Layer.unwrap(
  Effect.gen(function* () {
    const installation = yield* ReadDb.installationId;
    const gatewayPorts = yield* GatewayPorts.config;
    const readDb = yield* ReadDb.ReadDb;
    const claimed = yield* readDb.read(GatewayClaims.claimOn(gatewayPorts));
    if (Option.isSome(claimed)) return yield* claimed.value;
    return NodeEngine.layer(installation, gatewayPorts);
  }),
).pipe(Layer.provide(ServerSecrets.layer), Layer.provide(Store));

/** The ID counter, settled on SQLite, `ids.next`, the engine and the folders before anything mints. */
const IdsLive = Layer.unwrap(
  Effect.map(Config.all({ node: Node, dataDir: DataDir }), ({ node, dataDir }) =>
    IdGuard.layer({
      dataDir,
      volumesDir: node.volumesDir,
      managedDir: NodeEngine.managedDirOf(node.engine.stateDir),
      backupsDir: node.backupsDir,
      consoleDir: `${dataDir}/console`,
    }),
  ),
).pipe(
  Layer.provide(ServerEngine),
  Layer.provide(Store),
  Layer.provide(BunFileSystem.layer),
  Layer.provide(BunPath.layer),
);

/** The env the moved node settings were read from: the first boot imports what it holds. */
const MovedEnv = Config.all(
  Object.fromEntries(
    Object.values(NodeSettings.MOVED_ENV).map((name) => [
      name,
      Config.option(Config.String(name)).pipe(Config.map(Option.getOrUndefined)),
    ]),
  ),
);

/**
 * Opens the node settings once the store and the ID counter are: the first boot seals imported
 * OTLP headers, which mints a secret version. The live ones apply from here on.
 */
const SettingsLive = Layer.unwrap(
  Effect.gen(function* () {
    const env = yield* MovedEnv;
    const { updateId } = yield* Node;
    return NodeSettings.layer({
      env,
      hostName: NodeOS.hostname(),
      previous: Option.exists(updateId, (ticket) => ticket.endsWith(".previous")),
    });
  }),
).pipe(Layer.provide(IdsLive), Layer.provide(Store));

const GatewayLive = Layer.unwrap(
  Effect.gen(function* () {
    const gateway = yield* GatewayConfig;
    const settings = yield* NodeSettings.NodeSettings;
    const origins = yield* Origins;
    const dataDir = yield* DataDir;
    const host = yield* Host;
    const installation = yield* ReadDb.installationId;
    const { engine } = yield* Node;
    const adminSocket = Identity.adminSocketOf(
      installation,
      NodeEngine.gatewaySocketDirOf(engine.stateDir),
    );
    const { accessLog, tlsLog } = GatewayConfigRender.logFilesIn(gateway.logDir);
    return DomainsLayer.layer({
      adminSocket,
      accessLog,
      tlsLog,
      panelPort: gateway.panelPort,
      gatewayPorts: gateway.ports,
      panelHostnames: Arr.map(origins, (origin) => origin.hostname),
      readOverlay: CaddySync.overlayIn(host.readFile, dataDir),
    }).pipe(
      Layer.provideMerge(
        Caddy.layer({ socketPath: adminSocket, tlsLog, httpsPort: gateway.ports.httpsPort }),
      ),
      Layer.provideMerge(CloudflareIps.layer().pipe(Layer.provide(PublicHttp))),
      Layer.provideMerge(DnsCheck.layer({ nodeAddresses: gateway.nodeAddresses })),
      Layer.provideMerge(
        NodeIdentity.layer({ name: settings.nodeName, addresses: gateway.nodeAddresses }),
      ),
    );
  }),
).pipe(Layer.provide(HostLive), Layer.provide(SettingsLive));

const Announce = Layer.effectDiscard(
  Effect.gen(function* () {
    const logger = yield* Logger.Logger;
    const events = yield* EventBus.EventBus;
    const dataDir = yield* DataDir;
    yield* logger.emit("node.boot", { version: VERSION, dataDir, bootEpoch: events.bootEpoch });
    const update = yield* UpdateRecord.read(dataDir).pipe(
      Effect.option,
      Effect.map(Option.flatten),
    );
    // The previous node boots before the update is over.
    if (
      Option.isSome(update) &&
      (update.value.stage === "rolled_back" || update.value.stage === "rolling_back")
    ) {
      yield* Effect.logWarning("update.rolled_back").pipe(
        Effect.annotateLogs({
          updateId: update.value.updateId,
          version: update.value.to.version,
          failure: update.value.failure ?? "",
          at: DateTime.formatIso(DateTime.makeUnsafe(update.value.updatedAt)),
        }),
      );
    }
  }),
);

const Domain = Layer.unwrap(
  Effect.gen(function* () {
    const { node, dataDir, gateway } = yield* Config.all({
      node: Node,
      dataDir: DataDir,
      gateway: GatewayConfig,
    });
    const settings = yield* NodeSettings.NodeSettings;
    const installation = yield* ReadDb.installationId;
    // Projects made under an earlier pool keep their subnets: wall those off from backups too.
    const subnets = yield* ReadDb.ReadDb.use((readDb) => readDb.read(AddressPool.projectSubnets));
    const projectNetworks = AddressPool.projectNetworks(node.addressPool, subnets);
    return Assembly.buildDomain(
      {
        volumesDir: node.volumesDir,
        managedDir: NodeEngine.managedDirOf(node.engine.stateDir),
        backupsDir: node.backupsDir,
        consoleDir: `${dataDir}/console`,
        engineDir: node.engine.engineDir,
        workerImage: node.workerImage,
        s3LoopbackOrigins: node.s3LoopbackOrigins,
        addressPool: node.addressPool,
        projectNetworks,
        systemBackupsDir: Option.getOrUndefined(node.systemBackupsDir),
        keepSystemBackups: settings.keepSystemBackups,
        gateway: Option.match(gateway.image, {
          onNone: () => undefined,
          onSome: (image) => ({
            image,
            adminSocket: Identity.adminSocketOf(
              installation,
              NodeEngine.gatewaySocketDirOf(node.engine.stateDir),
            ),
            logDir: gateway.logDir,
            resources: CaddyContainer.resourcesOf(settings.boot),
          }),
        }),
        dataDir,
        logDir: `${dataDir}/${LogFile.DIRECTORY}`,
        imageDigest: Option.getOrUndefined(node.imageDigest),
        allocoPort: gateway.panelPort,
        gatewayPorts: gateway.ports,
        update: {
          dataDir,
          manifestUrl: Option.getOrUndefined(node.manifestUrl),
          imageDigest: Option.getOrUndefined(node.imageDigest),
        },
      },
      {
        engine: WorkerRunner.layer.pipe(Layer.provideMerge(ServerEngine)),
        host: HostLive,
        gateway: GatewayLive,
        httpClient: S3Reach.httpClient(node.s3LoopbackOrigins, { projectNetworks }),
        cloudflareDns: CloudflareDns.layer().pipe(Layer.provide(PublicHttp)),
        buildKit: BuildKit.layer({
          builderImage: Option.getOrUndefined(node.builderImage),
        }),
        selfContainers: SelfContainers.layer({ socketPath: node.engine.socketPath }),
        releases: PublicHttp,
        discord: DiscordWebhook.layer().pipe(Layer.provide(PublicHttp)),
      },
    );
  }),
).pipe(Layer.provide(SettingsLive), Layer.provide(Store));

const Setup = Layer.unwrap(Effect.map(DataDir, (dataDir) => BootstrapCode.layer({ dataDir })));

const Builtins = Layer.effectDiscard(Effect.flatMap(RecipesDir, BuiltinRecipes.seed));

const NodeSelf = Layer.unwrap(
  Effect.map(Config.all({ node: Node, dataDir: DataDir }), ({ node, dataDir }) =>
    NodeSelfLive.layer({
      dataDir,
      socketPath: node.engine.socketPath,
      nodeContainer: node.nodeContainer,
    }),
  ),
).pipe(Layer.provide(HostLive));

/** Logs at `info` until the node settings open and set their level, which then changes live. */
const NodeLog = Layer.unwrap(
  Effect.map(
    Config.all({ nodeContainer: NodeContainer, dataDir: DataDir }),
    ({ nodeContainer, dataDir }) =>
      Logger.liveKeepingLayer(LogFile.writer(`${dataDir}/${LogFile.DIRECTORY}`).write, {
        stdoutLevel: Option.isSome(nodeContainer) ? "Warn" : "Trace",
      }),
  ),
);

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
).pipe(Layer.provide(SettingsLive), Layer.provide(Store));

// Mount HTTP routes only after Setup finishes writing (or clearing) bootstrap.code so readiness implies the setup link is available.
const Main = Layer.mergeAll(Routes.pipe(Layer.provide(Setup)), Announce, Builtins).pipe(
  Layer.provide(Assembly.background),
  Layer.provide(Server),
  Layer.provide(Domain),
  Layer.provide(SettingsLive),
  Layer.provide(NodeSelf),
  Layer.provide(IdsLive),
  Layer.provide(Store),
  Layer.provide(BunFileSystem.layer),
  Layer.provide(BunPath.layer),
  Layer.provide(Exporter),
);

/**
 * Formats expected boot refusals as a single structured JSON log line with a fix;
 * defects keep their stack trace.
 */
const reportFailure = <A, E, R>(boot: Effect.Effect<A, E, R>) =>
  Effect.tapCause(boot, (cause) => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.void;
    const refusal = Cause.findError(cause);
    return Result.isSuccess(refusal) && !Cause.hasDies(cause)
      ? Effect.logError("boot.refused").pipe(
          Effect.annotateLogs({
            reason: messageOf(refusal.success),
            ...Option.match(Option.fromNullishOr(refusalFixOf(refusal.success)), {
              onNone: () => ({}),
              onSome: (fix) => ({ fix }),
            }),
          }),
        )
      : Effect.logError("boot.failed", cause);
  });

const messageOf = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "message" in error &&
  typeof error.message === "string"
    ? error.message
    : String(error);

// Outside `reportFailure`, so boot refusals reach the node's log file as well.
// oxlint-disable-next-line effecttsgo/strict-effect-provide -- the node's entry point, which `alloco serve` runs.
export const serve = Layer.launch(Main).pipe(reportFailure, Effect.provide(NodeLog));
