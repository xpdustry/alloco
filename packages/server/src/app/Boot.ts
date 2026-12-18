// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.layer takes Node's own createServer.
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";

import { VERSION } from "@alloco/contract";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import * as Router from "#api/Router.ts";
import * as WebSocketTransport from "#api/WebSocketTransport.ts";
import * as S3Reach from "#backup-store/S3Reach.ts";
import * as BuildKit from "#builds/BuildKit.ts";
import * as AddressPool from "#catalog/AddressPool.ts";
import * as DnsCheck from "#catalog/DnsCheck.ts";
import * as GatewayLayer from "#catalog/GatewayLayer.ts";
import * as NodeIdentity from "#catalog/NodeIdentity.ts";
import * as DiscordWebhook from "#discord/Webhook.ts";
import * as Engine from "#engine/Engine.ts";
import * as SelfContainers from "#engine/SelfContainers.ts";
import * as EventBus from "#events/EventBus.ts";
import * as Caddy from "#gateway/Caddy.ts";
import * as CaddyContainer from "#gateway/CaddyContainer.ts";
import * as CaddySync from "#gateway/CaddySync.ts";
import * as Cloudflare from "#gateway/Cloudflare.ts";
import * as CloudflareDns from "#gateway/CloudflareDns.ts";
import * as GatewayConfigRender from "#gateway/Config.ts";
import * as Identity from "#gateway/Identity.ts";
import * as DockerBridges from "#host/DockerBridges.ts";
import { Host } from "#host/Host.ts";
import * as HostLayer from "#host/Host.ts";
import * as LogFile from "#host/LogFile.ts";
import * as LiveLevel from "#observability/LiveLevel.ts";
import * as Logger from "#observability/Logger.ts";
import * as Telemetry from "#observability/Telemetry.ts";
import * as Commit from "#store/Commit.ts";
import * as CommitHooks from "#store/CommitHooks.ts";
import * as Failpoints from "#store/Failpoints.ts";
import * as KeyRing from "#store/KeyRing.ts";
import * as ReadDb from "#store/ReadDb.ts";
import * as Secrets from "#store/Secrets.ts";
import * as WriteDb from "#store/WriteDb.ts";
import * as BootGuard from "#system/BootGuard.ts";
import * as IdGuard from "#system/IdGuard.ts";
import * as NodeSettings from "#system/NodeSettings.ts";
import * as UpdateRecord from "#system/UpdateRecord.ts";
import * as WorkerRunner from "#worker/WorkerRunner.ts";

import * as Assembly from "./Assembly.ts";
import * as BootstrapCode from "./BootstrapCode.ts";
import * as BuiltinRecipes from "./BuiltinRecipes.ts";
import * as NodeSelfLive from "./NodeSelfLive.ts";
import * as Refusals from "./Refusals.ts";

const Port = Config.Port("ALLOCO_PORT").pipe(Config.withDefault(4180));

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
  Effect.map(Config.all({ port: Port, origins: Origins, panelDir: PanelDir }), (options) =>
    HttpRouter.serve(
      Assembly.buildRouter(
        { port: options.port, origins: options.origins },
        { dir: options.panelDir },
      ),
      Router.SERVE,
    ),
  ),
);

/**
 * Gives in-flight requests 3 seconds before interrupting long-lived streams; database commits run
 * uninterruptibly so shutdown never cuts mid-write.
 */
const Server = NodeHttpServer.layerConfig(NodeHttp.createServer, {
  host: Config.succeed("127.0.0.1"),
  port: Port,
  gracefulShutdownTimeout: Config.succeed(Duration.seconds(3)),
  websocket: Config.succeed(WebSocketTransport.serverOptions),
});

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

const Node = Config.all({
  volumesDir: Config.String("ALLOCO_VOLUMES_DIR").pipe(Config.withDefault("/srv/alloco/volumes")),
  managedDir: Config.String("ALLOCO_MANAGED_DIR").pipe(Config.withDefault("/run/alloco-managed")),
  cgroupRoot: Config.String("ALLOCO_CGROUP_ROOT").pipe(Config.withDefault("/sys/fs/cgroup")),
  socketPath: Config.String("ALLOCO_DOCKER_SOCKET").pipe(
    Config.withDefault("/var/run/docker.sock"),
  ),
  usernsRemapOffset: Config.Int("ALLOCO_USERNS_OFFSET").pipe(Config.withDefault(0)),
  backupsDir: Config.String("ALLOCO_BACKUPS_DIR").pipe(Config.withDefault("/srv/alloco/backups")),
  builderImage: Config.option(Config.NonEmptyString("ALLOCO_BUILDER_IMAGE")),
  workerImage: Config.NonEmptyString("ALLOCO_IMAGE"),
  systemBackupsDir: Config.option(Config.NonEmptyString("ALLOCO_SYSTEM_BACKUPS_DIR")),
  updateId: Config.option(Config.NonEmptyString("ALLOCO_UPDATE_ID")),
  nodeContainer: Config.option(Config.NonEmptyString("ALLOCO_NODE_CONTAINER")),
  imageDigest: Config.option(Config.NonEmptyString("ALLOCO_IMAGE_DIGEST")),
  s3LoopbackOrigins: listed("ALLOCO_S3_LOOPBACK_ORIGINS").pipe(
    Config.map((origins) => [...S3Reach.originsOf(origins)]),
  ),
  manifestUrl: Config.option(Config.NonEmptyString("ALLOCO_UPDATE_MANIFEST_URL")),
  addressPool: ProjectPool,
});

const GatewayConfig = Config.all({
  nodeAddresses: listed("ALLOCO_NODE_ADDRESSES"),
  panelPort: Port,
  image: Config.option(Config.NonEmptyString("ALLOCO_GATEWAY_IMAGE")),
  /** The host paths of `Identity.SOCKET_DIR` and `LOG_DIR`, which the engine binds into the gateway. */
  socketDir: Config.NonEmptyString("ALLOCO_GATEWAY_SOCKET_DIR").pipe(
    Config.withDefault(Identity.SOCKET_DIR),
  ),
  logDir: Config.NonEmptyString("ALLOCO_GATEWAY_LOG_DIR").pipe(
    Config.withDefault(GatewayConfigRender.LOG_DIR),
  ),
});

/** Built fresh so internet-facing HTTP requests never share a Docker or Caddy socket agent. */
const PublicHttp = Layer.fresh(NodeHttpClient.layerNodeHttp);

const HostLive = HostLayer.layer();

/** Acquires `store.lock` before opening SQLite and validates `/data/update.json` before serving. */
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

/** Bridges `store/` commits to `EventBus` at the composition root because `store/` cannot import `events/`. */
const EventHooks = Layer.effect(
  CommitHooks.CommitHooks,
  Effect.gen(function* () {
    const events = yield* EventBus.EventBus;
    return CommitHooks.CommitHooks.of({ onEvents: events.publish });
  }),
);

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
      Layer.provide(EventHooks),
    );
  }),
).pipe(
  Layer.provideMerge(EventBus.layer()),
  Layer.provide(Guard),
  Layer.provide(NodeFileSystem.layer),
  Layer.provide(NodePath.layer),
);

const EngineLive = Layer.unwrap(
  Effect.gen(function* () {
    const installation = yield* ReadDb.installationId;
    const { socketPath } = yield* Node;
    return Engine.layer({ installation, socketPath });
  }),
).pipe(Layer.provide(Store));

/** The ID counter, settled on SQLite, `ids.next`, Docker and the folders before anything mints. */
const IdsLive = Layer.unwrap(
  Effect.map(Config.all({ node: Node, dataDir: DataDir }), ({ node, dataDir }) =>
    IdGuard.layer({
      dataDir,
      volumesDir: node.volumesDir,
      managedDir: node.managedDir,
      backupsDir: node.backupsDir,
      consoleDir: `${dataDir}/console`,
    }),
  ),
).pipe(
  Layer.provide(EngineLive),
  Layer.provide(Store),
  Layer.provide(NodeFileSystem.layer),
  Layer.provide(NodePath.layer),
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
    const adminSocket = Identity.adminSocketOf(installation);
    return GatewayLayer.layer({
      adminSocket,
      panelPort: gateway.panelPort,
      panelHostnames: Arr.map(origins, (origin) => origin.hostname),
      readOverlay: CaddySync.overlayIn(host.readFile, dataDir),
    }).pipe(
      Layer.provideMerge(Caddy.layer({ socketPath: adminSocket })),
      Layer.provideMerge(Cloudflare.layer().pipe(Layer.provide(PublicHttp))),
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
    // Log rollback details even while awaiting_previous because the previous node boots before the updater records rolled_back.
    if (
      Option.isSome(update) &&
      (update.value.stage === "rolled_back" || update.value.stage === "awaiting_previous")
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
    const dockerBridges = DockerBridges.reader();
    return Assembly.buildDomain(
      {
        volumesDir: node.volumesDir,
        managedDir: node.managedDir,
        cgroupRoot: node.cgroupRoot,
        usernsRemapOffset: node.usernsRemapOffset,
        backupsDir: node.backupsDir,
        consoleDir: `${dataDir}/console`,
        workerImage: node.workerImage,
        s3LoopbackOrigins: node.s3LoopbackOrigins,
        addressPool: node.addressPool,
        projectNetworks,
        dockerBridges,
        systemBackupsDir: Option.getOrUndefined(node.systemBackupsDir),
        keepSystemBackups: settings.keepSystemBackups,
        gateway: Option.match(gateway.image, {
          onNone: () => undefined,
          onSome: (image) => ({
            image,
            adminSocket: Identity.adminSocketOf(installation),
            logDir: GatewayConfigRender.LOG_DIR,
            sources: { socketDir: gateway.socketDir, logDir: gateway.logDir },
            resources: CaddyContainer.resourcesOf(settings.boot),
          }),
        }),
        dataDir,
        logDir: `${dataDir}/${LogFile.DIRECTORY}`,
        imageDigest: Option.getOrUndefined(node.imageDigest),
        allocoPort: gateway.panelPort,
        update: {
          dataDir,
          manifestUrl: Option.getOrUndefined(node.manifestUrl),
          imageDigest: Option.getOrUndefined(node.imageDigest),
        },
      },
      {
        engine: WorkerRunner.layer.pipe(Layer.provideMerge(EngineLive)),
        host: HostLive,
        gateway: GatewayLive,
        httpClient: S3Reach.httpClient(node.s3LoopbackOrigins, projectNetworks, dockerBridges),
        cloudflareDns: CloudflareDns.layer().pipe(Layer.provide(PublicHttp)),
        buildKit: BuildKit.layer({
          builderImage: Option.getOrUndefined(node.builderImage),
        }),
        selfContainers: SelfContainers.layer({ socketPath: node.socketPath }),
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
      socketPath: node.socketPath,
      nodeContainer: node.nodeContainer,
    }),
  ),
).pipe(Layer.provide(HostLive));

/** Logs at `info` until the node settings open and set their level, which then changes live. */
const NodeLog = Layer.unwrap(
  Effect.map(DataDir, (dataDir) =>
    Logger.liveKeepingLayer(LogFile.writer(`${dataDir}/${LogFile.DIRECTORY}`).write),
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
  Layer.provide(NodeFileSystem.layer),
  Layer.provide(NodePath.layer),
  Layer.provide(Exporter),
);

/**
 * Formats expected boot refusals as a single structured JSON log line with a fix for
 * `docker logs --tail`; defects keep their stack trace.
 */
const reportFailure = <A, E, R>(boot: Effect.Effect<A, E, R>) =>
  Effect.tapCause(boot, (cause) => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.void;
    const refusal = Cause.findError(cause);
    return Result.isSuccess(refusal) && !Cause.hasDies(cause)
      ? Effect.logError("boot.refused").pipe(
          Effect.annotateLogs({
            reason: messageOf(refusal.success),
            ...Option.match(Option.fromNullishOr(Refusals.fixOf(refusal.success)), {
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

// Provide NodeLog outside reportFailure so boot refusals also reach the node log file when Docker logs truncate.
Layer.launch(Main).pipe(
  reportFailure,
  Effect.provide(NodeLog),
  NodeRuntime.runMain({ disableErrorReporting: true }),
);
