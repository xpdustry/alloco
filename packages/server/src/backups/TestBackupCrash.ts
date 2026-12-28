/**
 * Crash-recovery sweep harness for backups and restores.
 *
 * Injects a crash at every engine, host, backup-store, and commit boundary, reboots on the same
 * persistent state, runs recovery, and verifies operations finish with all locks released, budgets
 * restored, and servers returned to their prior states.
 */
import { Ids } from "@alloco/contract";
import { sha256Hex } from "@alloco/core/crypto/Crypto.ts";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { silent } from "@alloco/core/observability/Logger.ts";
import * as ConsoleBrokerLayer from "@alloco/runtime/console/ConsoleBroker.ts";
import type { Resolved } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { archive, entry } from "@alloco/runtime/engine/TestTar.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as QuotaGuard from "@alloco/runtime/host/QuotaGuard.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AccessLayer from "#access/AccessLayer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import * as BuildDisks from "#builds/BuildDisks.ts";
import * as FakeBuildKit from "#builds/FakeBuildKit.ts";
import * as CatalogLayer from "#catalog/CatalogLayer.ts";
import { Projects } from "#catalog/ProjectService.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import { Units } from "#catalog/UnitService.ts";
import * as FakeCloudflareDns from "#domains/FakeCloudflareDns.ts";
import { volumeLock } from "#ops/Locks.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestCrash from "#ops/TestCrash.ts";
import * as TestOps from "#ops/TestOps.ts";
import * as StorageLayer from "#storage/StorageLayer.ts";
import * as VolumeMounts from "#storage/VolumeMounts.ts";
import * as VolumeProvisioner from "#storage/VolumeProvisioner.ts";
import * as Volumes from "#storage/VolumeService.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { FailpointsControl } from "#store/FailpointsControl.ts";
import * as KeyRing from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import * as Secrets from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";
import * as ConsoleAttach from "#units/ConsoleAttach.ts";
import { EngineWatcher } from "#units/EngineWatcher.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";
import { desire } from "#units/TestLifecycle.ts";
import * as UnitsLayer from "#units/UnitsLayer.ts";

import * as BackupPoliciesLayer from "./BackupPolicies.ts";
import * as BackupScratch from "./BackupScratch.ts";
import { Backups } from "./BackupService.ts";
import * as BackupsLayer from "./BackupService.ts";
import * as BackupSteps from "./BackupSteps.ts";
import { STEPS } from "./BackupStepStates.ts";
import * as BackupStore from "./store/BackupStore.ts";
import * as S3Reach from "./store/S3Reach.ts";
import { PART_BYTES } from "./store/S3Store.ts";
import * as TestS3 from "./store/TestS3.ts";
import * as TestBackups from "./TestBackups.ts";

const MiB = 1024 * 1024;
const WORKER = "alloco/alloco:1";
const IMAGE = "registry.example/paper@sha256:abc";
const VOLUME_ARCHIVE = archive(
  entry({ name: "./", type: "directory" }),
  entry({ name: "./level.dat", content: "the world as it was" }),
);

/** More than one part, so an off-site backup is a multipart upload. The fakes never unpack it. */
const PARTED_ARCHIVE = new Uint8Array(PART_BYTES + 1000).fill(7);

type Outside = FakeHost.FakeHostControl | Host | FakeEngineControl | Engine;

interface Machine {
  readonly directory: string;
  readonly volumesDir: string;
  readonly backupsDir: string;
  readonly outside: Context.Context<Outside>;
  readonly starts: Queue.Queue<ContainerId>;
  readonly restores: () => number;
  /** What every copy or pack writes. */
  readonly archive: Uint8Array;
  /** The bucket scheduled backups go to, if the scenario has one. */
  readonly bucket: TestS3.Stub | undefined;
  readonly unsafe: () => ReadonlyArray<string>;
  readonly forgiveUnsafe: () => void;
  /** Whether a copy that starts from now on never ends by itself. */
  readonly hangCopies: (hang: boolean) => void;
  readonly violations: () => ReadonlyArray<string>;
}

interface Seen {
  readonly archive: Uint8Array;
  restores: number;
  readonly unsafe: Array<string>;
  /** Whether every restore worker refuses its archive, having changed nothing. */
  readonly refuse: boolean;
  /** Whether every copy snapshots the volume, for a pack to archive after servers resume. */
  readonly snapshot: boolean;
  /** The bound the last snapshot's copy was measured to, which its pack must keep. */
  bound: number | undefined;
  hangs: boolean;
  /** Whether servers grew the volume after the last snapshot, so a measurement would change. */
  grown: boolean;
}

const serversOutside = Effect.fn("serversOutside")(function* (
  allowed: ReadonlyArray<string>,
  during: string,
) {
  const control = yield* FakeEngineControl;
  const engine = yield* Engine;
  const created = yield* control.created;
  const live = yield* TestWorker.live;
  const servers = Arr.filter(live, (id) =>
    Arr.some(created, (made) => made.id === id && made.resolved.labels[Label.kind] === "server"),
  );
  const states = yield* Effect.forEach(
    servers,
    (id) =>
      Effect.map(
        Effect.orDie(engine.inspectContainer(id)),
        (inspected) => `${id} ${inspected.state.status} during a ${during}`,
      ),
    { concurrency: 1 },
  );
  return Arr.filter(states, (state) => !Arr.some(allowed, (ok) => state.includes(` ${ok} `)));
});

interface Outcome {
  readonly exitCode: number;
  readonly logs: string;
}

/** A snapshot's copy: its servers change the volume once they resume, never the snapshot. */
const snapshotCopy = Effect.fn("snapshotCopy")(function* (
  seen: Seen,
  entries: string,
  volume: string,
  bound: unknown,
) {
  const host = yield* FakeHost.FakeHostControl;
  yield* host.addFile(entries, new Uint8Array());
  seen.bound = typeof bound === "number" ? bound : undefined;
  const engine = yield* Engine;
  const inspected = yield* Effect.orDie(engine.inspectVolume(volume));
  seen.grown = !seen.grown;
  yield* host.addFile(`${inspected.mountpoint}/grown.dat`, new Uint8Array(seen.grown ? MiB : 0));
  const logs = yield* TestWorker.resultLine({ status: "ok", snapshotted: true });
  const outcome: Outcome = { exitCode: 0, logs };
  return outcome;
});

let nextArchiveTemp = 0;

/** A copy reads the volume with its servers quiet; a pack reads the snapshot alone. */
const archiveOut = Effect.fn("archiveOut")(function* (
  seen: Seen,
  resolved: Resolved,
  out: string,
  volume: Option.Option<string>,
) {
  const copying = Option.isSome(volume);
  const outside = copying
    ? yield* serversOutside(["exited", "paused"], "copy")
    : yield* serversOutside(["running"], "pack");
  seen.unsafe.push(...outside);
  if (copying && seen.hangs) return yield* Effect.never;
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.orDie(fs.makeDirectory(out, { recursive: true }));
  const host = yield* FakeHost.FakeHostControl;
  const entries = `${out}/snapshot/entries.jsonl`;
  const { input } = yield* TestWorker.jobOf(resolved);
  const bound = Predicate.hasProperty(input, "maxBytes") ? input.maxBytes : undefined;
  if (Option.isSome(volume) && seen.snapshot) {
    return yield* snapshotCopy(seen, entries, volume.value, bound);
  }
  if (!copying) {
    // A pack reads the snapshot its copy left, or fails, and keeps the bound its copy measured.
    if ((yield* host.entry(entries)) === undefined) {
      const missing: Outcome = { exitCode: 1, logs: "/out/snapshot/entries.jsonl: ENOENT" };
      return missing;
    }
    if (bound !== seen.bound) {
      seen.unsafe.push(`a pack bound to ${String(bound)}, its copy measured ${seen.bound}`);
    }
  }
  const temp = `${out}/archive.tar.zst.tmp-${++nextArchiveTemp}`;
  yield* Effect.orDie(fs.writeFile(temp, seen.archive));
  yield* Effect.orDie(fs.rename(temp, `${out}/archive.tar.zst`));
  return undefined;
});

const helperOf = (seen: Seen) =>
  Effect.fn("helper")(function* (resolved: Resolved) {
    const mounted = (target: string) =>
      Arr.findFirst(resolved.mounts, (mount) => mount.target === target);
    const out = mounted("/out");
    if (Option.isSome(out)) {
      const volume = Option.map(mounted("/v"), (mount) => mount.source);
      const archived = yield* archiveOut(seen, resolved, out.value.source, volume);
      if (archived !== undefined) return archived;
    }
    const into = mounted("/in");
    if (Option.isSome(into)) {
      // A check sees only the archive, while servers may still run; a restore also the volume.
      const restoring = Option.isSome(mounted("/v"));
      if (restoring) {
        const outside = yield* serversOutside(["exited"], "restore");
        seen.unsafe.push(...outside);
      }
      // Neither worker runs without the archive fetched for it.
      const host = yield* FakeHost.FakeHostControl;
      const fetched = yield* host.entry(`${into.value.source}/restore.archive`);
      if (fetched === undefined) return { exitCode: 1, logs: "restore.archive: ENOENT" };
      if (restoring) seen.restores += 1;
      if (restoring && seen.refuse) {
        const logs = yield* TestWorker.resultLine({
          status: "refused",
          detail: "dev: character devices are refused",
          mutated: false,
        });
        return { exitCode: AllocoWorker.EXIT_REFUSED, logs };
      }
    }
    return { exitCode: 0, logs: "" };
  });

const runHelper = (decide: ReturnType<typeof helperOf>) =>
  Effect.fn("runHelper")(function* (id: ContainerId) {
    const control = yield* FakeEngineControl;
    const created = yield* control.created;
    const found = Arr.findFirst(created, (candidate) => candidate.id === id);
    if (Option.isNone(found)) return;
    const kind = found.value.resolved.labels[Label.kind];
    if (kind !== "helper" && kind !== "installer") return;
    const working = Effect.gen(function* () {
      const outcome = yield* decide(found.value.resolved);
      if (outcome.logs !== "") {
        const chunk = new TextEncoder().encode(outcome.logs);
        yield* control.appendLogs(id, [{ stream: "stderr", chunk }]);
      }
      yield* TestWorker.exit(id, outcome.exitCode);
    });
    // A node that boots removes the worker the last one left, which kills it wherever it is.
    const engine = yield* Engine;
    const killed = Effect.ignore(engine.waitContainer(id));
    yield* Effect.raceFirst(killed, working);
  });

const tempDir = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "alloco-backups-crash-" }),
);

const messageOf = (message: unknown) => Arr.join(Arr.map(Arr.ensure(message), String), " ");

const machineFor = Effect.fn("machineFor")(function* (
  refuse: boolean,
  snapshot: boolean,
  bucket: TestS3.Stub | undefined,
) {
  const directory = yield* TestStore.dataDir;
  const volumesDir = yield* tempDir;
  const backupsDir = yield* tempDir;
  const outside = yield* Layer.build(Layer.merge(FakeHost.layer, FakeEngine.layer()));
  const starts = yield* Queue.unbounded<ContainerId>();
  const packed = bucket === undefined ? VOLUME_ARCHIVE : PARTED_ARCHIVE;
  const seen: Seen = {
    archive: packed,
    restores: 0,
    unsafe: [],
    refuse,
    snapshot,
    bound: undefined,
    hangs: false,
    grown: false,
  };
  yield* Queue.take(starts).pipe(
    Effect.flatMap(runHelper(helperOf(seen))),
    Effect.forever,
    Effect.provideContext(outside),
    Effect.forkScoped,
  );
  const violations: Array<string> = [];
  const recorder = Logger.make(({ message }) => {
    const text = messageOf(message);
    if (text.includes("lock order violation")) violations.push(text);
  });
  const found: Machine = {
    directory,
    volumesDir,
    backupsDir,
    outside,
    starts,
    archive: packed,
    bucket,
    restores: () => seen.restores,
    unsafe: () => [...seen.unsafe],
    forgiveUnsafe: () => {
      seen.unsafe.length = 0;
    },
    hangCopies: (hang) => {
      seen.hangs = hang;
    },
    violations: () => [...violations],
  };
  return { machine: found, loggers: new Set([recorder]) };
});

// Local-only sweeps never touch S3, so stub HTTP to avoid an agent per boot.
const noHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() => Effect.die("unexpected HTTP call in local backup crash sweep")),
);

const boot = (machine: Machine, crash: TestCrash.Crash, watching: Deferred.Deferred<void>) => {
  const { directory, volumesDir, backupsDir, outside, starts } = machine;
  const lifecycle = { volumesDir };
  const engine = Context.get(outside, Engine);
  const control = Context.get(outside, FakeEngineControl);
  /** The game does what its console is told. */
  const obey = (id: ContainerId, bytes: Uint8Array) => {
    const line = new TextDecoder().decode(bytes);
    if (line === "exit\n") return control.exit(id, { exitCode: 0 });
    if (line !== "save alloco\n") return Effect.void;
    const chunk = new TextEncoder().encode("Saved to world\n");
    return control.writeOutput(id, { stream: "stdout", chunk });
  };
  const starting = Engine.of({
    ...engine,
    attach: (id) =>
      Effect.map(engine.attach(id), (session) => ({
        ...session,
        write: (bytes) => Effect.tap(session.write(bytes), () => obey(id, bytes)),
      })),
    startContainer: (id) => Effect.tap(engine.startContainer(id), () => Queue.offer(starts, id)),
    events: (filters) =>
      Effect.tap(engine.events(filters), () => Deferred.succeed(watching, undefined)),
  });
  const wrapped = crash.wrap("engine", starting);
  // Exclude read-only engine calls from crash points since they leave no partial state, and
  // attaches, which the node makes on its own.
  const engineCounted = Engine.of({
    ...wrapped,
    attach: starting.attach,
    inspectContainer: starting.inspectContainer,
    listContainers: starting.listContainers,
    waitContainer: starting.waitContainer,
  });
  const counted = outside.pipe(
    Context.add(Host, crash.wrap("host", Context.get(outside, Host))),
    Context.add(Engine, engineCounted),
  );
  const ring = EventBus.layer({});
  return Layer.mergeAll(
    BackupsLayer.layer({ workerImage: WORKER, backupsDir, volumesDir }),
    BackupPoliciesLayer.layer,
    ConsoleAttach.layerWith({ recheckEvery: null }),
  ).pipe(
    Layer.provideMerge(UnitsLayer.top(lifecycle)),
    Layer.provideMerge(
      TestOps.operationRunner(
        Effect.map(
          Effect.all([VolumeProvisioner.VolumeProvisioner, BackupSteps.BackupSteps], {
            concurrency: 1,
          }),
          ([preparation, backups]) => ({ steps: { ...preparation.steps, ...backups.steps } }),
        ),
      ),
    ),
    Layer.provideMerge(BackupSteps.layer({ volumesDir, backupsDir })),
    Layer.provideMerge(UnitsLayer.core(lifecycle)),
    Layer.provideMerge(Layer.merge(FakeBuildKit.layer, BuildDisks.layer({ volumesDir }))),
    Layer.provideMerge(ConsoleBrokerLayer.layer({ consoleDir: `${directory}/console` })),
    Layer.provideMerge(
      StorageLayer.layer({ volumesDir }).pipe(Layer.provideMerge(QuotaGuard.layer)),
    ),
    Layer.provideMerge(
      Layer.effect(
        BackupStore.BackupStore,
        Effect.map(BackupStore.BackupStore, (store) => crash.wrap("store", store)),
      ).pipe(
        Layer.provideMerge(
          machine.bucket === undefined
            ? BackupStore.layer.pipe(Layer.provide(noHttp))
            : BackupStore.layerWith(undefined, S3Reach.anywhere).pipe(Layer.provide(Client.layer)),
        ),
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
    Layer.provideMerge(CatalogLayer.layer.pipe(Layer.provideMerge(FakeCloudflareDns.layer()))),
    Layer.provideMerge(TestCatalog.hostPorts),
    Layer.provideMerge(AccessLayer.layer({ passwordHash: TestAccess.CHEAP_PASSWORD_HASH })),
    Layer.provideMerge(Secrets.layer),
    Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
    Layer.provideMerge(
      Layer.effect(
        CommitCoordinator,
        Effect.map(CommitCoordinator, (commits) => crash.wrap("commit", commits)),
      ),
    ),
    Layer.provideMerge(TestStore.database(directory, ring)),
    Layer.provideMerge(ring),
    Layer.provideMerge(Layer.succeedContext(counted)),
    Layer.provideMerge(silent),
  );
};

type Booted = Layer.Success<ReturnType<typeof boot>>;

const run = <A, E>(
  machine: Machine,
  crash: TestCrash.Crash,
  body: Effect.Effect<A, E, Booted | FileSystem.FileSystem>,
) =>
  Effect.flatMap(Deferred.make<void>(), (watching) =>
    Effect.flatMap(EngineWatcher, (watcher) => watcher.onEngineBack).pipe(
      // Wait for the event stream subscription before arming the crash so boot reconciliation doesn't race it.
      Effect.andThen(Deferred.await(watching)),
      Effect.andThen(TestLifecycle.recorded),
      Effect.andThen(body),
      TestStore.boot(boot(machine, crash, watching)),
      Effect.orDie,
    ),
  );

interface Scene {
  readonly admin: Principal;
  readonly volume: Ids.VolumeId;
  readonly servers: ReadonlyArray<Ids.UnitId>;
  readonly backup: Ids.BackupId;
  readonly budget: ReadonlyArray<ReadonlyArray<unknown>>;
}

const server = Effect.fn("server")(function* (
  admin: Principal,
  project: Ids.ProjectId,
  volume: Ids.VolumeId,
  [name, kind]: readonly [string, "game" | "app"],
) {
  const units = yield* Units;
  const unit = yield* units.create(admin, project, {
    name,
    kind,
    limits: { cpuMillis: 500, memoryMiB: 512, pidsLimit: 256 },
  });
  yield* desire(unit.id, kind === "game" ? yield* TestLifecycle.recipeRevision() : null);
  const commits = yield* CommitCoordinator;
  yield* commits.commit(
    Effect.as(
      VolumeMounts.attachMount({
        unitId: unit.id,
        volumeId: volume,
        target: "/data",
        readOnly: false,
        user: { uid: 1000, gid: 1000 },
        shareGroupGid: null,
      }),
      { result: undefined },
    ),
  );
  yield* TestLifecycle.startNow(unit.id);
  yield* TestLifecycle.started(unit.id);
  if (kind === "game") yield* TestLifecycle.consoleAttached(unit.id);
  return unit.id;
});

const BackupIdRow = Schema.Struct({ id: Ids.BackupId });

const budgetHeld = TestOps.budgetHolds;

const SERVERS = [
  ["paper", "game"],
  ["web", "app"],
] as const;

const arrange = Effect.fn("arrange")(function* (bucket: TestS3.Stub | undefined, count: number) {
  const control = yield* FakeEngineControl;
  yield* control.addImage(IMAGE);
  yield* control.addImage(WORKER);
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
  const operationRunner = yield* OperationRunner;
  const preparing = yield* VolumeProvisioner.prepare(admin, created, {
    workerImage: WORKER,
  });
  yield* operationRunner.awaitOperation(preparing);
  const servers = yield* Effect.forEach(
    Arr.take(SERVERS, count),
    (spec) => server(admin, project.id, created.id, spec),
    { concurrency: 1 },
  );
  const backups = yield* Backups;
  if (bucket !== undefined) {
    yield* TestBackups.keepIn({ admin, org, volume: created }, bucket, 100);
  }
  const taken =
    bucket === undefined
      ? (yield* backups.backup(admin, created.id)).operationId
      : yield* backups.scheduled(created.id);
  yield* operationRunner.awaitOperation(taken);
  const readDb = yield* ReadDb;
  const [first] = yield* readDb.read(
    ReadSql.use((sql) => sql`SELECT id FROM backup`.pipe(Rows.all(BackupIdRow))),
  );
  if (first === undefined) return yield* Effect.die("the first backup was never recorded");
  const budget = yield* budgetHeld;
  const scene: Scene = { admin, volume: created.id, servers, backup: first.id, budget };
  return scene;
});

const calls = {
  backup: {
    kind: "volume.backup",
    call: (scene: Scene) =>
      Effect.flatMap(Backups, (backups) =>
        Effect.map(backups.backup(scene.admin, scene.volume), (taken) => taken.operationId),
      ),
  },
  snapshot: {
    kind: "volume.backup",
    call: (scene: Scene) =>
      Effect.flatMap(Backups, (backups) =>
        Effect.map(backups.backup(scene.admin, scene.volume), (taken) => taken.operationId),
      ),
  },
  offsite: {
    kind: "volume.backup",
    call: (scene: Scene) => Effect.flatMap(Backups, (backups) => backups.scheduled(scene.volume)),
  },
  export: {
    kind: "volume.backup",
    call: (scene: Scene) =>
      Effect.flatMap(Backups, (backups) =>
        Effect.map(
          backups.backup(scene.admin, scene.volume, "export"),
          (taken) => taken.operationId,
        ),
      ),
  },
  restore: {
    kind: "volume.restore",
    call: (scene: Scene) =>
      Effect.flatMap(Backups, (backups) =>
        backups.restore(scene.admin, scene.backup, { keepStopped: false }),
      ),
  },
  import: { kind: "volume.restore", call: (scene: Scene) => importing(scene) },
  importRefused: { kind: "volume.restore", call: (scene: Scene) => importing(scene) },
} as const;

/** Uploads the volume's own archive, then restores the volume from it. */
const importing = (scene: Scene) =>
  Effect.flatMap(Backups, (backups) =>
    Effect.flatMap(
      backups.upload(scene.admin, scene.volume, {
        declaredBytes: VOLUME_ARCHIVE.byteLength,
        body: Stream.make(VOLUME_ARCHIVE),
      }),
      (uploaded) => backups.restore(scene.admin, uploaded.id, { keepStopped: false }),
    ),
  );

/** How each scenario's operation ends, crash or not. */
const ENDS = {
  backup: "done",
  snapshot: "done",
  offsite: "done",
  export: "done",
  restore: "done",
  import: "done",
  importRefused: "failed",
} as const;

type Scenario = keyof typeof calls;

const OperationIdRow = Schema.Struct({ id: Ids.OperationId });

const operationsOf = (scenario: Scenario) =>
  Effect.flatMap(ReadDb, (readDb) =>
    readDb.read(
      ReadSql.use((sql) =>
        sql`SELECT id FROM operation WHERE kind = ${calls[scenario].kind} ORDER BY created_at, id`.pipe(
          Rows.all(OperationIdRow),
          Effect.map(Arr.map((row) => row.id)),
        ),
      ),
    ),
  );

const submitted = Effect.fn("submitted")(function* (scenario: Scenario, scene: Scene) {
  const id = yield* calls[scenario].call(scene);
  const operationRunner = yield* OperationRunner;
  return yield* operationRunner.awaitOperation(id);
});

const finished = Effect.fn("finished")(function* (
  scenario: Scenario,
  scene: Scene,
  known: ReadonlyArray<Ids.OperationId>,
) {
  const operationRunner = yield* OperationRunner;
  // Recovery may already be running. A single SQLite read sees one side of each commit.
  const inconsistent = yield* TestAccess.select`
    SELECT id, interrupted_write, restore_safety_id FROM volume
    WHERE id = ${scene.volume} AND (
      interrupted_write ->> '$.operation' IS NOT (
        SELECT operation_id FROM operation_step
        WHERE tag = ${STEPS.replace} AND checkpoint_json ->> '$.state.phase' = 'writing'
          AND checkpoint_json ->> '$.input.volumeId' = ${scene.volume}
      )
      OR (interrupted_write IS NULL) != (restore_safety_id IS NULL)
      OR (interrupted_write IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM operation_lock WHERE resource_key = ${volumeLock(scene.volume)}
          AND operation_id = volume.interrupted_write ->> '$.operation'
      ))
    )
  `;
  assert.deepStrictEqual(inconsistent, [], "the write marker, safety pin, lock and journal agree");
  const operations = yield* operationsOf(scenario);
  const started = Arr.findFirst(operations, (id) => !known.includes(id));
  const stopped = Option.isSome(started)
    ? yield* operationRunner.awaitOperation(started.value)
    : yield* submitted(scenario, scene);
  if (stopped.state !== "needs_attention") return { operation: stopped, retried: false };
  yield* operationRunner.recover(scene.admin, stopped.id, "retry");
  const operation = yield* operationRunner.awaitOperation(stopped.id);
  return { operation, retried: true };
});

/** The node attaches to its running servers after it boots, on its own time, and a stop goes by it. */
const consolesAttached = ({ servers }: Scene) =>
  Effect.forEach(servers, TestLifecycle.consoleAttached, { concurrency: 1, discard: true });

const statesOf = Effect.fn("statesOf")(function* (units: ReadonlyArray<Ids.UnitId>) {
  const engine = yield* Engine;
  return yield* Effect.forEach(
    units,
    (unit) =>
      Effect.flatMap(
        TestAccess.select`SELECT applied_container_id FROM unit WHERE id = ${unit}`,
        (rows) => {
          const container: unknown = rows[0]?.[0];
          return typeof container === "string"
            ? Effect.map(
                Effect.orDie(engine.inspectContainer(ContainerId.make(container))),
                (inspected) => inspected.state.status,
              )
            : Effect.succeed("none");
        },
      ),
    { concurrency: 1 },
  );
});

const helpersLeft = Effect.gen(function* () {
  const control = yield* FakeEngineControl;
  const created = yield* control.created;
  const live = yield* TestWorker.live;
  return Arr.filter(live, (id) =>
    Arr.some(created, (made) => made.id === id && made.resolved.labels[Label.kind] === "helper"),
  );
});

const KEPT = {
  backup: "manual",
  snapshot: "manual",
  offsite: "scheduled",
  export: "export",
  restore: "safety",
  import: "safety",
  importRefused: "safety",
} as const;

const expectedBackups = (scenario: Scenario, calls: number) => [
  [scenario === "offsite" ? "scheduled" : "manual", "done"],
  ...Arr.replicate([KEPT[scenario], "done"], calls),
];

const converged = Effect.fn("converged")(function* (
  scenario: Scenario,
  scene: Scene,
  machine: Machine,
  calls: number,
) {
  const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
  assert.deepStrictEqual(locks, []);
  const budget = yield* budgetHeld;
  assert.deepStrictEqual(budget, scene.budget);
  const states = yield* statesOf(scene.servers);
  assert.deepStrictEqual(
    states,
    Arr.map(scene.servers, () => "running"),
  );
  const left = yield* helpersLeft;
  assert.deepStrictEqual(left, []);
  // Uploads are counted on their own: a crash during one leaves another to send.
  const backups =
    yield* TestAccess.select`SELECT kind, state FROM backup WHERE kind != 'uploaded' ORDER BY seq`;
  assert.deepStrictEqual(backups, expectedBackups(scenario, calls));
  const [[latest] = []] =
    yield* TestAccess.select`SELECT object_key FROM backup WHERE kind != 'uploaded' ORDER BY seq DESC LIMIT 1`;
  const fs = yield* FileSystem.FileSystem;
  const { bucket } = machine;
  const stored =
    bucket === undefined
      ? yield* fs.readFile(`${machine.backupsDir}/${String(latest)}`)
      : (bucket.objects.get(`node-a/${String(latest)}`) ?? new Uint8Array());
  assert.strictEqual(sha256Hex(stored), sha256Hex(machine.archive));
  assert.deepStrictEqual([...(bucket?.uploads.keys() ?? [])], []);
  if (scenario === "restore" || scenario === "import") {
    assert.strictEqual(machine.restores(), calls);
  }
  const now = yield* Clock.currentTimeMillis;
  const arriving =
    yield* TestAccess.select`SELECT count(*) FROM backup WHERE kind = 'uploaded' AND state != 'done'`;
  assert.deepStrictEqual(arriving, [[0]], "an upload a crash cut off was left behind");
  if (scenario === "import") {
    const kept =
      yield* TestAccess.select`SELECT count(*) FROM backup WHERE kind = 'uploaded' AND expires_at > ${now}`;
    assert.deepStrictEqual(
      kept,
      [[0]],
      "a restored upload, or one a later upload replaced, expires",
    );
  }
  if (scenario === "importRefused") {
    const pinned = yield* TestAccess.select`SELECT restore_safety_id FROM volume`;
    assert.deepStrictEqual(pinned, [[null]], "a refused restore changed nothing, so pins nothing");
    const host = yield* Host;
    const scratch = yield* host.listDir(BackupScratch.scratchRootOf(machine.volumesDir), "", {
      limit: 100,
    });
    assert.deepStrictEqual(scratch._tag === "listed" ? scratch.entries : [], []);
  }
  if (scenario === "export") {
    const kept =
      yield* TestAccess.select`SELECT count(*) FROM backup WHERE kind = 'export' AND expires_at > ${now}`;
    assert.deepStrictEqual(kept, [[1]], "a volume keeps only its latest export");
  }
  assert.deepStrictEqual(machine.unsafe(), [], "a copy or restore ran beside running servers");
  assert.deepStrictEqual(machine.violations(), []);
});

interface Shard {
  readonly index: number;
  readonly of: number;
}

/**
 * What happens at a call: the node dies there and does nothing more, it is stopped there as
 * `alloco node stop` does, or its disk is full from there on until it is stopped a minute later.
 */
type Fate = "dies" | "stops" | "fills";

interface Sweep {
  readonly fate: Fate;
  readonly servers: number;
  /** Whether a copy that starts after the fated call hangs until its container is removed. */
  readonly copyHangs?: boolean;
}

const PAUSED_AT_MOST = "20 seconds";

/** Whatever a node that ends in order leaves, no server of it is paused. */
const nonePaused = (node: Machine, when: string) =>
  Effect.map(Effect.provideContext(serversOutside(["running"], when), node.outside), (left) =>
    assert.deepStrictEqual(left, []),
  );

/** Submits the scenario's operation on a node whose `fate` comes at `call`. */
const fated = Effect.fn("fated")(function* (
  crash: TestCrash.Crash,
  { fate, copyHangs = false }: Sweep,
  call: number,
  node: Machine,
  submitting: ReturnType<typeof submitted>,
) {
  const reached = yield* Deferred.make<void>();
  const failpoints = yield* FailpointsControl;
  const arrive = Effect.andThen(
    Effect.sync(() => node.hangCopies(copyHangs)),
    Deferred.succeed(reached, undefined),
  ).pipe(Effect.asVoid);
  crash.watch(
    call,
    fate === "stops"
      ? arrive
      : Effect.andThen(failpoints.arm("sqliteFull", Number.POSITIVE_INFINITY), arrive),
  );
  const submission = yield* Effect.forkChild(Effect.exit(submitting));
  yield* Effect.raceFirst(Fiber.join(submission), Deferred.await(reached));
  assert.isTrue(Deferred.isDoneUnsafe(reached), `call ${call} never came`);
  if (fate === "stops") return;
  yield* Effect.replicateEffect(Effect.yieldNow, 200);
  yield* TestClock.adjust(PAUSED_AT_MOST);
  yield* Effect.replicateEffect(Effect.yieldNow, 200);
  yield* nonePaused(node, `full disk from call ${call}`);
});

const sweep = Effect.fn("TestBackupCrash.sweep")(function* (
  scenario: Scenario,
  shard: Shard,
  how: Sweep,
) {
  const { fate, servers } = how;
  const { machine: node, loggers } = yield* machineFor(
    scenario === "importRefused",
    scenario === "snapshot" || scenario === "offsite",
    scenario === "offsite" ? yield* TestS3.stubServer : undefined,
  );
  return yield* Effect.gen(function* () {
    const scene = yield* run(node, TestCrash.make(), arrange(node.bucket, servers));
    const counted = Effect.fn("counted")(function* () {
      const crash = TestCrash.make();
      const operation = yield* run(
        node,
        crash,
        consolesAttached(scene).pipe(
          Effect.andThen(Effect.sync(() => crash.arm(undefined))),
          Effect.andThen(submitted(scenario, scene)),
        ),
      );
      assert.strictEqual(operation.state, ENDS[scenario], operation.error ?? "");
      return crash.calls();
    });
    const total = yield* counted();
    const points = Arr.filter(Arr.range(1, total), (call) => (call - 1) % shard.of === shard.index);
    const retried: Array<number> = [];
    let known: ReadonlyArray<Ids.OperationId> = [];
    let last: number | undefined;
    for (const [done, call] of points.entries()) {
      const crash = TestCrash.make();
      const previous = last;
      yield* run(
        node,
        crash,
        Effect.gen(function* () {
          if (previous !== undefined) {
            const ended = yield* finished(scenario, scene, known);
            assert.strictEqual(ended.operation.state, ENDS[scenario], ended.operation.error ?? "");
            if (ended.retried) retried.push(previous);
          }
          yield* converged(scenario, scene, node, done + 1);
          known = yield* operationsOf(scenario);
          yield* consolesAttached(scene);
          if (fate !== "dies") {
            return yield* fated(crash, how, call, node, submitted(scenario, scene));
          }
          yield* crash.attempt(
            Effect.andThen(
              Effect.sync(() => crash.arm(call)),
              submitted(scenario, scene),
            ),
          );
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.die(
            `${scenario}: ${previous === undefined ? "after the clean run" : `after a crash at call ${previous} of ${total}`}: ${Cause.pretty(cause)}`,
          ),
        ),
      );
      if (fate === "dies") {
        assert.isTrue(crash.crashed(), `${scenario}: call ${call} of ${total} never came`);
      } else {
        yield* nonePaused(node, `stop at call ${call} of ${total}`);
        yield* Effect.replicateEffect(Effect.yieldNow, 200);
        // A worker the stopped node left reads on beside running servers: its copy is never used.
        node.forgiveUnsafe();
        node.hangCopies(false);
      }
      last = call;
    }
    yield* run(
      node,
      TestCrash.make(),
      Effect.gen(function* () {
        const ended = yield* finished(scenario, scene, known);
        if (ended.retried) retried.push(last ?? 0);
        yield* converged(scenario, scene, node, points.length + 1);
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.die(
          `${scenario}: after a crash at call ${last ?? 0} of ${total}: ${Cause.pretty(cause)}`,
        ),
      ),
    );
    const again = yield* counted();
    assert.strictEqual(again, total, `${scenario}: a clean run made other calls the second time`);
    assert.deepStrictEqual(retried, [], `${scenario}: crashes left operations waiting on a person`);
    return total;
  }).pipe(Effect.provideService(Logger.CurrentLoggers, loggers));
});

/** Per-shard timeout (boots ~20 crash points; up to ~26s under CPU contention). */
const SWEEP_BUDGET = 120_000;

const CRASHES: Sweep = { fate: "dies", servers: SERVERS.length };

export const suite = (scenario: Scenario, shard: Shard, how: Sweep = CRASHES) =>
  layer(TestStore.platform)(`${scenario} crash sweep`, (it) => {
    it.effect(
      `converges, leaving none of ${how.servers} paused, where the node ${how.fate} at any one call${how.copyHangs === true ? " and the copy hangs" : ""}, every ${shard.of} from call ${shard.index + 1}`,
      () =>
        Effect.map(sweep(scenario, shard, how), (total) => {
          assert.isAbove(total, 40);
        }),
      SWEEP_BUDGET,
    );
  });
