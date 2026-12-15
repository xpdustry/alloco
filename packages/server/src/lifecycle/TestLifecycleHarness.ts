import { Ownership, type Catalog, Ids } from "@alloco/contract";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AccessLayer from "#access/AccessLayer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import * as BuildDisks from "#builds/BuildDisks.ts";
import * as FakeBuildKit from "#builds/FakeBuildKit.ts";
import * as CatalogLayer from "#catalog/CatalogLayer.ts";
import { Projects } from "#catalog/Projects.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import { Units } from "#catalog/Units.ts";
import * as ConsoleBrokerLayer from "#console/ConsoleBroker.ts";
import { Engine } from "#engine/Engine.ts";
import { type EngineFailure } from "#engine/Errors.ts";
import * as FakeEngine from "#engine/FakeEngine.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import { objectName } from "#engine/Labels.ts";
import { ContainerId, type ContainerInspect, type EngineEvent } from "#engine/Objects.ts";
import * as EventBus from "#events/EventBus.ts";
import * as FakeCloudflareDns from "#gateway/FakeCloudflareDns.ts";
import * as FakeHost from "#host/FakeHost.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import * as QuotaGuard from "#host/QuotaGuard.ts";
import { Logger } from "#observability/Logger.ts";
import * as TestOps from "#ops/TestOps.ts";
import * as StorageLayer from "#storage/StorageLayer.ts";
import * as VolumeMounts from "#storage/VolumeMounts.ts";
import * as VolumeProvisioner from "#storage/VolumeProvisioner.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import * as Volumes from "#storage/Volumes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as CommitHooks from "#store/CommitHooks.ts";
import * as KeyRing from "#store/KeyRing.ts";
import * as Secrets from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteDb } from "#store/WriteDb.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import * as LifecycleLayer from "./LifecycleLayer.ts";
import * as TestLifecycle from "./TestLifecycle.ts";
import type * as UnitProbes from "./UnitProbes.ts";
import { type Activity, UnitReconciler, type UnitView } from "./UnitReconciler.ts";

export const MiB = 1024 * 1024;
export const GiB = 1024 * MiB;
const VOLUMES = "/srv/alloco/volumes";
export const MANAGED = "/srv/alloco/managed";
export const CGROUP = "/sys/fs/cgroup";
export const IMAGE = "registry.example/paper@sha256:abc";
export const WAIT_MS = 300_000;
const EIGHT_DAYS = 8 * 86_400_000;
export const RING_HORIZON_MS = 3_600_000;

/**
 * One-shot gates a test closes to hold an engine call where it is, and one-shot effects a test
 * runs right after one returns.
 */
interface Hooks {
  readonly start: Ref.Ref<Option.Option<Deferred.Deferred<void>>>;
  readonly info: Ref.Ref<Option.Option<Deferred.Deferred<void>>>;
  readonly createNetwork: Ref.Ref<Option.Option<Deferred.Deferred<void>>>;
  readonly afterCreate: Ref.Ref<Option.Option<Effect.Effect<void>>>;
  /** Runs right after `docker start` acted; its failure is the start's, as a lost response. */
  readonly afterStart: Ref.Ref<Option.Option<Effect.Effect<void, EngineFailure>>>;
  /** A container whose stats never answer. */
  readonly slowStats: Ref.Ref<Option.Option<ContainerId>>;
  /** Every events stream opened while set ends at once, as a daemon whose events keep failing. */
  readonly deadEvents: Ref.Ref<boolean>;
  /** While set, a subscription is taken and never answered, as a wedged daemon's. */
  readonly hangEvents: { on: boolean };
  /** `docker rename` of one container: lists show it under this name. */
  readonly renamed: { id: string | null; name: string };
  readonly inspect: Ref.Ref<
    Option.Option<{
      readonly id: ContainerId;
      readonly result: Effect.Effect<ContainerInspect, EngineFailure>;
    }>
  >;
  readonly beforeEvent: Ref.Ref<(event: EngineEvent) => Effect.Effect<void>>;
  readonly stopTimeouts: Array<number | undefined>;
}

const passGate = (gate: Ref.Ref<Option.Option<Deferred.Deferred<void>>>) =>
  Effect.flatMap(Ref.getAndSet(gate, Option.none()), (held) =>
    Option.isSome(held) ? Deferred.await(held.value) : Effect.void,
  );

const runHook = <E>(hook: Ref.Ref<Option.Option<Effect.Effect<void, E>>>) =>
  Effect.flatMap(Ref.getAndSet(hook, Option.none()), (due) =>
    Option.isSome(due) ? due.value : Effect.void,
  );

const gatedEngine = (hooks: Hooks) =>
  Layer.effect(
    Engine,
    Effect.map(Engine, (engine) =>
      Engine.of({
        ...engine,
        createNetwork: (spec) =>
          Effect.andThen(passGate(hooks.createNetwork), engine.createNetwork(spec)),
        createContainer: (spec) =>
          Effect.tap(engine.createContainer(spec), () => runHook(hooks.afterCreate)),
        startContainer: (id) =>
          passGate(hooks.start).pipe(
            Effect.andThen(engine.startContainer(id)),
            Effect.tap(() => runHook(hooks.afterStart)),
          ),
        stopContainer: (id, stop) =>
          Effect.andThen(
            Effect.sync(() => {
              hooks.stopTimeouts.push(stop?.timeoutSeconds);
            }),
            engine.stopContainer(id, stop),
          ),
        inspectContainer: (id) =>
          Effect.flatMap(Ref.get(hooks.inspect), (override) =>
            Option.isSome(override) && override.value.id === id
              ? override.value.result
              : engine.inspectContainer(id),
          ),
        info: Effect.andThen(passGate(hooks.info), engine.info),
        listContainers: (labels) =>
          Effect.map(engine.listContainers(labels), (found) =>
            Arr.map(found, (container) =>
              container.id === hooks.renamed.id
                ? { ...container, name: hooks.renamed.name }
                : container,
            ),
          ),
        events: (filters) =>
          Effect.flatMap(Ref.get(hooks.deadEvents), (dead) =>
            hooks.hangEvents.on
              ? Effect.never
              : dead
                ? Effect.succeed(Stream.empty)
                : Effect.map(
                    engine.events(filters),
                    Stream.mapEffect((event) =>
                      Ref.get(hooks.beforeEvent).pipe(
                        Effect.flatMap((hook) => hook(event)),
                        Effect.as({
                          ...event,
                          timeNano:
                            event.attributes["test.timeNano"] === undefined
                              ? event.timeNano
                              : BigInt(event.attributes["test.timeNano"]),
                        }),
                      ),
                    ),
                  ),
          ),
        stats: (id) =>
          Effect.flatMap(Ref.get(hooks.slowStats), (slow) =>
            Option.contains(slow, id) ? Effect.never : engine.stats(id),
          ),
      }),
    ),
  );

const recordingLogger = (logged: Ref.Ref<ReadonlyArray<string>>) =>
  Layer.succeed(
    Logger,
    Logger.of({ emit: (event) => Ref.update(logged, (all) => [...all, event]) }),
  );

const toRing = Layer.effect(
  CommitHooks.CommitHooks,
  Effect.map(EventBus.EventBus, (bus) => CommitHooks.CommitHooks.of({ onEvents: bus.publish })),
);

export const zone = (
  directory: string,
  hooks: Hooks,
  logged: Ref.Ref<ReadonlyArray<string>>,
  options: LifecycleLayer.Options,
  outside = Layer.merge(FakeEngine.layer(), FakeHost.layer),
) => {
  const ring = EventBus.layer();
  return LifecycleLayer.layer({ volumesDir: VOLUMES, cgroupRoot: CGROUP, ...options }).pipe(
    Layer.provideMerge(
      TestOps.operationRunner(
        Effect.map(VolumeProvisioner.VolumeProvisioner, (provisioner) => ({
          steps: provisioner.steps,
        })),
      ),
    ),
    Layer.provideMerge(
      Layer.merge(
        FakeBuildKit.layer,
        BuildDisks.layer({ volumesDir: VOLUMES, usernsRemapOffset: 0 }),
      ),
    ),
    Layer.provideMerge(ConsoleBrokerLayer.layer({ consoleDir: `${directory}/console` })),
    Layer.provideMerge(StorageLayer.layer({ volumesDir: VOLUMES, managedDir: MANAGED })),
    Layer.provideMerge(QuotaGuard.layer),
    Layer.provideMerge(
      TestCatalog.gateway({
        adminSocket: "/run/alloco/gateway/admin.sock",
        panelPort: 4180,
        records: new Map(),
      }),
    ),
    Layer.provideMerge(CatalogLayer.layer.pipe(Layer.provideMerge(FakeCloudflareDns.layer()))),
    Layer.provideMerge(TestCatalog.hostPorts),
    Layer.provideMerge(AccessLayer.layer({ passwordHash: TestAccess.CHEAP_PASSWORD_HASH })),
    Layer.provideMerge(Secrets.layer),
    Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
    Layer.provideMerge(TestStore.database(directory, toRing.pipe(Layer.provide(ring)))),
    Layer.provideMerge(ring),
    Layer.provideMerge(
      TestOps.workersOn.pipe(Layer.provideMerge(gatedEngine(hooks)), Layer.provideMerge(outside)),
    ),
    Layer.provideMerge(recordingLogger(logged)),
  );
};

interface Scene {
  readonly directory: string;
  readonly admin: Principal;
  readonly org: Ids.OrgId;
  readonly project: Catalog.Project;
  readonly hooks: Hooks;
  readonly logged: Effect.Effect<ReadonlyArray<string>>;
}

/** Every hook passing straight through. */
const idleHooks = Effect.gen(function* () {
  const hooks: Hooks = {
    start: yield* Ref.make(Option.none<Deferred.Deferred<void>>()),
    info: yield* Ref.make(Option.none<Deferred.Deferred<void>>()),
    createNetwork: yield* Ref.make(Option.none<Deferred.Deferred<void>>()),
    afterCreate: yield* Ref.make(Option.none<Effect.Effect<void>>()),
    afterStart: yield* Ref.make(Option.none<Effect.Effect<void, EngineFailure>>()),
    slowStats: yield* Ref.make(Option.none<ContainerId>()),
    deadEvents: yield* Ref.make(false),
    hangEvents: { on: false },
    renamed: { id: null, name: "" },
    inspect: yield* Ref.make(
      Option.none<{
        readonly id: ContainerId;
        readonly result: Effect.Effect<ContainerInspect, EngineFailure>;
      }>(),
    ),
    beforeEvent: yield* Ref.make<(event: EngineEvent) => Effect.Effect<void>>(() => Effect.void),
    stopTimeouts: [],
  };
  return hooks;
});

/** The engine and host a node runs on, kept across its reboots. */
const machine = Effect.map(
  Layer.build(Layer.merge(FakeEngine.layer(), FakeHost.layer)),
  Layer.succeedContext,
);

/**
 * What a SIGKILL leaves of the node in `directory`, put in `copy`: every committed write as of
 * this instant, no finalizer run, nothing buffered flushed. A new process boots from the copy.
 */
export const killedInto = Effect.fn("killedInto")(function* (directory: string, copy: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* (yield* WriteDb).backup(TestStore.databaseFile(copy));
  yield* fs.copyFile(TestStore.keyFile(directory), TestStore.keyFile(copy));
});

/** A node's first boot: bootstrapped, with one project, the supervisor hydrated and watching the engine. */
const arrived = Effect.fn("arrived")(function* (
  directory: string,
  hooks: Hooks,
  logged: Ref.Ref<ReadonlyArray<string>>,
) {
  const { admin, org } = yield* TestAccess.bootstrapped;
  const projects = yield* Projects;
  const project = yield* projects.create(admin, org, { name: "games" });
  const control = yield* FakeEngineControl;
  yield* control.addImage(IMAGE);
  const supervisor = yield* UnitReconciler;
  yield* supervisor.boot;
  const scene: Scene = { directory, admin, org, project, hooks, logged: Ref.get(logged) };
  return scene;
});

export const onNode = Effect.fn("onNode")(function* <A, E, R>(
  test: (scene: Scene) => Effect.Effect<A, E, R>,
  options: LifecycleLayer.Options = {},
) {
  const directory = yield* TestStore.dataDir;
  const hooks = yield* idleHooks;
  const logged = yield* Ref.make<ReadonlyArray<string>>([]);
  return yield* Effect.flatMap(arrived(directory, hooks, logged), test).pipe(
    TestStore.boot(zone(directory, hooks, logged, options)),
  );
});

/**
 * A node on a machine that outlives it: `boot` starts alloco on the same store, engine and host
 * each time, and `arrive`, run in the first boot, makes `onNode`'s scene.
 */
export const onMachine = Effect.fn("onMachine")(function* (options: LifecycleLayer.Options = {}) {
  const directory = yield* TestStore.dataDir;
  const hooks = yield* idleHooks;
  const logged = yield* Ref.make<ReadonlyArray<string>>([]);
  const outside = yield* machine;
  const boot = TestStore.boot(zone(directory, hooks, logged, options, outside));
  return { directory, hooks, logged, outside, boot, arrive: arrived(directory, hooks, logged) };
});

export const write = TestStore.write;

const encodeSpec = Schema.encodeEffect(Schema.fromJsonString(ContainerSpec.UnitSpec));

export const SPEC: ContainerSpec.UnitSpec = {
  image: "registry.example/paper:1.21",
  user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
  cmd: ["java", "-jar", "paper.jar"],
  workingDir: "/data",
  console: true,
  stopGraceSeconds: 30,
};

/** A spec planned for the unit, made its desired one. */
export const desire = Effect.fn("desire")(function* (
  unitId: Ids.UnitId,
  spec: ContainerSpec.UnitSpec = SPEC,
) {
  const id = yield* Ids.make("spc");
  const json = yield* Effect.orDie(encodeSpec(spec));
  yield* write(
    SqlClient.SqlClient.use((sql) =>
      Effect.andThen(
        sql`
        INSERT INTO effective_spec (id, unit_id, image_ref, image_digest, spec_json, hash, created_at)
        VALUES (${id}, ${unitId}, ${spec.image}, ${IMAGE}, ${json}, ${`hash-${id}`}, 0)
      `,
        sql`UPDATE unit SET desired_spec_id = ${id} WHERE id = ${unitId}`,
      ),
    ),
  );
  return id;
});

export const server = Effect.fn("server")(function* (
  scene: Scene,
  name: string,
  extra: Partial<Catalog.UnitCreate> = {},
) {
  const units = yield* Units;
  const unit = yield* units.create(scene.admin, scene.project.id, {
    name,
    kind: "game",
    limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 256 },
    ...extra,
  });
  yield* desire(unit.id);
  return unit;
});

/** A volume its preparation finished for, as a mount needs; `prepared: false` stops at the directory. */
export const volume = Effect.fn("volume")(function* (
  scene: Scene,
  name: string,
  capBytes = 64 * MiB,
  options: { readonly prepared?: boolean } = {},
) {
  const volumes = yield* Volumes.Volumes;
  const engine = yield* Engine;
  const host = yield* FakeHostControl;
  const created = yield* volumes.create(scene.admin, scene.project.id, {
    name,
    capBytes,
    ownerUid: 1000,
    ownerGid: 1000,
  });
  const directory = created.allocation?.directory ?? "";
  yield* host.addDirectory(directory);
  if (created.allocation !== null) {
    const allocationId = created.allocation.id;
    yield* Effect.flatMap(CommitCoordinator, (commits) =>
      commits.commit(
        Effect.as(
          VolumeRows.recordPreparation(
            allocationId,
            options.prepared === false
              ? { directory: true }
              : {
                  directory: true,
                  quota: "soft",
                  engineVolume: objectName(engine.installation, created.id),
                  seed: "skipped",
                  handOver: true,
                  permissions: "skipped",
                },
          ),
          { result: undefined },
        ),
      ),
    );
    if (options.prepared !== false) yield* TestLifecycle.engineVolume(created.id);
  }
  return { id: created.id, directory };
});

export const mount = (unitId: Ids.UnitId, volumeId: Ids.VolumeId, target: string) =>
  Effect.flatMap(CommitCoordinator, (commits) =>
    commits.commit(
      Effect.as(
        VolumeMounts.attachMount({
          unitId,
          volumeId,
          target,
          readOnly: false,
          user: { uid: 1000, gid: 1000 },
          shareGroupGid: null,
        }),
        { result: undefined },
      ),
    ),
  );

export const runtimeOf = Effect.fn("runtimeOf")(function* (unitId: Ids.UnitId) {
  const reconciler = yield* UnitReconciler;
  const found = yield* reconciler.view(unitId);
  assert.isTrue(Option.isSome(found));
  return Option.getOrThrow(found);
});

/** Waits until the unit's view shows what `check` looks for. */
export const unitIs = (unitId: Ids.UnitId, check: (unit: UnitView) => boolean) =>
  Effect.asVoid(TestLifecycle.unitIs(unitId, check));

/** The next activity the reconciler reports that `wanted` matches. */
export const awaitActivity = (
  subscription: PubSub.Subscription<Activity>,
  wanted: (activity: Activity) => boolean,
): Effect.Effect<Activity> =>
  PubSub.take(subscription).pipe(
    Effect.filterOrElse(wanted, () => awaitActivity(subscription, wanted)),
  );

/** Waits until the reconciler has observed every one of `containerIds` start, in any order. */
export const awaitStarted = (
  subscription: PubSub.Subscription<Activity>,
  containerIds: ReadonlyArray<string>,
): Effect.Effect<void> =>
  containerIds.length === 0
    ? Effect.void
    : Effect.flatMap(
        awaitActivity(
          subscription,
          (entry) =>
            entry._tag === "observed" &&
            entry.action === "start" &&
            containerIds.includes(entry.containerId),
        ),
        (entry) =>
          awaitStarted(
            subscription,
            containerIds.filter((id) => entry._tag !== "observed" || id !== entry.containerId),
          ),
      );

/** A start as alloco itself makes it, returning once it ran. */
export const startNow = (unitId: Ids.UnitId) =>
  Effect.flatMap(UnitReconciler, (reconciler) =>
    reconciler.startFor(unitId, { operationId: null }),
  );

export const stopNow = (unitId: Ids.UnitId) =>
  Effect.flatMap(UnitReconciler, (reconciler) =>
    reconciler.stopFor(unitId, { operationId: null, reason: "Stopped.", wanted: "stopped" }),
  );

export const containerOf = Effect.fn("containerOf")(function* (unitId: Ids.UnitId) {
  const unit = yield* runtimeOf(unitId);
  assert.isNotNull(unit.containerId);
  return ContainerId.make(unit.containerId ?? "");
});

export const { straysNow, recorded } = TestLifecycle;

export const check = <A, E, R>(effect: Effect.Effect<A, E, R>, assertion: (actual: A) => void) =>
  Effect.map(effect, assertion);

/** The one value a single-row, single-column statement reads. */
export const cell = <E, R>(read: Effect.Effect<ReadonlyArray<ReadonlyArray<unknown>>, E, R>) =>
  Effect.map(read, (found) => found[0]?.[0]);

export const runsOf = (unitId: Ids.UnitId) =>
  TestAccess.select`SELECT generation, cause, coalesce(cause IN ('crash', 'after OOM'), 0), 0 FROM run WHERE unit_id = ${unitId} ORDER BY generation`;

export const exactRuns = (unitId: Ids.UnitId) =>
  TestAccess.select`SELECT generation, exited_at IS NULL, cause, exit_code, oom_killed, 0 FROM run WHERE unit_id = ${unitId} ORDER BY generation`;

export const emitAt = (
  id: ContainerId,
  action: string,
  timeNano: bigint,
  attributes: Readonly<Record<string, string>>,
) =>
  Effect.flatMap(FakeEngineControl, (control) =>
    control.emit({
      type: "container",
      action,
      id,
      attributes: { ...attributes, "test.timeNano": String(timeNano) },
    }),
  );

/** What the budget counts for the unit now: `[cpuMillis, memoryMiB]`, or nothing. */
export const budgetOf = (unitId: Ids.UnitId) =>
  Effect.map(TestOps.budgetHolds, (holds) =>
    Arr.filterMap(holds, ([unit, cpu, memory]) =>
      unit === unitId ? Result.succeed([cpu, memory] as const) : Result.failVoid,
    ),
  );

export const historyOf = (unitId: Ids.UnitId) =>
  Effect.map(
    TestAccess.select`SELECT verb FROM history_entry WHERE unit_id = ${unitId} ORDER BY at, rowid`,
    Arr.map(([verb]) => verb),
  );

/** An operation in `needs_attention` holding the unit's lock, as one left mid-way would. */
export const holdByOperation = Effect.fn("holdByOperation")(function* (unitId: Ids.UnitId) {
  const operation = yield* Ids.make("op");
  const envelope = `{"input":null}`;
  yield* write(
    SqlClient.SqlClient.use((sql) =>
      Effect.andThen(
        sql`
        INSERT INTO operation (id, kind, actor, state, scope, input_json, created_at)
        VALUES (${operation}, 'update', 'system', 'needs_attention', ${`unit:${unitId}`},
          ${envelope}, 0)
      `,
        sql`INSERT INTO operation_lock (resource_key, operation_id, acquired_at) VALUES (${`unit:${unitId}`}, ${operation}, 0)`,
      ),
    ),
  );
  return operation;
});

export const isRunning = (id: ContainerId) =>
  Effect.flatMap(Engine, (engine) =>
    Effect.map(engine.inspectContainer(id), (found) => found.state.running),
  );

/** Tests here share one clock: this moves it to a minute boundary at least 8 days in. */
export const toMinuteBoundary = Effect.gen(function* () {
  const now = yield* Clock.currentTimeMillis;
  yield* TestClock.adjust(EIGHT_DAYS + 60_000 - (now % 60_000));
  return yield* Clock.currentTimeMillis;
});

export const startsOf = Effect.flatMap(FakeEngineControl, (control) =>
  Effect.map(
    control.calls,
    (calls) => Arr.filter(calls, (call) => call === "start container").length,
  ),
);

/** A node-side check that answers yes only for the addresses a test opened. */
export const doors = () => {
  const open = new Set<string>();
  const asked: Array<string> = [];
  const probe: UnitProbes.Probe = (address, asking) =>
    Effect.sync(() => {
      asked.push(address);
      return open.has(address)
        ? { ok: true, detail: `Port ${asking.port} accepts connections.` }
        : { ok: false, detail: `Port ${asking.port} refused the connection.` };
    });
  return { open, asked, probe };
};

/** Marks the servers wanted running without anybody starting them: the node starts them itself. */
export const wantRunning = (units: ReadonlyArray<Ids.UnitId>) =>
  write(
    SqlClient.SqlClient.use(
      (sql) => sql`UPDATE unit SET wanted_state = 'running' WHERE ${sql.in("id", units)}`,
    ),
  );

/** Every automatic start the node owes, queued together and granted by rank, as at boot. */
export const automatic = Effect.gen(function* () {
  const reconciler = yield* UnitReconciler;
  yield* reconciler.boot;
  yield* recorded;
});

/** Each server's state, with why for one that has no run. */
export const statesOf = (units: ReadonlyArray<Ids.UnitId>) =>
  Effect.forEach(
    units,
    (unitId) =>
      Effect.map(runtimeOf(unitId), (unit) =>
        unit.run === null ? `${unit.state}: ${unit.cause}` : unit.state,
      ),
    { concurrency: 1 },
  );
