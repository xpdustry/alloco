import { type Catalog, Ids } from "@alloco/contract";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { silent } from "@alloco/core/observability/Logger.ts";
import * as ConsoleBrokerLayer from "@alloco/runtime/console/ConsoleBroker.ts";
import type { Resolved } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { archive, entry } from "@alloco/runtime/engine/TestTar.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import * as QuotaGuard from "@alloco/runtime/host/QuotaGuard.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";
import * as Stream from "effect/Stream";

import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import * as BuildDisks from "#builds/BuildDisks.ts";
import * as FakeBuildKit from "#builds/FakeBuildKit.ts";
import { Integrations } from "#catalog/IntegrationService.ts";
import { Projects } from "#catalog/ProjectService.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import { Units } from "#catalog/UnitService.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import * as TestOps from "#ops/TestOps.ts";
import * as StorageLayer from "#storage/StorageLayer.ts";
import * as VolumeMounts from "#storage/VolumeMounts.ts";
import * as VolumeProvisioner from "#storage/VolumeProvisioner.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import * as Volumes from "#storage/VolumeService.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as TestStore from "#store/TestStore.ts";
import { type Tx, WriteSql } from "#store/WriteSql.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";
import { desire } from "#units/TestLifecycle.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";
import * as UnitsLayer from "#units/UnitsLayer.ts";

import { BackupPolicies } from "./BackupPolicies.ts";
import * as BackupPoliciesLayer from "./BackupPolicies.ts";
import { Backups } from "./BackupService.ts";
import * as BackupsLayer from "./BackupService.ts";
import * as BackupSteps from "./BackupSteps.ts";
import * as BackupStepStates from "./BackupStepStates.ts";
import * as BackupTargets from "./BackupTargets.ts";
import * as BackupStore from "./store/BackupStore.ts";
import * as S3Reach from "./store/S3Reach.ts";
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

type Script = Effect.Success<typeof makeScript>;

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
const makeScript = Effect.gen(function* () {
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
    restoreExit: yield* Ref.make(0),
    // A killed worker emits no result line.
    restoreResult: yield* Ref.make<AllocoWorker.Result | undefined | null>(undefined),
    restoreJobs: yield* Ref.make<ReadonlyArray<unknown>>([]),
    // Ownership and permissions of the incoming restore directory and archive.
    staged: yield* Ref.make<ReadonlyArray<unknown>>([]),
    watched: yield* Ref.make<ReadonlyArray<Ids.UnitId>>([]),
    aroundCleanup: yield* Ref.make<AroundCleanup>((context, cleanup) => cleanup(context)),
    aroundRun: yield* Ref.make<AroundRun>((_tag, run) => run),
    follows: yield* Ref.make(0),
    beforePut: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    aroundRemove: yield* Ref.make<AroundRemove>((_key, remove) => remove),
    // Runs before each listing or sweep of the node's own backup folder: a dead mount never ends it.
    intoBackupsDir: yield* Ref.make<Effect.Effect<void>>(Effect.void),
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

export const statesOf = Effect.fn("statesOf")(function* (units: ReadonlyArray<Ids.UnitId>) {
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  return yield* Effect.forEach(
    units,
    (unit) =>
      Effect.gen(function* () {
        const rows = yield* readDb.read(
          ReadSql.use(
            (sql) => sql`SELECT applied_container_id FROM unit WHERE id = ${unit}`.values,
          ),
        );
        const container = rows[0]?.[0];
        if (typeof container !== "string") return "none";
        const inspected = yield* engine.inspectContainer(ContainerId.make(container));
        return inspected.state.status;
      }).pipe(Effect.orDie),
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
      const result = yield* Ref.get(script.copyResult);
      const exitCode = yield* Ref.get(script.copyExit);
      const source = yield* outOf(resolved);
      if (result?.status === "ok" && result.snapshotted === true) {
        const host = yield* FakeHostControl;
        yield* host.addFile(`${source}/snapshot/entries.jsonl`, new Uint8Array());
        // The upload looks here for the archive before the pack writes it.
        const fs = yield* FileSystem.FileSystem;
        yield* Effect.orDie(fs.makeDirectory(source, { recursive: true }));
      } else {
        yield* archiveIn(script, source);
      }
      const watched = yield* Ref.get(script.watched);
      const states = yield* statesOf(watched);
      yield* Ref.set(script.seen, states);
      yield* Effect.flatMap(Ref.get(script.duringCopy), (during) => during(input));
      return { exitCode, logs: yield* resultLine(result, exitCode) };
    }
    if (job === "pack") {
      const source = yield* outOf(resolved);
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
      const ownership = (found: typeof file) =>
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

const zone = (directory: string, volumesDir: string, backupsDir: string, script: Script) =>
  Layer.mergeAll(
    BackupsLayer.layer({ workerImage: WORKER, backupsDir, volumesDir }),
    BackupPoliciesLayer.layer,
  ).pipe(
    Layer.provideMerge(UnitsLayer.top({ volumesDir })),
    Layer.provideMerge(
      TestOps.operationRunner(
        Effect.map(
          Effect.all([VolumeProvisioner.VolumeProvisioner, BackupSteps.BackupSteps], {
            concurrency: 1,
          }),
          ([preparation, backups]) => ({
            steps: wrapped(script, { ...preparation.steps, ...backups.steps }),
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
      Layer.effect(
        BackupStore.BackupStore,
        Effect.map(BackupStore.BackupStore, (store) =>
          BackupStore.BackupStore.of({
            ...store,
            // The archive grows in real time, whatever the test's clock says.
            follow: (destination, key, finished) =>
              Stream.provideService(
                Stream.unwrap(
                  Effect.as(
                    Ref.update(script.follows, (count) => count + 1),
                    store.follow(destination, key, finished),
                  ),
                ),
                Clock.Clock,
                Clock.Clock.defaultValue(),
              ),
            put: (destination, key, body, sha256) =>
              Effect.andThen(
                Effect.flatten(Ref.get(script.beforePut)),
                store.put(destination, key, body, sha256),
              ),
            remove: (destination, key) =>
              Effect.flatMap(Ref.get(script.aroundRemove), (around) =>
                around(key, store.remove(destination, key)),
              ),
            list: (destination, prefix) =>
              Effect.andThen(
                destination.kind === "local"
                  ? Effect.flatten(Ref.get(script.intoBackupsDir))
                  : Effect.void,
                store.list(destination, prefix),
              ),
            sweepStaging: (destination, owned) =>
              Effect.andThen(
                destination.kind === "local"
                  ? Effect.flatten(Ref.get(script.intoBackupsDir))
                  : Effect.void,
                store.sweepStaging(destination, owned),
              ),
          }),
        ),
      ).pipe(
        Layer.provide(
          // The stub bucket listens on 127.0.0.1, which production keeps S3 endpoints off.
          BackupStore.layerWith(undefined, S3Reach.anywhere).pipe(Layer.provide(Client.layer)),
        ),
      ),
    ),
    Layer.provideMerge(TestOps.scriptedWorkers(helperOf(script))),
    Layer.provideMerge(
      TestCatalog.gateway({
        adminSocket: "/run/alloco/gateway/admin.sock",
        panelPort: 4180,
        records: new Map(),
      }),
    ),
    Layer.provideMerge(TestCatalog.zone(directory, {})),
    Layer.provideMerge(FakeHost.layer),
    Layer.provideMerge(silent),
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

export const write = <E>(statement: Effect.Effect<unknown, E, Tx>) =>
  TestStore.write(Effect.orDie(statement));

/** A write the store itself refuses, for `reason`, whatever checked it before. */
export const refusedByStore = Effect.fn("refusedByStore")(function* (
  statement: Effect.Effect<unknown, SqlError.SqlError, Tx>,
  reason: string,
) {
  const exit = yield* statement.pipe(write, Effect.exit);
  assert.isTrue(Exit.isFailure(exit));
  if (Exit.isFailure(exit)) assert.include(Cause.pretty(exit.cause), reason);
});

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
  const directory = yield* TestStore.dataDir;
  const volumesDir = yield* tempDir;
  const backupsDir = yield* tempDir;
  const script = yield* makeScript;
  return yield* Effect.gen(function* () {
    const { admin, org } = yield* TestAccess.bootstrapped;
    const projects = yield* Projects;
    const project = yield* projects.create(admin, org, { name: "games" });
    const control = yield* FakeEngineControl;
    yield* control.addImage(IMAGE);
    yield* control.addImage(WORKER);
    yield* TestLifecycle.recovered;
    const supervisor = yield* UnitReconciler;
    yield* supervisor.boot;
    const volumes = yield* Volumes.Volumes;
    const created = yield* volumes.create(admin, project.id, {
      name: "world",
      capBytes: 64 * MiB,
      ownerUid: 1000,
      ownerGid: 1000,
    });
    const operationRunner = yield* OperationRunner;
    const preparing = yield* VolumeProvisioner.prepare(admin, created, {
      workerImage: WORKER,
    });
    yield* operationRunner.awaitOperation(preparing);
    const readDb = yield* ReadDb;
    const volume = yield* readDb.read(VolumeRows.fetchVolume(created.id));
    const backups = yield* Backups;
    return yield* test(
      { admin, org, project, volume, backupsDir, volumesDir, script },
      backups,
      operationRunner,
    );
  }).pipe(TestStore.boot(zone(directory, volumesDir, backupsDir, script)));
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
  yield* write(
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

/** Take and verify the source backup before exercising a restore or a deletion. */
export const takeBackup = Effect.fn("takeBackup")(function* (
  scene: Scene,
  kind: "manual" | "scheduled" = "manual",
) {
  const backups = yield* Backups;
  const operation = yield* kind === "scheduled"
    ? ran(backups.scheduled(scene.volume.id))
    : ran(backups.backup(scene.admin, scene.volume.id));
  assert.strictEqual(operation.state, "done", operation.error ?? "");
  return yield* firstRecord(scene);
});

export const encodeDestination = Schema.encodeEffect(
  Schema.fromJsonString(BackupTargets.StoredDestination),
);

export const backupRows = TestAccess.select`SELECT kind, state, sha256 IS NOT NULL FROM backup ORDER BY seq`;

/** The backup and restore workers created so far, by job. */
export const workerJobs = Effect.flatMap(FakeEngineControl, (control) =>
  Effect.map(control.created, (created) =>
    Arr.filterMap(created, ({ resolved }) => {
      const job = resolved.process.cmd?.[0];
      return job === "backup" || job === "restore" ? Result.succeed(job) : Result.failVoid;
    }),
  ),
);

export const retainOne = Effect.fn("retainOne")(function* (scene: Scene) {
  const policies = yield* BackupPolicies;
  const policy = yield* policies.create(scene.admin, scene.org, {
    name: "latest",
    tiers: { last: 1, hourly: 1 },
    destination: { kind: "local" },
  });
  yield* write(
    WriteSql.use(
      (sql) => sql`UPDATE volume SET backup_policy_id = ${policy.id} WHERE id = ${scene.volume.id}`,
    ),
  );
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
  yield* write(
    WriteSql.use(
      (sql) => sql`UPDATE volume SET backup_policy_id = ${policy.id} WHERE id = ${scene.volume.id}`,
    ),
  );
});

/** Holds every backup's upload from when it says `uploading` until `upload` is released. */
export const heldUpload = Effect.fn("heldUpload")(function* (scene: Scene) {
  const uploading = yield* Deferred.make<void>();
  const upload = yield* Deferred.make<void>();
  yield* Ref.set(scene.script.aroundRun, (tag, run) =>
    tag === BackupStepStates.STEPS.store
      ? Deferred.succeed(uploading, undefined).pipe(
          Effect.andThen(Deferred.await(upload)),
          Effect.andThen(run),
        )
      : run,
  );
  return { uploading, upload };
});

/** A literal managed file of `unit` at `/data/eula.txt`: `eula.txt` in the volume. */
export const managedEula = Effect.fn("managedEula")(function* (unit: Ids.UnitId) {
  const managedId = yield* Ids.make("mfl");
  yield* write(
    WriteSql.use(
      (sql) => sql`
      INSERT INTO managed_file
        (id, unit_id, target, kind, content, executable, revision, created_at,
          updated_at)
      VALUES (${managedId}, ${unit}, '/data/eula.txt', 'text', 'eula=true', 0, 1, 0, 0)
    `,
    ),
  );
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

const decodeExclude = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ exclude: Schema.Array(Schema.String) })),
);
const decodeLeaveOut = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ leaveOut: Schema.Array(Schema.String) })),
);

const inputsOf = (job: "backup" | "restore") =>
  Effect.flatMap(FakeEngineControl, (control) =>
    Effect.map(control.created, (created) =>
      Arr.flatMap(created, ({ resolved }) => {
        const [name, input] = resolved.process.cmd ?? [];
        return name === job && input !== undefined ? [input] : [];
      }),
    ),
  );

/** What each worker of `job` created so far was told to leave out, in order. */
export const excludedBy = (job: "backup" | "restore") =>
  Effect.flatMap(inputsOf(job), (inputs) =>
    Effect.forEach(inputs, (input) => Effect.map(decodeExclude(input), ({ exclude }) => exclude), {
      concurrency: 1,
    }),
  );

/** The root entries each backup worker created so far was told to leave out, in order. */
export const leftOutByBackups = Effect.flatMap(inputsOf("backup"), (inputs) =>
  Effect.forEach(inputs, (input) => Effect.map(decodeLeaveOut(input), ({ leaveOut }) => leaveOut), {
    concurrency: 1,
  }),
);

/** Runs a copy step until `reached`, as a node that dies there would, then `between`, then again. */
export const dyingAt = (scene: Scene, reached: Effect.Effect<void>, between: Effect.Effect<void>) =>
  Ref.set(scene.script.aroundRun, (tag, run) =>
    tag === BackupStepStates.STEPS.copy
      ? Effect.raceFirst(run, reached).pipe(Effect.andThen(between), Effect.andThen(run))
      : run,
  );
