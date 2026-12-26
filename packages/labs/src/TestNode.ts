import { Access, Backups, Catalog, type Events, Ids, Runtime } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { silent } from "@alloco/core/observability/Logger.ts";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import { envLines, type Resolved } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import * as FakeSelfContainers from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { archive, entry } from "@alloco/runtime/engine/TestTar.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import type * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import type { WorkerRunner } from "@alloco/runtime/worker/WorkerRunner.ts";
import { Authenticator } from "@alloco/server/access/Authenticator.ts";
import type * as PrincipalLoader from "@alloco/server/access/PrincipalLoader.ts";
import { ADMIN, CHEAP_PASSWORD_HASH, select } from "@alloco/server/access/TestAccess.ts";
import {
  as,
  harnessOf,
  jsonText,
  PASSWORD,
  ROUTER_OPTIONS,
  type Send,
  type Sent,
  sessionOf,
} from "@alloco/server/api/TestHttp.ts";
import * as Assembly from "@alloco/server/app/Assembly.ts";
import * as FakeBuildKit from "@alloco/server/builds/FakeBuildKit.ts";
import * as TestCatalog from "@alloco/server/catalog/TestCatalog.ts";
import * as FakeCloudflareDns from "@alloco/server/domains/FakeCloudflareDns.ts";
import * as FakeModSources from "@alloco/server/mods/FakeModSources.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import * as TestOps from "@alloco/server/ops/TestOps.ts";
import * as VolumeProvisioner from "@alloco/server/storage/VolumeProvisioner.ts";
import * as VolumeRows from "@alloco/server/storage/VolumeRows.ts";
import * as KeyRing from "@alloco/server/store/KeyRing.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import * as Secrets from "@alloco/server/store/Secrets.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import * as FakeDiscord from "@alloco/server/system/discord/FakeDiscord.ts";
import * as NodeSettings from "@alloco/server/system/NodeSettings.ts";
import * as TestSystem from "@alloco/server/system/TestSystem.ts";
import { EngineWatcher } from "@alloco/server/units/EngineWatcher.ts";
import * as FakeHelpers from "@alloco/server/units/FakeHelpers.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import * as UnitProbes from "@alloco/server/units/UnitProbes.ts";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Formatter from "effect/Formatter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const WORKER = "alloco/alloco:1";
const DATA_DIR = "/data";
export const IMAGE = "registry.example/paper@sha256:abc";
const MiB = 1024 * 1024;
/** An image like a real non-root one: `USER appuser`, its account in its own user database. */
export const NAMED = "ghcr.io/acme/named:1";

const RECIPE = `
slug: paper
name: Paper
runtime:
  image: ${IMAGE}
  user: { uid: 1000, gid: 1000 }
  cmd: ["java", "-jar", "paper.jar"]
  workingDir: /data
volumes:
  - name: world
    target: /data
wipe:
  - volume: world
    path: cache
install:
  - name: Download
    shell: { script: "echo installing" }
update:
  - name: Upgrade
    shell: { script: "echo updating" }
`;

const VOLUME_ARCHIVE = archive(
  entry({ name: "./", type: "directory" }),
  entry({ name: "./level.dat", content: "the world as it was" }),
);

const helpers = Effect.fn("helpers")(function* (fs: FileSystem.FileSystem, resolved: Resolved) {
  const done = FakeHelpers.succeeded(resolved);
  if (Option.isSome(done)) return done.value;
  if (resolved.process.cmd?.[0] === "backup") {
    const out = Arr.findFirst(resolved.mounts, (mount) => mount.target === "/out");
    const source = Option.match(out, { onNone: () => "", onSome: (mount) => mount.source });
    yield* fs.makeDirectory(source, { recursive: true });
    yield* fs.writeFile(`${source}/archive.tar.zst`, VOLUME_ARCHIVE);
  }
  // Simulate a careless install script leaking RCON_PASSWORD to test redaction.
  const leaked = Arr.filter(envLines(resolved.process), (variable) =>
    variable.startsWith("RCON_PASSWORD="),
  );
  return { exitCode: 0, logs: Arr.join(leaked, "\n") };
}, Effect.orDie);

export const isSecretVersionId = Schema.is(Ids.SecretVersionId);
export const isOperationId = Schema.is(Ids.OperationId);

export const storeOf = (
  directory: string,
  onEvents?: (events: ReadonlyArray<Events.SequencedEvent>) => Effect.Effect<void>,
) => {
  const ring = EventBus.layer();
  const watched = Layer.effect(
    EventBus.EventBus,
    Effect.map(EventBus.EventBus, (bus) =>
      EventBus.EventBus.of({
        ...bus,
        publish: (events) =>
          bus.publish(events).pipe(Effect.andThen(onEvents?.(events) ?? Effect.void)),
      }),
    ),
  ).pipe(Layer.provide(ring));
  return Secrets.layer.pipe(
    Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
    Layer.provideMerge(TestStore.database(directory, watched)),
    Layer.provideMerge(ring),
  );
};

export const booted = Effect.fn("booted")(function* <A, E, R>(
  test: Effect.Effect<A, E, R>,
  options?: {
    readonly gatewayImage?: string;
    readonly engine?: Layer.Layer<Engine | FakeEngine.FakeEngineControl | WorkerRunner>;
    readonly host?: typeof FakeHost.layer;
    readonly directory?: string;
    readonly onEvents?: (events: ReadonlyArray<Events.SequencedEvent>) => Effect.Effect<void>;
    /** The node's event log; silent unless a test reads it. */
    readonly logger?: typeof silent;
    /** How often it samples its servers: once a minute unless a test watches the samples. */
    readonly sampleIntervalMs?: number;
    readonly onHelper?: (
      resolved: Resolved,
    ) => Effect.Effect<
      Option.Option<TestWorker.Outcome>,
      never,
      FakeEngine.FakeEngineControl | Engine
    >;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const onHelper = options?.onHelper;
  const directory = options?.directory ?? (yield* TestStore.dataDir);
  const volumesDir = yield* TestStore.dataDir;
  const backupsDir = yield* TestStore.dataDir;
  const domain = Assembly.buildDomain(
    {
      volumesDir,
      managedDir: `${volumesDir}/.managed`,
      backupsDir,
      consoleDir: `${directory}/console`,
      workerImage: WORKER,
      passwordHash: CHEAP_PASSWORD_HASH,
      // Avoid replaying 2s metric samples across large TestClock jumps.
      metrics: { sampleIntervalMs: options?.sampleIntervalMs ?? 60_000 },
      dataDir: DATA_DIR,
      ...(options?.gatewayImage === undefined
        ? {}
        : {
            gateway: {
              image: options.gatewayImage,
              adminSocket: `${directory}/gateway/admin.sock`,
              logDir: `${directory}/gateway-logs`,
            },
          }),
    },
    {
      engine:
        options?.engine ??
        TestOps.scriptedWorkers((resolved) =>
          onHelper === undefined
            ? helpers(fs, resolved)
            : Effect.flatMap(onHelper(resolved), (outcome) =>
                Option.isSome(outcome) ? Effect.succeed(outcome.value) : helpers(fs, resolved),
              ),
        ),
      host: options?.host ?? FakeHost.layer,
      gateway: TestCatalog.gateway({
        adminSocket: "/run/alloco/gateway/admin.sock",
        panelPort: 4180,
        records: new Map(),
      }),
      httpClient: Client.layer,
      cloudflareDns: FakeCloudflareDns.layer(),
      buildKit: FakeBuildKit.layer,
      selfContainers: FakeSelfContainers.layer,
      releases: TestSystem.releaseFeed(TestSystem.RELEASE),
      modSources: FakeModSources.client,
      discord: FakeDiscord.client,
      probe: UnitProbes.accepting,
    },
  );
  const node = Assembly.background.pipe(
    Layer.provideMerge(domain),
    Layer.provideMerge(NodeSettings.defaults),
    Layer.provideMerge(FakeDiscord.layer),
    Layer.provideMerge(FakeModSources.layer),
    Layer.provideMerge(storeOf(directory, options?.onEvents)),
    Layer.provideMerge(options?.logger ?? silent),
  );
  return yield* Effect.gen(function* () {
    const control = yield* FakeEngine.FakeEngineControl;
    yield* control.addImage(IMAGE);
    yield* control.addImage(WORKER);
    yield* Effect.flatMap(EngineWatcher, (watcher) => watcher.onEngineBack);
    return yield* test;
  }).pipe(TestStore.boot(node));
});

export const decodeAccepted = as(Backups.OperationAccepted);

export const status = (sent: Sent, expected: number) =>
  Effect.sync(() => assert.strictEqual(sent.status, expected, Formatter.format(sent.json)));

/** The operation a change started, once it ended. */
export const ended = Effect.fn("ended")(function* (operationId: Ids.OperationId | null) {
  if (operationId === null) return yield* Effect.die("the change started no operation");
  return yield* (yield* OperationRunner).awaitOperation(operationId);
});

export const directoryOf = Effect.fn("directoryOf")(function* (volume: Ids.VolumeId) {
  const record = yield* (yield* ReadDb).read(VolumeRows.fetchVolume(volume));
  return yield* Effect.fromNullishOr(record.allocation?.directory);
});

/** What `path` holds on the host: its text, `null` when there is no file. */
export const fileAt = Effect.fn("fileAt")(function* (path: string) {
  const entry = yield* (yield* FakeHost.FakeHostControl).entry(path);
  return entry?.type === "file" ? new TextDecoder().decode(entry.content) : null;
});

export const expectFile = Effect.fn("expectFile")(function* (
  path: string,
  expected: string | null,
) {
  const found = yield* fileAt(path);
  assert.strictEqual(found, expected, path);
});

/** What `unit`'s recorded container was made to run under, its labels left out. */
export const madeOf = Effect.fn("madeOf")(function* (unit: Ids.UnitId) {
  const [row] = yield* select`SELECT applied_container_id FROM unit WHERE id = ${unit}`;
  const control = yield* FakeEngine.FakeEngineControl;
  const made = yield* control.created;
  const container = yield* Effect.fromOption(Arr.findFirst(made, ({ id }) => id === row?.[0]));
  const { labels: _labels, ...rest } = container.resolved;
  // Secrets as the process sees them: a Redacted value serializes the same whatever it holds.
  return canonicalJson({ ...rest, env: envLines(rest.process) });
});

export const withNamedImage = Effect.gen(function* () {
  const control = yield* FakeEngine.FakeEngineControl;
  yield* control.addImage(NAMED, { user: "appuser" });
  yield* control.setImageFile(
    NAMED,
    "/etc/passwd",
    "root:x:0:0:root:/root:/bin/sh\nappuser:x:1001:1001::/app:/sbin/nologin\n",
  );
  yield* control.setImageFile(NAMED, "/etc/group", "root:x:0:\nappgroup:x:1001:\n");
});

/** The named image declares and holds `VOLUME /app/data`: a volume mounted there is seeded from it. */
export const seedsData = Effect.gen(function* () {
  const control = yield* FakeEngine.FakeEngineControl;
  const engine = yield* Engine;
  const image = yield* Effect.orDie(engine.inspectImage(NAMED));
  const digest = yield* Effect.fromNullishOr(image.repoDigests[0]);
  yield* control.declareVolumes(digest, ["/app/data"]);
  yield* control.setImageDir(digest, "/app/data");
});

export interface Node {
  readonly send: Send;
  readonly cookie: string;
  readonly admin: PrincipalLoader.Principal;
  readonly org: Ids.OrgId;
  readonly project: Catalog.Project;
  readonly volume: Runtime.Volume;
  readonly revision: Ids.RecipeRevisionId;
}

export const volumeIn = Effect.fn("volumeIn")(function* (
  node: Pick<Node, "send" | "cookie" | "admin">,
  project: Ids.ProjectId,
  name: string,
  workerImage = WORKER,
  options: { readonly shareGroupGid?: number; readonly capBytes?: number } = {},
) {
  const volume = yield* node
    .send(`/v1/projects/${project}/volumes`, {
      method: "POST",
      cookie: node.cookie,
      json: { name, capBytes: 64 * MiB, ownerUid: 1000, ownerGid: 1000, ...options },
    })
    .pipe(Effect.flatMap((sent) => as(Runtime.Volume)(sent.json)));
  const readDb = yield* ReadDb;
  const record = yield* readDb.read(VolumeRows.fetchVolume(volume.id));
  const operationRunner = yield* OperationRunner;
  const preparing = yield* VolumeProvisioner.prepare(node.admin, record, { workerImage });
  const prepared = yield* operationRunner.awaitOperation(preparing);
  assert.strictEqual(prepared.state, "done", prepared.error ?? "");
  return volume;
});

export const signedIn = Effect.fn("signedIn")(function* (name: string) {
  const { send } = yield* harnessOf(Assembly.buildRouter(ROUTER_OPTIONS), Layer.empty);
  const authenticator = yield* Authenticator;
  const code = yield* authenticator.createBootstrapToken;
  const made = yield* send("/v1/auth/bootstrap", {
    method: "POST",
    json: {
      token: Redacted.value(code),
      username: ADMIN.username,
      password: PASSWORD,
      organisationName: ADMIN.organisationName,
      budget: ADMIN.budget,
    },
  });
  assert.strictEqual(made.status, 201);
  const { organisationId: org } = yield* as(Access.Bootstrapped)(made.json);
  const login = yield* send("/v1/auth/login", {
    method: "POST",
    json: { username: ADMIN.username, password: PASSWORD },
  });
  const session = yield* as(Access.SignedIn)(login.json);
  const cookie = sessionOf(login).value;
  const project = yield* send(`/v1/orgs/${org}/projects`, {
    method: "POST",
    cookie,
    json: { name },
  }).pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
  const admin: PrincipalLoader.Principal = { kind: "session", id: session.sessionId };
  return { send, cookie, admin, org, project };
});

export const recipeOf = (
  node: Pick<Node, "send" | "cookie">,
  recipe: { readonly slug: string; readonly name: string; readonly yaml: string },
) =>
  node.send("/v1/recipes", { method: "POST", cookie: node.cookie, json: recipe }).pipe(
    Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)),
    Effect.map((recipe) => recipe.latestRevision.id),
  );

export const setUp = Effect.fn("setUp")(function* () {
  const signed = yield* signedIn("games");
  const volume = yield* volumeIn(signed, signed.project.id, "world");
  const revision = yield* recipeOf(signed, { slug: "paper", name: "Paper", yaml: RECIPE });
  const node: Node = { ...signed, volume, revision };
  return node;
});

export const unitOf = (node: Pick<Node, "send" | "cookie">, unit: Ids.UnitId) =>
  node.send(`/v1/units/${unit}`, { cookie: node.cookie }).pipe(
    Effect.flatMap((sent) => as(Catalog.UnitSnapshot)(sent.json)),
    Effect.map((snapshot) => snapshot.unit),
  );

export const done = Effect.fn("done")(function* (operationId: Ids.OperationId) {
  const ended = yield* (yield* OperationRunner).awaitOperation(operationId);
  assert.strictEqual(ended.state, "done", ended.error ?? "");
  return ended;
});

const changeOf = Effect.fn("changeOf")(function* (sent: Sent, status: 200 | 201) {
  const sentBody = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, status, sentBody);
  const change = yield* as(Catalog.UnitChange)(sent.json);
  if (change.operationId !== null) yield* done(change.operationId);
  return change;
});

export const created = Effect.fn("created")(function* (
  node: Pick<Node, "send" | "cookie" | "project">,
  json: unknown,
  project: Ids.ProjectId = node.project.id,
) {
  const sent = yield* node.send(`/v1/projects/${project}/units`, {
    method: "POST",
    cookie: node.cookie,
    json,
  });
  const change = yield* changeOf(sent, 201);
  return yield* unitOf(node, change.unit.id);
});

export const edited = Effect.fn("edited")(function* (
  node: Pick<Node, "send" | "cookie">,
  unit: Ids.UnitId,
  json: Readonly<Record<string, unknown>>,
) {
  const { revision } = yield* unitOf(node, unit);
  const sent = yield* node.send(`/v1/units/${unit}`, {
    method: "PATCH",
    cookie: node.cookie,
    json: { revision, ...json },
  });
  const change = yield* changeOf(sent, 200);
  return yield* unitOf(node, change.unit.id);
});

export const powered = Effect.fn("powered")(function* (
  node: Pick<Node, "send" | "cookie">,
  unit: Ids.UnitId,
  action: "start" | "stop" | "restart",
) {
  const sent = yield* node.send(`/v1/units/${unit}/actions/${action}`, {
    method: "POST",
    cookie: node.cookie,
  });
  const sentBody = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 200, sentBody);
  if (action !== "stop") yield* TestLifecycle.started(unit);
  return yield* unitOf(node, unit);
});

export const recipeRun = Effect.fn("recipeRun")(function* (
  node: Pick<Node, "send" | "cookie">,
  unit: Ids.UnitId,
  phase: "install" | "update" | "reinstall",
) {
  const sent = yield* node.send(`/v1/units/${unit}/actions/${phase}`, {
    method: "POST",
    cookie: node.cookie,
  });
  const sentBody = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 202, sentBody);
  const { operationId } = yield* decodeAccepted(sent.json);
  return operationId;
});

export const restoreOf = Effect.fn("restoreOf")(function* (
  node: Pick<Node, "send" | "cookie">,
  backup: Ids.BackupId,
  keepStopped = false,
) {
  const sent = yield* node.send(`/v1/backups/${backup}/restore`, {
    method: "POST",
    cookie: node.cookie,
    json: { keepStopped },
  });
  const sentBody = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 202, sentBody);
  const { operationId } = yield* decodeAccepted(sent.json);
  return operationId;
});

export const unitNamed = Effect.fn("unitNamed")(function* (node: Node, name: string) {
  const listed = yield* node
    .send(`/v1/projects/${node.project.id}/units`, { cookie: node.cookie })
    .pipe(Effect.flatMap((sent) => as(Catalog.UnitList)(sent.json)));
  return Arr.findFirst(listed.units, (unit) => unit.name === name);
});

export const theGame = (node: Node) =>
  Effect.flatMap(unitNamed(node, "paper"), (unit) => unit.pipe(Effect.fromOption, Effect.orDie));

export const game = (node: Node) => ({
  name: "paper",
  kind: "game",
  recipeRevisionId: node.revision,
  mounts: [{ volumeId: node.volume.id, target: "/data" }],
  variables: [{ key: "RCON_PASSWORD", kind: "secret", value: "hunter2" }],
  start: true,
});
