import { type Catalog, Ids } from "@alloco/contract";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { silent } from "@alloco/core/observability/Logger.ts";
import * as ConsoleBrokerLayer from "@alloco/runtime/console/ConsoleBroker.ts";
import type { Resolved } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { archive, entry } from "@alloco/runtime/engine/TestTar.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as QuotaGuard from "@alloco/runtime/host/QuotaGuard.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import * as BuildDisks from "#builds/BuildDisks.ts";
import * as FakeBuildKit from "#builds/FakeBuildKit.ts";
import { Integrations } from "#catalog/Integrations.ts";
import { Projects } from "#catalog/Projects.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import { Units } from "#catalog/Units.ts";
import type { OperationRecord } from "#ops/Journal.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import * as TestOps from "#ops/TestOps.ts";
import { reserveOf } from "#storage/DiskRoom.ts";
import * as StorageLayer from "#storage/StorageLayer.ts";
import * as VolumeMounts from "#storage/VolumeMounts.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import * as Volumes from "#storage/Volumes.ts";
import * as VolumeSteps from "#storage/VolumeSteps.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import { type Tx, WriteSql } from "#store/WriteSql.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";
import { desire } from "#units/TestLifecycle.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";
import * as UnitsLayer from "#units/UnitsLayer.ts";

import { BackupPolicies } from "./BackupPolicies.ts";
import { Backups } from "./Backups.ts";
import * as BackupsLayer from "./Backups.ts";
import { scratchRootOf } from "./BackupScratch.ts";
import * as BackupSteps from "./BackupSteps.ts";
import * as BackupStepStates from "./BackupStepStates.ts";
import * as BackupStore from "./store/BackupStore.ts";
import * as TestS3 from "./store/TestS3.ts";

export const MiB = 1024 * 1024;
export const WORKER = "alloco/alloco:1";
export const IMAGE = "registry.example/paper@sha256:abc";
export const VOLUME_ARCHIVE = archive(
  entry({ name: "./", type: "directory" }),
  entry({ name: "./level.dat", content: "the world as it was" }),
);

interface Pack {
  readonly job: unknown;
  readonly mounts: ReadonlyArray<string>;
  readonly seen: ReadonlyArray<string>;
}

export type Script = Effect.Success<typeof makeScript>;

type Cleanup = (
  context: StepDefinitions.CleanupContext,
) => Effect.Effect<void, StepDefinitions.StepError>;
type AroundCleanup = (
  context: StepDefinitions.CleanupContext,
  cleanup: Cleanup,
) => Effect.Effect<void, StepDefinitions.StepError>;
type AroundRun = (
  tag: string,
  run: Effect.Effect<void, StepDefinitions.StepError>,
) => Effect.Effect<void, StepDefinitions.StepError>;
type Remove = BackupStore.BackupStore["Service"]["remove"];
type AroundRemove = (key: string, remove: ReturnType<Remove>) => ReturnType<Remove>;

/** What the scripted workers see and do. */
export const makeScript = Effect.gen(function* () {
  return {
    archive: yield* Ref.make<Uint8Array | undefined>(VOLUME_ARCHIVE),
    copyExit: yield* Ref.make(0),
    // A snapshot leaves the archive for the pack worker after writers resume.
    copyResult: yield* Ref.make<AllocoWorker.Result | undefined>(undefined),
    packExit: yield* Ref.make(0),
    packResult: yield* Ref.make<AllocoWorker.Result | undefined>(undefined),
    packs: yield* Ref.make<ReadonlyArray<Pack>>([]),
    // Runs once a pack wrote its archive, before its worker ends.
    duringPack: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    // Each writer's state during the copy.
    seen: yield* Ref.make<ReadonlyArray<string>>([]),
    duringCopy: yield* Ref.make<(job: unknown) => Effect.Effect<void>>(() => Effect.void),
    checkJobs: yield* Ref.make<ReadonlyArray<unknown>>([]),
    checkExit: yield* Ref.make(0),
    checkResult: yield* Ref.make<AllocoWorker.Result | undefined>(undefined),
    restores: yield* Ref.make(0),
    duringRestore: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    restoreExit: yield* Ref.make(0),
    // A killed worker emits no result line.
    restoreResult: yield* Ref.make<AllocoWorker.Result | undefined | null>(undefined),
    restoreJobs: yield* Ref.make<ReadonlyArray<unknown>>([]),
    // Ownership and permissions of the incoming restore directory and archive.
    staged: yield* Ref.make<ReadonlyArray<unknown>>([]),
    watched: yield* Ref.make<ReadonlyArray<Ids.UnitId>>([]),
    aroundCleanup: yield* Ref.make<AroundCleanup>((context, cleanup) => cleanup(context)),
    aroundRun: yield* Ref.make<AroundRun>((_tag, run) => run),
    beforePut: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    aroundRemove: yield* Ref.make<AroundRemove>((_key, remove) => remove),
  } as const;
});

const wrapped = (script: Script, steps: StepDefinitions.StepRegistry["steps"]) =>
  Record.map(steps, (handler, tag): StepDefinitions.StepHandler => {
    const own = handler.cleanup;
    const run: StepDefinitions.StepHandler["run"] = (context, state) =>
      Effect.flatMap(Ref.get(script.aroundRun), (around) =>
        around(tag, handler.run(context, state)),
      );
    if (own === undefined) return { ...handler, run };
    return {
      ...handler,
      run,
      cleanup: (context, input) =>
        Effect.flatMap(Ref.get(script.aroundCleanup), (around) =>
          around(context, (ctx) => own(ctx, input)),
        ),
    };
  });

/** The state of each unit's latest container. */
export const statesOf = Effect.fn("statesOf")(function* (units: ReadonlyArray<Ids.UnitId>) {
  const engine = yield* Engine;
  const control = yield* FakeEngineControl;
  const created = yield* control.created;
  return yield* Effect.forEach(
    units,
    (unit) =>
      Option.match(
        Arr.findLast(created, ({ resolved }) => resolved.labels[Label.unit] === unit),
        {
          onNone: () => Effect.succeed("none"),
          onSome: ({ id }) =>
            engine.inspectContainer(id).pipe(
              Effect.map((inspected) => inspected.state.status),
              Effect.orElseSucceed(() => "none"),
            ),
        },
      ),
    { concurrency: 1 },
  );
});

/** The stderr a worker ends with: its result line, `ok` or `failed` unless the test set one. */
const resultLine = (result: AllocoWorker.Result | undefined, exitCode: number) =>
  TestWorker.resultLine(result ?? { status: exitCode === 0 ? "ok" : "failed" });

/** Where a backup worker writes: its `/out` mount's source. */
const outOf = (resolved: Resolved) =>
  Effect.succeed(
    Option.match(
      Arr.findFirst(resolved.mounts, (mount) => mount.target === "/out"),
      { onNone: () => "", onSome: (mount) => mount.source },
    ),
  );

/** Leaves the scripted archive in `source`, unless the script has none. */
const archiveIn = Effect.fn("archiveIn")(function* (script: Script, source: string) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* Ref.get(script.archive);
  yield* Effect.orDie(fs.makeDirectory(source, { recursive: true }));
  if (bytes === undefined) return;
  // On disk for the store to read, and on the host as the real worker leaves it there.
  yield* Effect.orDie(fs.writeFile(`${source}/archive.tar.zst`, bytes));
  const host = yield* FakeHostControl;
  yield* host.addFile(`${source}/archive.tar.zst`, bytes);
});

const helperOf = (script: Script) => (resolved: Resolved) =>
  Effect.gen(function* () {
    const { job, input } = yield* TestWorker.jobOf(resolved);
    if (job === "backup") {
      const watched = yield* Ref.get(script.watched);
      const states = yield* statesOf(watched);
      yield* Ref.set(script.seen, states);
      yield* Effect.flatMap(Ref.get(script.duringCopy), (during) => during(input));
      const result = yield* Ref.get(script.copyResult);
      const exitCode = yield* Ref.get(script.copyExit);
      const source = yield* outOf(resolved);
      if (result?.status === "ok" && result.snapshotted === true) {
        const host = yield* FakeHostControl;
        yield* host.addFile(`${source}/snapshot/entries.jsonl`, new Uint8Array());
      } else {
        yield* archiveIn(script, source);
      }
      return { exitCode, logs: yield* resultLine(result, exitCode) };
    }
    if (job === "pack") {
      const source = yield* outOf(resolved);
      const packing = yield* FakeHostControl;
      const snapshot = yield* packing.entry(`${source}/snapshot/entries.jsonl`);
      if (snapshot === undefined) return { exitCode: 1, logs: "the snapshot is gone" };
      yield* archiveIn(script, source);
      const watched = yield* Ref.get(script.watched);
      const seen = yield* statesOf(watched);
      const mounts = Arr.map(resolved.mounts, (mount) => mount.target);
      yield* Ref.update(script.packs, (packs) => [...packs, { job: input, mounts, seen }]);
      yield* Effect.flatten(Ref.get(script.duringPack));
      const exitCode = yield* Ref.get(script.packExit);
      const result = yield* Ref.get(script.packResult);
      return { exitCode, logs: yield* resultLine(result, exitCode) };
    }
    if (job === "check") {
      yield* Ref.update(script.checkJobs, (jobs) => [...jobs, input]);
      const exitCode = yield* Ref.get(script.checkExit);
      const result = yield* Ref.get(script.checkResult);
      return { exitCode, logs: yield* resultLine(result, exitCode) };
    }
    if (job === "restore") {
      yield* Ref.update(script.restores, (n) => n + 1);
      yield* Ref.update(script.restoreJobs, (jobs) => [...jobs, input]);
      const staging = Arr.findFirst(resolved.mounts, (mount) => mount.target === "/in");
      const source = Option.match(staging, { onNone: () => "", onSome: (mount) => mount.source });
      const host = yield* FakeHostControl;
      const directory = yield* host.entry(source);
      const file = yield* host.entry(`${source}/restore.archive`);
      if (file === undefined) return { exitCode: 1, logs: "the archive is gone" };
      yield* Effect.flatten(Ref.get(script.duringRestore));
      const ownership = (found: typeof directory) =>
        found?.type === "symlink" || found === undefined
          ? undefined
          : { uid: found.uid, gid: found.gid, mode: found.mode };
      yield* Ref.set(script.staged, [ownership(directory), ownership(file)]);
      const exitCode = yield* Ref.get(script.restoreExit);
      const result = yield* Ref.get(script.restoreResult);
      return { exitCode, logs: result === null ? "" : yield* resultLine(result, exitCode) };
    }
    return { exitCode: 0, logs: "" };
  });

interface Dirs {
  readonly directory: string;
  readonly volumesDir: string;
  readonly backupsDir: string;
}

/** What a test puts around the parts of a node. */
interface Around {
  readonly steps?: (steps: StepDefinitions.StepRegistry["steps"]) => typeof steps;
  readonly store: (store: BackupStore.BackupStore["Service"]) => typeof store;
  readonly commits?: (commits: CommitCoordinator["Service"]) => typeof commits;
}

type Outside = Engine | FakeEngineControl | FakeHostControl | Host;

/** The scripted workers and the host, which outlive a node. */
export const outsideOf = (script: Script) =>
  TestOps.scriptedWorkers(helperOf(script)).pipe(Layer.provideMerge(FakeHost.layer));

/** A node over `dirs` and `outside`. */
export const nodeOf = (
  { directory, volumesDir, backupsDir }: Dirs,
  { steps = identity, store, commits = identity }: Around,
  outside: Layer.Layer<Outside, never, FileSystem.FileSystem>,
) =>
  BackupsLayer.layer({ workerImage: WORKER, backupsDir, volumesDir }).pipe(
    Layer.provideMerge(UnitsLayer.top({ volumesDir })),
    Layer.provideMerge(
      TestOps.operationRunner(
        Effect.map(
          Effect.all([VolumeSteps.VolumeSteps, BackupSteps.BackupSteps], {
            concurrency: 1,
          }),
          ([preparation, backups]) => ({
            steps: steps({ ...preparation.steps, ...backups.steps }),
          }),
        ),
      ),
    ),
    Layer.provideMerge(BackupSteps.layer({ volumesDir, backupsDir })),
    Layer.provideMerge(UnitsLayer.core({ volumesDir })),
    Layer.provideMerge(Layer.merge(FakeBuildKit.layer, BuildDisks.layer({ volumesDir }))),
    Layer.provideMerge(ConsoleBrokerLayer.layer({ consoleDir: `${directory}/console` })),
    Layer.provideMerge(StorageLayer.layer({ volumesDir })),
    Layer.provideMerge(QuotaGuard.layer),
    Layer.provideMerge(
      Layer.effect(BackupStore.BackupStore, Effect.map(BackupStore.BackupStore, store)).pipe(
        // The stub bucket listens on 127.0.0.1, which production keeps S3 endpoints off.
        Layer.provide(BackupStore.layer.pipe(Layer.provide(Client.layer))),
      ),
    ),
    Layer.provideMerge(TestOps.workersOn),
    Layer.provideMerge(
      TestCatalog.gateway({
        adminSocket: "/run/alloco/gateway/admin.sock",
        panelPort: 4180,
        records: new Map(),
      }),
    ),
    Layer.provideMerge(Layer.effect(CommitCoordinator, Effect.map(CommitCoordinator, commits))),
    Layer.provideMerge(TestCatalog.zone(directory, {})),
    Layer.provideMerge(outside),
    Layer.provideMerge(silent),
  );

const zone = (dirs: Dirs, script: Script) =>
  nodeOf(
    dirs,
    {
      steps: (steps) => wrapped(script, steps),
      store: (store) =>
        BackupStore.BackupStore.of({
          ...store,
          put: (destination, key, body, sha256) =>
            Effect.andThen(
              Effect.flatten(Ref.get(script.beforePut)),
              store.put(destination, key, body, sha256),
            ),
          remove: (destination, key) =>
            Effect.flatMap(Ref.get(script.aroundRemove), (around) =>
              around(key, store.remove(destination, key)),
            ),
        }),
    },
    outsideOf(script),
  );

export interface Scene {
  readonly admin: Principal;
  readonly org: Ids.OrgId;
  readonly project: Catalog.Project;
  readonly volume: VolumeRows.VolumeRecord;
  readonly backupsDir: string;
  readonly volumesDir: string;
  readonly script: Script;
}

const tempDir = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "alloco-backups-" }),
);

/** One statement in a commit of its own. */
export const write = (strings: TemplateStringsArray, ...args: ReadonlyArray<unknown>) =>
  TestStore.write(Effect.orDie(WriteSql.use((sql) => sql(strings, ...args))));

/** A write the store itself refuses, for `reason`, whatever checked it before. */
export const refusedByStore = Effect.fn("refusedByStore")(function* (
  statement: Effect.Effect<unknown, SqlError.SqlError, Tx>,
  reason: string,
) {
  const exit = yield* TestStore.write(Effect.orDie(statement)).pipe(Effect.exit);
  assert.isTrue(Exit.isFailure(exit));
  if (Exit.isFailure(exit)) assert.include(Cause.pretty(exit.cause), reason);
});

export const makeDirs = Effect.gen(function* () {
  const directory = yield* TestStore.dataDir;
  const volumesDir = yield* tempDir;
  const backupsDir = yield* tempDir;
  const dirs: Dirs = { directory, volumesDir, backupsDir };
  return dirs;
});

/** One project with one prepared 64 MiB volume. */
export const arrange = Effect.fn("arrange")(function* (dirs: Dirs, script: Script) {
  const { admin, org } = yield* TestAccess.bootstrapped;
  const projects = yield* Projects;
  const project = yield* projects.create(admin, org, { name: "games" });
  const volumes = yield* Volumes.Volumes;
  const created = yield* volumes.create(admin, project.id, {
    name: "world",
    capBytes: 64 * MiB,
    ownerUid: 1000,
    ownerGid: 1000,
  });
  yield* ran(VolumeSteps.prepare(admin, created, { workerImage: WORKER }));
  const readDb = yield* ReadDb;
  const volume = yield* readDb.read(VolumeRows.fetchVolume(created.id));
  const scene: Scene = { admin, org, project, volume, script, ...dirs };
  return scene;
});

export const addImages = Effect.flatMap(FakeEngineControl, (control) =>
  Effect.andThen(control.addImage(IMAGE), control.addImage(WORKER)),
);

/** A bootstrapped node with one project and one prepared 64 MiB volume, backups kept in a temp dir. */
export const onNode = Effect.fn("onNode")(function* <
  A,
  Y extends Effect.Effect<unknown, unknown, unknown>,
>(
  test: (
    scene: Scene,
    backups: Backups["Service"],
    operationRunner: OperationRunner["Service"],
  ) => Generator<Y, A, unknown>,
) {
  const dirs = yield* makeDirs;
  const script = yield* makeScript;
  return yield* Effect.gen(function* () {
    yield* addImages;
    yield* TestLifecycle.recovered;
    const supervisor = yield* UnitReconciler;
    yield* supervisor.boot;
    const scene = yield* arrange(dirs, script);
    const backups = yield* Backups;
    const operationRunner = yield* OperationRunner;
    return yield* test(scene, backups, operationRunner);
  }).pipe(TestStore.boot(zone(dirs, script)));
});

/** A running server of `kind` mounting the volume at `/data`. */
export const server = Effect.fn("server")(function* (
  scene: Scene,
  name: string,
  kind: "game" | "app",
  options: {
    readonly readOnly?: boolean;
    readonly recipeRevision?: Ids.RecipeRevisionId;
    readonly volume?: Ids.VolumeId;
  } = {},
) {
  const units = yield* Units;
  const unit = yield* units.create(scene.admin, scene.project.id, {
    name,
    kind,
    limits: { cpuMillis: 500, memoryMiB: 512, pidsLimit: 256 },
  });
  yield* desire(unit.id, options.recipeRevision ?? null);
  yield* TestStore.write(
    VolumeMounts.attachMount({
      unitId: unit.id,
      volumeId: options.volume ?? scene.volume.id,
      target: "/data",
      readOnly: options.readOnly === true,
      user: { uid: 1000, gid: 1000 },
      shareGroupGid: null,
    }),
  );
  yield* TestLifecycle.startNow(unit.id);
  return unit.id;
});

/** Pauses a running unit's container, as a person can. */
export const pause = Effect.fn("pause")(function* (unit: Ids.UnitId) {
  const engine = yield* Engine;
  const container = yield* TestLifecycle.containerOf(unit);
  yield* Effect.orDie(engine.pauseContainer(container));
});

/** Whether anything is at `path` on the real filesystem. */
export const exists = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.orDie(fs.exists(path)));

/** What a test expects to be there: its absence is the test's own mistake. */
export const present = <A>(value: A | undefined) =>
  value === undefined ? Effect.die("expected a value") : Effect.succeed(value);

/** Submits with `submit`, and waits for the operation to stop where it stops. */
export const ran = <E, R>(
  submit: Effect.Effect<Ids.OperationId | { readonly operationId: Ids.OperationId }, E, R>,
) =>
  Effect.flatMap(submit, (submitted) =>
    Effect.flatMap(OperationRunner, (operationRunner) =>
      operationRunner.awaitOperation(
        typeof submitted === "string" ? submitted : submitted.operationId,
      ),
    ),
  );

/** Where `backup`'s archive is stored, as its row records it. */
export const keyOf = Effect.fn("keyOf")(function* (backup: Ids.BackupId) {
  const [row] = yield* TestAccess.select`SELECT object_key FROM backup WHERE id = ${backup}`;
  return String(row?.[0]);
});

export const recordsOf = (scene: Scene) =>
  Effect.flatMap(Backups, (backups) =>
    Effect.map(backups.list(scene.admin, scene.project.id), (seen) => seen.value),
  );

export const firstRecord = (scene: Scene) =>
  Effect.flatMap(recordsOf(scene), (records) => present(records[0]));

/** Backs the volume up, and waits for the operation to end. */
export const backUp = Effect.fn("backUp")(function* (
  scene: Scene,
  kind: "manual" | "export" | "scheduled" = "manual",
  volume: Ids.VolumeId = scene.volume.id,
) {
  const backups = yield* Backups;
  if (kind === "scheduled") return yield* ran(backups.scheduled(volume));
  return yield* ran(backups.backup(scene.admin, volume, kind));
});

/** Restores `backup`, and waits for the operation to end or to need a person. */
export const restore = (
  scene: Scene,
  backup: Ids.BackupId,
  { keepStopped = true, into }: { readonly keepStopped?: boolean; into?: Ids.VolumeId } = {},
) =>
  Effect.flatMap(Backups, (backups) =>
    ran(backups.restore(scene.admin, backup, { keepStopped, volumeId: into })),
  );

/** `operation` ends in `state`, saying `says` if it failed. */
export const ends = <E, R>(
  operation: Effect.Effect<OperationRecord, E, R>,
  state: OperationRecord["state"],
  says = "",
) =>
  Effect.map(operation, (ended) => {
    assert.strictEqual(ended.state, state, ended.error ?? "");
    assert.include(ended.error ?? "", says);
    return ended;
  });

/** `call` fails with an error that has all of `fields`. */
export const refuses = <A, E extends object, R>(
  call: Effect.Effect<A, E, R>,
  fields: Readonly<Record<string, unknown>>,
) =>
  Effect.map(Effect.flip(call), (refusal) => {
    const found = Record.map(fields, (_, field): unknown => Reflect.get(refusal, field));
    assert.deepStrictEqual(found, fields);
  });

/** The record of a backup that succeeded, as a restore or a deletion needs one. */
export const takeBackup = Effect.fn("takeBackup")(function* (
  scene: Scene,
  kind: "manual" | "scheduled" = "manual",
) {
  yield* ends(backUp(scene, kind), "done");
  return yield* firstRecord(scene);
});

/** Another prepared volume of the project's, unless `prepared` is false. */
export const addVolume = Effect.fn("addVolume")(function* (
  scene: Scene,
  name: string,
  { prepared = true, shareGroupGid }: { prepared?: boolean; shareGroupGid?: number } = {},
) {
  const volumes = yield* Volumes.Volumes;
  const made = yield* volumes.create(scene.admin, scene.project.id, {
    name,
    capBytes: 64 * MiB,
    ownerUid: 1000,
    ownerGid: 1000,
    ...(shareGroupGid === undefined ? {} : { shareGroupGid }),
  });
  if (prepared) yield* TestLifecycle.prepare(scene.admin, made.id);
  return made.id;
});

/** Puts `around` around each run of `step`. */
export const aroundStep = (
  scene: Scene,
  step: keyof typeof BackupStepStates.STEPS,
  around: (
    run: Effect.Effect<void, StepDefinitions.StepError>,
  ) => Effect.Effect<void, StepDefinitions.StepError>,
) =>
  Ref.set(scene.script.aroundRun, (tag, run) =>
    tag === BackupStepStates.STEPS[step] ? around(run) : run,
  );

export const asWritten = (scene: Scene) =>
  Ref.set(scene.script.aroundRun, (_tag: string, run) => run);

/** Holds each run of `step` from when it is `reached` until `release` is done. */
export const holdStep = Effect.fn("holdStep")(function* (
  scene: Scene,
  step: keyof typeof BackupStepStates.STEPS,
) {
  const reached = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  yield* aroundStep(scene, step, (run) =>
    Deferred.succeed(reached, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.andThen(run),
    ),
  );
  return { reached: Deferred.await(reached), release: Deferred.succeed(release, undefined) };
});

/** Leaves `bytes` usable on the disk that holds `path`, beyond what the host keeps. */
export const setFree = (path: string, bytes: number) => {
  const totalBytes = 200 * 1024 * MiB;
  return Effect.flatMap(FakeHostControl, (host) =>
    host.setStorage(
      path,
      Option.some({
        availableBytes: bytes + reserveOf(totalBytes),
        totalBytes,
        blockBytes: 4096,
        availableFiles: 10_000,
        totalFiles: 13_000_000,
      }),
    ),
  );
};

/** An operation that ended holds no lock and leaves nothing in scratch. */
export const nothingHeld = Effect.fn("nothingHeld")(function* (scene: Scene) {
  const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
  assert.deepStrictEqual(locks, []);
  const host = yield* Host;
  const scratch = yield* host.listDir(scratchRootOf(scene.volumesDir), "", { limit: 100 });
  assert.deepStrictEqual(scratch._tag === "listed" ? scratch.entries : [], []);
});

/** A game that saves on its console, which alloco has attached to. */
export const savingGame = Effect.fn("savingGame")(function* (
  scene: Scene,
  { name = "paper", yaml, volume }: { name?: string; yaml?: string; volume?: Ids.VolumeId } = {},
) {
  const recipeRevision = yield* TestLifecycle.recipeRevision(yaml);
  const options = volume === undefined ? { recipeRevision } : { recipeRevision, volume };
  const game = yield* server(scene, name, "game", options);
  const container = yield* TestLifecycle.started(game);
  yield* TestLifecycle.consoleAttached(game);
  return { game, container };
});

/** Lets every fiber that can go on do so. */
export const settle = Effect.replicateEffect(Effect.yieldNow, 500);

export const backupRows = TestAccess.select`SELECT kind, state, sha256 IS NOT NULL FROM backup ORDER BY seq`;

export const retainOne = Effect.fn("retainOne")(function* (scene: Scene) {
  const policies = yield* BackupPolicies;
  const policy = yield* policies.create(scene.admin, scene.org, {
    name: "latest",
    tiers: { last: 1, hourly: 1 },
    destination: { kind: "local" },
  });
  yield* write`UPDATE volume SET backup_policy_id = ${policy.id} WHERE id = ${scene.volume.id}`;
});

/** Sends the volume's scheduled backups to `stub`'s bucket, which keeps the `last` ones. */
export const keepIn = Effect.fn("keepIn")(function* (
  scene: Pick<Scene, "admin" | "org"> & { readonly volume: { readonly id: Ids.VolumeId } },
  stub: TestS3.Stub,
  last = 3,
) {
  const integrations = yield* Integrations;
  const policies = yield* BackupPolicies;
  const bucket = yield* integrations.create(scene.admin, scene.org, {
    name: "bucket",
    kind: "s3",
    address: stub.endpoint,
    accessKeyId: TestS3.CREDENTIALS.accessKeyId,
    credential: TestS3.CREDENTIALS.secretAccessKey,
  });
  const policy = yield* policies.create(scene.admin, scene.org, {
    name: "offsite",
    tiers: { last, hourly: 1 },
    destination: {
      kind: "s3",
      integrationId: bucket.id,
      bucket: "backups",
      region: "us-east-1",
      prefix: "node-a",
    },
  });
  yield* write`UPDATE volume SET backup_policy_id = ${policy.id} WHERE id = ${scene.volume.id}`;
});

/** A literal managed file of `unit` at `/data/eula.txt`: `eula.txt` in the volume. */
export const managedEula = Effect.fn("managedEula")(function* (unit: Ids.UnitId) {
  const managedId = yield* Ids.make("mfl");
  yield* write`
      INSERT INTO managed_file
        (id, unit_id, target, kind, content, executable, revision, created_at,
          updated_at)
      VALUES (${managedId}, ${unit}, '/data/eula.txt', 'text', 'eula=true', 0, 1, 0, 0)
    `;
});

export const includeManagedFiles = (scene: Scene, include: boolean) =>
  Effect.flatMap(Volumes.Volumes, (volumes) =>
    Effect.flatMap(volumes.get(scene.admin, scene.volume.id), (read) =>
      volumes.setBackupPolicy(scene.admin, scene.volume.id, {
        backupPolicyId: null,
        includeManagedFiles: include,
        revision: read.value.revision,
      }),
    ),
  );

/** The containers created so far for worker `job`, in order. */
export const workersOf = (job: "backup" | "restore" | "check") =>
  Effect.flatMap(FakeEngineControl, (control) =>
    Effect.map(control.created, (created) =>
      Arr.flatMap(created, ({ resolved }) => (resolved.process.cmd?.[0] === job ? [resolved] : [])),
    ),
  );

const LeftOut = Schema.Struct({
  exclude: Schema.optionalKey(Schema.Array(Schema.String)),
  leaveOut: Schema.optionalKey(Schema.Array(Schema.String)),
});
const decodeLeftOut = Schema.decodeUnknownEffect(Schema.fromJsonString(LeftOut));

/** What each worker of `job` created so far was told to leave out, in order. */
export const leftOutBy = (job: "backup" | "restore") =>
  Effect.flatMap(workersOf(job), (workers) =>
    Effect.forEach(workers, ({ process }) => decodeLeftOut(process.cmd?.[1]), { concurrency: 1 }),
  );

/** Runs a copy step until `reached`, as a node that dies there would, then `between`, then again. */
export const dyingAt = (scene: Scene, reached: Effect.Effect<void>, between: Effect.Effect<void>) =>
  aroundStep(scene, "copy", (run) =>
    Effect.raceFirst(run, reached).pipe(Effect.andThen(between), Effect.andThen(run)),
  );
