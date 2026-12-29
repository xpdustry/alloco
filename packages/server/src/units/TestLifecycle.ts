/** Full fake-node harness up through `units/` (temp SQLite, `FakeEngine`, `FakeHost`, fake Caddy). */
import { Ownership, Access, Ids, type System } from "@alloco/contract";
import type * as EventBus from "@alloco/core/events/EventBus.ts";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { type Logger, silent } from "@alloco/core/observability/Logger.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import * as ConsoleBrokerLayer from "@alloco/runtime/console/ConsoleBroker.ts";
import * as BuildOutput from "@alloco/runtime/engine/BuildOutput.ts";
import type { Resolved } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { ContainerId, type ExecSpec } from "@alloco/runtime/engine/EngineTypes.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import { type FakeExec, FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import * as Masking from "@alloco/runtime/engine/Masking.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as QuotaGuard from "@alloco/runtime/host/QuotaGuard.ts";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { Principal } from "#access/PrincipalLoader.ts";
import { bootstrapped } from "#access/TestAccess.ts";
import * as Backups from "#backups/Backups.ts";
import * as BackupSteps from "#backups/BackupSteps.ts";
import * as BackupStore from "#backups/store/BackupStore.ts";
import * as BuildDisks from "#builds/BuildDisks.ts";
import * as BuildLogs from "#builds/BuildLogs.ts";
import * as BuildSteps from "#builds/BuildSteps.ts";
import * as FakeBuildKit from "#builds/FakeBuildKit.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import { UnitSpec } from "#catalog/UnitRows.ts";
import type * as CaddySync from "#domains/CaddySync.ts";
import { writeCheckpoint } from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import { StepFailed } from "#ops/OperationErrors.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import { TestOperationRunner } from "#ops/TestOperationRunner.ts";
import * as TestOps from "#ops/TestOps.ts";
import * as FileSteps from "#storage/files/FileSteps.ts";
import * as StorageLayer from "#storage/StorageLayer.ts";
import * as UnitFiles from "#storage/UnitFiles.ts";
import * as VolumeMounts from "#storage/VolumeMounts.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import * as VolumeSteps from "#storage/VolumeSteps.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as DiscordDelivery from "#system/discord/DiscordDelivery.ts";
import * as FakeDiscord from "#system/discord/FakeDiscord.ts";

import * as ConsoleAttach from "./ConsoleAttach.ts";
import { EngineAvailability } from "./EngineAvailability.ts";
import { EngineWatcher } from "./EngineWatcher.ts";
import * as RunLines from "./RunLines.ts";
import * as StartSettings from "./StartSettings.ts";
import * as UnitProbes from "./UnitProbes.ts";
import { UnitReconciler, type UnitView } from "./UnitReconciler.ts";
import * as UnitsLayer from "./UnitsLayer.ts";
import { UnitSteps } from "./UnitSteps.ts";

const VOLUMES = "/srv/alloco/volumes";
export const MANAGED = "/srv/alloco/managed";
const IMAGE = "registry.example/paper@sha256:abc";
const WORKER = "alloco/alloco:1";
const ADMIN_SOCKET = "/run/alloco/gateway/admin.sock";
const PANEL_PORT = 4180;

const STUCK = "test.stuck";

export type Helpers = (
  resolved: Resolved,
) => Effect.Effect<{ readonly exitCode: number; readonly logs: string }>;

/** The engine and host a node runs on. */
export const machine = Layer.merge(FakeEngine.layer(), FakeHost.layer);

export interface Options {
  /** The machine the node boots on, its own unless given. */
  readonly outside?: Layer.Layer<Layer.Success<typeof machine>>;
  /** Stands between the node and its engine. */
  readonly gate?: Layer.Layer<Engine, never, Engine>;
  readonly logger?: Layer.Layer<Logger>;
  /** Where the node keeps its backups, beside its store unless given. */
  readonly backupsDir?: string;
  readonly ring?: EventBus.Options;
  /** Scripts helper container exits; if omitted, helpers stay running until stopped. */
  readonly helpers?: Helpers;
  readonly records?: Map<string, ReadonlyArray<string>>;
  readonly probes?: boolean;
  /** What `tcp` and `http` readiness checks answer; every port accepts unless given. */
  readonly readiness?: UnitProbes.Probe;
  /** The gateway's periodic pass, off unless a test watches for it. */
  readonly checkEvery?: CaddySync.CaddySyncOptions["checkEvery"];
}

const workersOf = ({ gate, helpers, outside = machine }: Options) =>
  helpers === undefined
    ? TestOps.workersOn.pipe(Layer.provideMerge(gate ?? Layer.empty), Layer.provideMerge(outside))
    : TestOps.scriptedWorkers(helpers).pipe(Layer.provideMerge(FakeHost.layer));

const backupsDirOf = (directory: string) => `${directory}/backups`;

export const zone = (directory: string, options: Options) => {
  const backupsDir = options.backupsDir ?? backupsDirOf(directory);
  const lifecycle = {
    managedDir: MANAGED,
    volumesDir: VOLUMES,
    backupsDir,
    ...(options.probes === true ? { workerImage: WORKER } : {}),
    probe: options.readiness ?? UnitProbes.accepting,
  };
  return Layer.mergeAll(
    UnitsLayer.top(lifecycle),
    UnitFiles.layer({ volumesDir: VOLUMES, workerImage: WORKER }),
    Backups.layer({ workerImage: WORKER, backupsDir, volumesDir: VOLUMES }),
    ConsoleAttach.layerWith({ recheckEvery: null }),
    RunLines.layer,
    DiscordDelivery.layer.pipe(Layer.provide(FakeDiscord.client)),
  ).pipe(
    Layer.provideMerge(
      TestOps.operationRunner(
        Effect.gen(function* () {
          const volumes = yield* VolumeSteps.VolumeSteps;
          const files = yield* FileSteps.steps;
          const backups = yield* BackupSteps.BackupSteps;
          const builds = yield* BuildSteps.BuildSteps;
          const units = yield* UnitSteps;
          return {
            steps: {
              ...volumes.steps,
              ...files,
              ...backups.steps,
              ...builds.steps,
              ...units.steps,
              [STUCK]: {
                destructive: true,
                run: () => Effect.fail(StepFailed.make({ reason: "stuck" })),
              },
            },
          };
        }),
      ),
    ),
    Layer.provideMerge(BackupSteps.layer({ volumesDir: VOLUMES, backupsDir })),
    Layer.provideMerge(BuildSteps.layer({ workerImage: WORKER, checkHealth: Effect.void })),
    Layer.provideMerge(UnitsLayer.core(lifecycle)),
    Layer.provideMerge(BuildDisks.layer({ volumesDir: VOLUMES })),
    Layer.provideMerge(ConsoleBrokerLayer.layer({ consoleDir: `${directory}/console` })),
    Layer.provideMerge(StorageLayer.layer({ volumesDir: VOLUMES, managedDir: MANAGED })),
    Layer.provideMerge(QuotaGuard.layer),
    Layer.provideMerge(BackupStore.layer.pipe(Layer.provide(Client.layer))),
    Layer.provideMerge(
      TestCatalog.gateway({
        adminSocket: ADMIN_SOCKET,
        panelPort: PANEL_PORT,
        records: options.records ?? new Map(),
        ...(options.checkEvery === undefined ? {} : { checkEvery: options.checkEvery }),
      }),
    ),
    Layer.provideMerge(TestCatalog.zone(directory, options.ring ?? {})),
    Layer.provideMerge(Layer.mergeAll(FakeBuildKit.layer, BuildLogs.layer, BuildOutput.layerNone)),
    Layer.provideMerge(workersOf(options)),
    Layer.provideMerge(FakeDiscord.layer),
    Layer.provideMerge(options.logger ?? silent),
  );
};

export interface World {
  readonly admin: Principal;
  readonly org: Ids.OrgId;
}

/** Puts `image` in the fake engine, so an edit can pin it. */
export const addImage = (image: string) =>
  Effect.flatMap(FakeEngineControl, (control) => control.addImage(image));

const enginePass = Effect.flatMap(EngineWatcher, (watcher) => watcher.onEngineBack);

/** The engine answers and has every volume: what a full engine pass finds on a fresh node. */
export const recovered = Effect.flatMap(EngineAvailability, (phase) =>
  Effect.andThen(phase.tell("full"), phase.tell("recovered")),
);

/** A data directory for one node, with its place for backups. */
export const dataDir = Effect.gen(function* () {
  const directory = yield* TestStore.dataDir;
  yield* (yield* FileSystem.FileSystem).makeDirectory(backupsDirOf(directory));
  return directory;
});

export const bare = Effect.fn("TestLifecycle.bare")(function* <A, E, R>(
  test: Effect.Effect<A, E, R>,
  options: Options = {},
) {
  const directory = yield* dataDir;
  return yield* Effect.gen(function* () {
    const control = yield* FakeEngineControl;
    yield* control.addImage(IMAGE);
    yield* control.addImage(WORKER);
    yield* (yield* UnitReconciler).boot;
    yield* enginePass;
    return yield* test;
  }).pipe(TestStore.boot(zone(directory, options)));
});

export const world = <A, E, R>(test: (world: World) => Effect.Effect<A, E, R>, options?: Options) =>
  bare(Effect.flatMap(bootstrapped, test), options);

export const engineDown = Effect.andThen(
  Effect.flatMap(FakeEngineControl, (control) => control.disconnect),
  enginePass,
);

export const engineUp = Effect.andThen(
  Effect.flatMap(FakeEngineControl, (control) => control.reconnect),
  enginePass,
);

/** Gives the engine's host `cpus` CPUs and `memoryMiB` of memory. */
export const engineHost = (cpus: number, memoryMiB: number) =>
  Effect.flatMap(FakeEngineControl, (control) =>
    control.setCapacity({ ncpu: cpus, memTotalBytes: memoryMiB * 1024 * 1024 }),
  );

const encodeSpec = Schema.encodeEffect(Schema.fromJsonString(UnitSpec));

export const SPEC: UnitSpec = {
  image: "registry.example/paper:1.21",
  user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
  cmd: ["java", "-jar", "paper.jar"],
  workingDir: "/data",
  console: true,
  stopGraceSeconds: 30,
};

export const desireSpec = Effect.fn("TestLifecycle.desireSpec")(function* (
  unitId: Ids.UnitId,
  spec = SPEC,
  revision: Ids.RecipeRevisionId | null = null,
) {
  const id = yield* Ids.make("spc");
  const json = yield* Effect.orDie(encodeSpec(spec));
  yield* TestStore.write(
    WriteSql.use((sql) =>
      Effect.andThen(
        sql`
          INSERT INTO effective_spec
            (id, unit_id, image_ref, image_digest, spec_json, hash, recipe_revision_id, created_at)
          VALUES (${id}, ${unitId}, ${spec.image}, ${IMAGE}, ${json}, ${`hash-${id}`}, ${revision}, 0)
        `,
        sql`UPDATE unit SET desired_spec_id = ${id} WHERE id = ${unitId}`,
      ),
    ),
  );
  return id;
});

export const desire = (
  unitId: Ids.UnitId,
  recipeRevision: Ids.RecipeRevisionId | null = null,
  readiness?: UnitSpec["readiness"],
) => desireSpec(unitId, readiness === undefined ? SPEC : { ...SPEC, readiness }, recipeRevision);

export const expectValue = <A, E, R>(
  read: Effect.Effect<A, E, R>,
  expected: NoInfer<A>,
  message?: string,
) => Effect.map(read, (actual) => assert.deepStrictEqual(actual, expected, message));

const startSettings = Effect.fn("TestLifecycle.startSettings")(function* (
  edit: Partial<System.StartSettings>,
) {
  const commits = yield* CommitCoordinator;
  yield* commits.commit(
    Effect.gen(function* () {
      const settings = yield* StartSettings.readRevised;
      yield* Effect.orDie(StartSettings.write({ ...settings, ...edit }, 0));
      return { result: undefined };
    }),
  );
});

export const limitStarts = (maxConcurrentStarts: number) => startSettings({ maxConcurrentStarts });

/** Starts a legacy-named duplicate container for `unitId`, then removes the recorded container. */
export const replaceWithStray = Effect.fn("TestLifecycle.replaceWithStray")(function* (
  unitId: Ids.UnitId,
  recordedId: ContainerId,
) {
  const engine = yield* Engine;
  const recorded = yield* engine.inspectContainer(recordedId);
  const stray = yield* engine.createContainer({
    name: objectName(engine.installation, unitId),
    kind: "server",
    image: recorded.image,
    labels: { [Label.unit]: unitId },
    resources: { cpuMillis: 100, memoryBytes: 64 * 1024 * 1024 },
    user: SPEC.user,
    network: { mode: "none" },
  });
  yield* engine.startContainer(stray);
  yield* engine.removeContainer(recorded.id, { force: true });
});

export const engineVolume = (
  volumeId: Ids.VolumeId,
  name?: string,
): Effect.Effect<string, never, Engine> =>
  Effect.flatMap(Engine, (engine) =>
    engine
      .createVolume({
        name: name ?? objectName(engine.installation, volumeId),
        kind: "volume",
        labels: { [Label.volume]: volumeId },
      })
      .pipe(
        Effect.orDie,
        Effect.map((made) => made.name),
      ),
  );

const preparedState = (
  volumeId: Ids.VolumeId,
): Effect.Effect<VolumeRows.Preparation, never, Engine> =>
  Effect.map(engineVolume(volumeId), (name) => ({
    directory: true,
    quota: "soft",
    engineVolume: name,
    seed: "skipped",
    handOver: true,
    permissions: "skipped",
  }));

export const prepareVolume = Effect.fn("TestLifecycle.prepareVolume")(function* (
  volume: VolumeRows.VolumeRecord,
  prepared: boolean = true,
) {
  const directory = volume.allocation?.directory ?? "";
  const host = yield* FakeHostControl;
  yield* host.addDirectory(directory);
  if (volume.allocation !== null) {
    const done = prepared ? yield* preparedState(volume.id) : { directory: true };
    yield* TestStore.write(VolumeRows.recordPreparation(volume.allocation.id, done));
  }
  return directory;
});

export const mount = Effect.fn("TestLifecycle.mount")(function* (
  unitId: Ids.UnitId,
  volumeId: Ids.VolumeId,
  target: string,
) {
  const commits = yield* CommitCoordinator;
  const volume = yield* commits.commit(
    Effect.map(
      VolumeMounts.attachMount({
        unitId,
        volumeId,
        target,
        readOnly: false,
        user: { uid: 1000, gid: 1000 },
        shareGroupGid: null,
      }),
      (attached) => ({ result: attached }),
    ),
  );
  return yield* prepareVolume(volume);
});

export const holds = Effect.fn("TestLifecycle.holds")(function* (
  volumeId: Ids.VolumeId,
  bytesUsed: number,
) {
  const readDb = yield* ReadDb;
  const volume = yield* readDb.read(VolumeRows.fetchVolume(volumeId));
  const directory = yield* prepareVolume(volume);
  const host = yield* FakeHostControl;
  yield* host.setUsage(directory, { bytesUsed, inodesUsed: 1 });
  yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
  return directory;
});

export const writeFile = Effect.fn("TestLifecycle.writeFile")(function* (
  path: string,
  content: string | Uint8Array,
) {
  const host = yield* FakeHostControl;
  yield* host.addFile(
    path,
    typeof content === "string" ? new TextEncoder().encode(content) : content,
  );
});

export const removeOnHost = (path: string) =>
  Effect.flatMap(Host, (host) => {
    const at = path.lastIndexOf("/");
    return Effect.asVoid(host.removePath(path.slice(0, at), path.slice(at + 1)));
  });

/**
 * An operation waiting on a person: a restart of `unitId`, or with `backingUp` a backup of that
 * volume filed on `scope`, checked as a real one is.
 */
export const stuckOperation = Effect.fn("TestLifecycle.stuckOperation")(function* (
  principal: Principal,
  unitId: Ids.UnitId,
  backingUp?: { readonly volume: Ids.VolumeId; readonly scope: Access.TenantScope },
) {
  const operationRunner = yield* TestOperationRunner;
  const steps = [{ tag: STUCK, input: null }];
  const id = yield* backingUp === undefined
    ? operationRunner.submit(
        principal,
        "power.restart",
        { unit: unitId },
        { kind: "test", scope: Access.unitScope(unitId), steps, locks: [Locks.unitLock(unitId)] },
      )
    : operationRunner.submit(
        principal,
        "backup.create",
        { volume: backingUp.volume },
        {
          kind: "test",
          scope: backingUp.scope,
          steps,
          locks: [Locks.volumeLock(backingUp.volume)],
          requiredChecks: [{ action: "power.restart", targets: { unit: unitId } }],
        },
      );
  yield* operationRunner.awaitOperation(id);
  return id;
});

/** An operation waiting on a person, filed on the node as the node's own upkeep is. */
export const stuckOnNode = Effect.fn("TestLifecycle.stuckOnNode")(function* (principal: Principal) {
  const operationRunner = yield* TestOperationRunner;
  const id = yield* operationRunner.submit(
    principal,
    "gateway.reconcile",
    {},
    { kind: "test", scope: "node", steps: [{ tag: STUCK, input: null }] },
  );
  yield* operationRunner.awaitOperation(id);
  return id;
});

/** Give the stuck test operation a finished worker without running a container. */
export const recordWorkerLog = (operation: Ids.OperationId, logs: string) =>
  CommitCoordinator.use((commits) =>
    commits.commit(
      Effect.as(
        writeCheckpoint(operation, 0, {
          input: null,
          worker: {
            phase: "exited",
            containerId: ContainerId.make("worker"),
            exitCode: 0,
            logs: Masking.ownText(logs),
          },
        }),
        { result: undefined },
      ),
    ),
  );

export type Container = ContainerId;

export const containerOf = Effect.fn("TestLifecycle.containerOf")(function* (unitId: Ids.UnitId) {
  const readDb = yield* ReadDb;
  const row = yield* readDb.read(
    ReadSql.use((sql) =>
      sql`SELECT applied_container_id AS id FROM unit WHERE id = ${unitId}`.pipe(
        Rows.one(Schema.Struct({ id: Schema.NullOr(Schema.String) })),
      ),
    ),
  );
  if (row.id === null) return yield* Effect.die(`${unitId} never ran`);
  return ContainerId.make(row.id);
});

export const print = (container: ContainerId, text: string) =>
  Effect.flatMap(FakeEngineControl, (control) =>
    control.writeOutput(container, { stream: "stdout", chunk: new TextEncoder().encode(text) }),
  );

export const exits = (
  container: ContainerId,
  outcome: { readonly exitCode: number; readonly oomKilled?: boolean },
) => Effect.flatMap(FakeEngineControl, (control) => control.exit(container, outcome));

export const started = Effect.fn("TestLifecycle.started")(function* (unitId: Ids.UnitId) {
  yield* unitIs(
    unitId,
    (unit) =>
      !unit.starting &&
      ((unit.run !== null && unit.state === "running") ||
        unit.state === "stopped" ||
        unit.state === "halted"),
  );
  yield* recorded;
  return yield* containerOf(unitId);
});

export const unitIs = (unitId: Ids.UnitId, check: (unit: UnitView) => boolean) =>
  Effect.flatMap(UnitReconciler, (reconciler) =>
    reconciler.changes.pipe(
      Stream.filterMap((views) => {
        const unit = views.get(unitId);
        return unit !== undefined && check(unit) ? Result.succeed(unit) : Result.fail(undefined);
      }),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
  );

export const startNow = (unitId: Ids.UnitId) =>
  Effect.flatMap(UnitReconciler, (reconciler) =>
    reconciler.startFor(unitId, { operationId: null }),
  );

export const stopNow = (principal: Principal, unitId: Ids.UnitId) =>
  Effect.flatMap(UnitReconciler, (reconciler) => reconciler.stop(principal, unitId));

/** Waits out the back-off of a server that just crashed, `delayMs` to the millisecond. */
export const restartsAfter = Effect.fn("TestLifecycle.restartsAfter")(function* (
  unitId: Ids.UnitId,
  delayMs: number,
) {
  yield* unitIs(unitId, (unit) => unit.run === null && unit.state === "starting");
  yield* TestClock.adjust(delayMs - 1);
  yield* recorded;
  yield* unitIs(unitId, (unit) => unit.run === null);
  yield* TestClock.adjust(1);
  return yield* started(unitId);
});

const RECORDED_ROUNDS = 12;

/**
 * Passes over every unit until a round changes nothing: an automatic start takes a pass to queue,
 * one to start once the node grants it a slot, and its dependents the same after it.
 */
export const recorded = Effect.gen(function* () {
  const reconciler = yield* UnitReconciler;
  let before = "";
  for (let round = 0; round < RECORDED_ROUNDS; round += 1) {
    yield* reconciler.boot;
    const views = yield* reconciler.views;
    yield* Effect.forEach(views.keys(), (unitId) => reconciler.reconcile(unitId), {
      concurrency: 1,
      discard: true,
    });
    const after = Arr.join(
      Arr.map(
        Array.from((yield* reconciler.views).values()),
        (unit) => `${unit.unitId} ${unit.state} ${unit.cause} ${unit.run?.runId} ${unit.readyAt}`,
      ),
      "\n",
    );
    if (after === before) return;
    before = after;
  }
});

/** Decides what each later command run in a container prints and how it ends. */
export const scriptExec = (script: (spec: ExecSpec) => FakeExec) =>
  Effect.flatMap(FakeEngineControl, (control) => control.scriptExec(script));

/** Every command run in a container so far, oldest first. */
export const execs = Effect.flatMap(FakeEngineControl, (control) => control.execs);

export const stdinOf = (container: ContainerId) =>
  Effect.flatMap(FakeEngineControl, (control) =>
    Effect.map(control.stdinOf(container), (chunks) =>
      chunks.map((chunk) => new TextDecoder().decode(chunk)).join(""),
    ),
  );

export const GRACEFUL_RECIPE = `
slug: graceful
name: Graceful
runtime:
  image: ${IMAGE}
  user: { uid: 1000, gid: 1000 }
  cmd: [java, -jar, paper.jar]
  workingDir: /data
  console: true
volumes:
  - { name: world, target: /data }
install:
  - name: Download
    shell: { script: "echo installing" }
lifecycle:
  save: { command: save alloco, doneLine: "Saved to ", timeoutMs: 5000 }
  stop: [exit]
`;

export const recipeRevision = Effect.fn("TestLifecycle.recipeRevision")(function* (
  yaml: string = GRACEFUL_RECIPE,
) {
  const recipe = yield* Ids.make("rcp");
  const revision = yield* Ids.make("rcv");
  const commits = yield* CommitCoordinator;
  yield* commits.commit(
    WriteSql.use((sql) =>
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO recipe (id, slug, name, created_at, updated_at)
          VALUES (${recipe}, ${recipe.replace("_", "-")}, 'Graceful', 0, 0)
        `;
        yield* sql`
          INSERT INTO recipe_revision (id, recipe_id, number, yaml, hash, created_at)
          VALUES (${revision}, ${recipe}, 1, ${yaml}, ${`hash-${revision}`}, 0)
        `;
        return { result: undefined };
      }),
    ),
  );
  return revision;
});

export const toldOnStdin = (container: ContainerId, text: string, from = 0) =>
  stdinOf(container).pipe(
    Effect.tap(() => Effect.yieldNow),
    Effect.repeat({ until: (written) => written.slice(from).includes(text) }),
    Effect.asVoid,
  );

const answer = Effect.fn("TestLifecycle.answer")(function* (
  container: ContainerId,
  from: number,
  options: { readonly saves: boolean; readonly exits: boolean },
) {
  yield* toldOnStdin(container, "save alloco\n", from);
  if (options.saves) yield* print(container, "Saved to world\n");
  yield* toldOnStdin(container, "exit\n", from);
  if (options.exits) yield* exits(container, { exitCode: 0 });
});

export const obeys = (
  container: ContainerId,
  options: { readonly saves: boolean; readonly exits: boolean },
) =>
  Effect.flatMap(stdinOf(container), (written) =>
    Effect.forkScoped(answer(container, written.length, options)),
  );

export const backedUp = Effect.fn("TestLifecycle.backedUp")(function* (volumeId: Ids.VolumeId) {
  const readDb = yield* ReadDb;
  const volume = yield* readDb.read(VolumeRows.fetchVolume(volumeId));
  const id = yield* Ids.make("bak");
  const commits = yield* CommitCoordinator;
  yield* commits.commit(
    WriteSql.use((sql) =>
      Effect.as(
        sql`
        INSERT INTO backup
          (id, project_id, backup_policy_id, volume_id, volume_name, destination_json, kind,
            format, object_key, state, size_bytes, sha256, created_at, finished_at)
        VALUES (${id}, ${volume.projectId}, NULL, ${volume.id}, ${volume.name}, '{"kind":"local"}',
          'manual', 'tar',
          ${`${volume.id}/${id}.tar`}, 'done', 10, ${"0".repeat(64)}, 0, 0)
      `,
        { result: undefined },
      ),
    ),
  );
  return id;
});

export const onHost = Effect.fn("TestLifecycle.onHost")(function* (path: string) {
  const host = yield* FakeHostControl;
  const found = yield* host.entry(path);
  if (found?.type === "file") return new TextDecoder().decode(found.content);
  return found?.type;
});

export const prepare = Effect.fn("TestLifecycle.prepare")(function* (
  principal: Principal,
  volumeId: Ids.VolumeId,
) {
  const readDb = yield* ReadDb;
  const volume = yield* readDb.read(VolumeRows.fetchVolume(volumeId));
  const operation = yield* VolumeSteps.prepare(principal, volume, {
    workerImage: WORKER,
  });
  const operationRunner = yield* OperationRunner;
  yield* operationRunner.awaitOperation(operation);
});

const consoleWhen = Effect.fn("TestLifecycle.consoleWhen")(function* (
  unitId: Ids.UnitId,
  done: (active: Option.Option<{ readonly containerId: ContainerId }>) => boolean,
) {
  const broker = yield* ConsoleBroker;
  const active = yield* broker.active(unitId).pipe(
    Effect.tap(() => Effect.yieldNow),
    Effect.repeat({ until: done, times: 10_000 }),
  );
  return done(active) ? active : yield* Effect.die(`the console of ${unitId} never settled`);
});

export const consoleAttached = (unitId: Ids.UnitId) =>
  Effect.flatMap(consoleWhen(unitId, Option.isSome), (active) =>
    Option.match(active, {
      onNone: () => Effect.die(`${unitId} never attached`),
      onSome: Effect.succeed,
    }),
  );

export const consoleDetached = (unitId: Ids.UnitId) =>
  Effect.asVoid(consoleWhen(unitId, Option.isNone));

export const symlink = (path: string, target: string) =>
  Effect.flatMap(FakeHostControl, (host) => host.addSymlink(path, target));
