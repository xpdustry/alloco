import * as NodeFSP from "node:fs/promises";

import { Access, Ids, Ownership } from "@alloco/contract";
import { Retention } from "@alloco/contract/pure";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import { SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import { Memberships } from "#access/Memberships.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { Roles } from "#access/Roles.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { sha256Hex } from "#crypto/Crypto.ts";
import { Engine } from "#engine/Engine.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import { Label } from "#engine/Labels.ts";
import { EventBus } from "#events/EventBus.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import { Host } from "#host/Host.ts";
import { HOST_ROOT_GID, HOST_ROOT_UID, hostGid, hostUid } from "#host/Ownership.ts";
import * as ProjectQuota from "#host/ProjectQuota.ts";
import { StepFailed } from "#ops/Errors.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import { reserveOf } from "#storage/DiskRoom.ts";
import * as VolumeProvisioner from "#storage/VolumeProvisioner.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import * as Volumes from "#storage/Volumes.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import * as AllocoWorker from "#worker/AllocoWorker.ts";

import { BackupPolicies } from "./BackupPolicies.ts";
import { Backups } from "./Backups.ts";
import * as BackupSteps from "./BackupSteps.ts";
import {
  backupRows,
  excludedBy,
  firstRecord,
  IMAGE,
  includeManagedFiles,
  leftOutByBackups,
  managedEula,
  MiB,
  onNode,
  pause,
  present,
  ran,
  recordsOf,
  server,
  statesOf,
  VOLUME_ARCHIVE,
  WORKER,
  workerJobs,
  write,
} from "./TestBackups.ts";
import * as TestLifecycle from "./TestLifecycle.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

/**
 * A recipe without a console mounting a volume at each of `targets`, installing into the first
 * unless `steps` leaves it nothing to run.
 */
const installing = (
  targets: ReadonlyArray<string>,
  steps = `
  - name: Download
    shell: { script: "echo installing" }`,
) => `
slug: installing
name: Installing
runtime:
  image: ${IMAGE}
  user: { uid: 1000, gid: 1000 }
  cmd: [java, -jar, paper.jar]
  workingDir: /data
volumes:
${Arr.join(
  Arr.map(targets, (target, index) => `  - { name: v${index}, target: ${target} }`),
  "\n",
)}
install:${steps}
`;

layer(TestStore.platform, { buildPerTest: true })("Backups and restores", (it) => {
  it.effect("freezes every writer for the copy and puts each back after", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const game = yield* server(scene, "paper", "game");
        const app = yield* server(scene, "web", "app");
        yield* Ref.set(scene.script.watched, [game, app]);
        const observed1 = yield* statesOf([game, app]);
        assert.deepStrictEqual(observed1, ["running", "running"]);
        const backups = yield* Backups;
        const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(operation.state, "done");
        const during = yield* Ref.get(scene.script.seen);
        assert.deepStrictEqual(during, ["exited", "paused"]);
        const after = yield* statesOf([game, app]);
        assert.deepStrictEqual(after, ["running", "running"]);
        const record = yield* firstRecord(scene.admin, scene.project.id);
        assert.deepInclude(record, {
          kind: "manual",
          state: "done",
          sizeBytes: VOLUME_ARCHIVE.length,
        });
        assert.strictEqual(record.sha256, sha256Hex(VOLUME_ARCHIVE));
        const stored = yield* Effect.promise(() =>
          NodeFSP.readFile(`${scene.backupsDir}/${scene.volume.id}/${record.id}.tar.zst`),
        );
        assert.strictEqual(sha256Hex(stored), sha256Hex(VOLUME_ARCHIVE));
      }),
    ),
  );

  it.effect("freezes writers only for a snapshot, and archives it while they run", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const game = yield* server(scene, "paper", "game");
        const app = yield* server(scene, "web", "app");
        yield* Ref.set(scene.script.watched, [game, app]);
        const copies = yield* Ref.make<ReadonlyArray<unknown>>([]);
        yield* Ref.set(scene.script.duringCopy, (job) =>
          Ref.update(copies, (jobs) => [...jobs, job]),
        );
        yield* Ref.set(scene.script.copyResult, { status: "ok", snapshotted: true });
        const backups = yield* Backups;
        const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(operation.state, "done", operation.error ?? "");
        const [copy] = yield* Ref.get(copies);
        assert.include(copy, { snapshot: "/out/snapshot", archive: "/out/archive.tar.zst" });
        const during = yield* Ref.get(scene.script.seen);
        assert.deepStrictEqual(during, ["exited", "paused"]);
        // The pack reads the snapshot alone, its writers back as they were.
        const packs = yield* Ref.get(scene.script.packs);
        assert.lengthOf(packs, 1);
        assert.deepInclude(packs[0], { mounts: ["/out"], seen: ["running", "running"] });
        // Held to what the copy measured, as an archive the copy wrote would be.
        const maxBytes = Predicate.hasProperty(copy, "maxBytes") ? copy.maxBytes : undefined;
        assert.isAbove(Number(maxBytes), 0);
        assert.include(packs[0]?.job, {
          snapshot: "/out/snapshot",
          archive: "/out/archive.tar.zst",
          maxBytes,
        });
        const record = yield* firstRecord(scene.admin, scene.project.id);
        assert.deepInclude(record, { state: "done", sizeBytes: VOLUME_ARCHIVE.length });
        assert.strictEqual(record.sha256, sha256Hex(VOLUME_ARCHIVE));
        const host = yield* FakeHostControl;
        const scratch = BackupSteps.scratchRootOf(scene.volumesDir);
        const snapshot = yield* host.entry(`${scratch}/${record.id}/snapshot/entries.jsonl`);
        const left = yield* host.entry(`${scratch}/${record.id}`);
        assert.isUndefined(snapshot);
        assert.isUndefined(left);
      }),
    ),
  );

  it.effect("fails a backup whose snapshot cannot be archived, its writers left running", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const app = yield* server(scene, "web", "app");
        yield* Ref.set(scene.script.watched, [app]);
        yield* Ref.set(scene.script.copyResult, { status: "ok", snapshotted: true });
        yield* Ref.set(scene.script.packExit, AllocoWorker.EXIT_DISK_FULL);
        yield* Ref.set(scene.script.packResult, {
          status: "disk_full",
          detail: "/out/archive.tar.zst: write /out/archive.tar.zst: no space left on device",
        });
        const backups = yield* Backups;
        const failed = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(failed.state, "failed");
        assert.deepStrictEqual(
          Arr.map(failed.steps, (step) => step.state),
          ["done", "failed"],
        );
        assert.include(failed.error ?? "", "the volume's backup ran out of scratch space");
        const states = yield* statesOf([app]);
        assert.deepStrictEqual(states, ["running"]);
        const rows = yield* backupRows;
        assert.deepStrictEqual(rows, [["manual", "failed", 0]]);
        const host = yield* Host;
        const left = yield* host.listDir(BackupSteps.scratchRootOf(scene.volumesDir), "", {
          limit: 100,
        });
        assert.deepStrictEqual(left._tag === "listed" ? left.entries : undefined, []);
        const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
        assert.deepStrictEqual(locks, []);
      }),
    ),
  );

  it.effect("never backs up, restores or starts on a lost engine volume, nor makes it again", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const backups = yield* Backups;
        const done = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(done.state, "done");
        const good = yield* firstRecord(scene.admin, scene.project.id);
        const engine = yield* Engine;
        const [found] = yield* engine.listVolumes({ [Label.volume]: scene.volume.id });
        assert.isDefined(found);
        if (found === undefined) return;
        yield* engine.removeVolume(found.name);
        const before = (yield* workerJobs).length;

        const manual = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(manual.state, "failed");
        assert.include(manual.error, "is lost; it is never recreated empty");
        const scheduled = yield* ran(backups.scheduled(scene.volume.id));
        assert.strictEqual(scheduled.state, "failed");
        const restore = yield* ran(backups.restore(scene.admin, good.id, { keepStopped: false }));
        assert.strictEqual(restore.state, "failed");
        assert.include(restore.error, "is lost; it is never recreated empty");
        const rows = yield* backupRows;
        assert.deepStrictEqual(rows, [["manual", "done", 1]]);

        const started = yield* Effect.flip(server(scene, "paper", "game"));
        assert.include(started.message, "is lost; it is never recreated empty");
        assert.strictEqual((yield* workerJobs).length, before, "no worker ran");
        const servers = yield* engine.listContainers({ [Label.kind]: "server" });
        assert.deepStrictEqual(servers, []);
        const made = yield* Effect.flip(engine.inspectVolume(found.name));
        assert.strictEqual(made._tag, "EngineNotFound");
      }),
    ),
  );

  it.effect("runs no backup, safety backup or restore beside a duplicate writing the volume", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const unit = yield* server(scene, "paper", "game");
        const backups = yield* Backups;
        assert.strictEqual(
          (yield* ran(backups.backup(scene.admin, scene.volume.id))).state,
          "done",
        );
        const record = yield* firstRecord(scene.admin, scene.project.id);
        yield* TestLifecycle.stopNow(unit);
        const data = yield* present(scene.volume.allocation ?? undefined);
        const engine = yield* Engine;
        // Under the unit's labels and another name, binding the volume's directory.
        const duplicate = yield* engine.createContainer({
          name: "paper-duplicate",
          kind: "server",
          image: IMAGE,
          labels: { [Label.unit]: unit },
          resources: { cpuMillis: 100, memoryBytes: 64 * MiB },
          user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
          network: { mode: "none" },
          mounts: [{ type: "folder", source: data.directory, target: "/data" }],
        });
        yield* engine.startContainer(duplicate);
        const before = (yield* workerJobs).length;

        const backedUp = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(backedUp.state, "failed");
        assert.include(backedUp.error, "paper-duplicate");
        const restored = yield* ran(
          backups.restore(scene.admin, record.id, { keepStopped: false }),
        );
        assert.strictEqual(restored.state, "failed");
        assert.include(restored.error, "paper-duplicate");
        assert.strictEqual((yield* workerJobs).length, before, "no worker ran beside it");
        const still = yield* engine.inspectContainer(duplicate);
        assert.isTrue(still.state.running, "alloco never stops what it does not own");
      }),
    ),
  );

  it.effect("keeps a paused writer paused through reconciler passes during the copy (B17)", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const supervisor = yield* UnitReconciler;
        const app = yield* server(scene, "web", "app");
        yield* Ref.set(scene.script.watched, [app]);
        const context = yield* Effect.context<ReadDb | Engine>();
        const during = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([]);
        const look = Effect.andThen(statesOf([app]), (states) =>
          Ref.update(during, (all) => [...all, states]),
        ).pipe(Effect.provideContext(context), Effect.orDie);
        // Every kind of pass the node runs on its own, while the copy reads the volume.
        yield* Ref.set(scene.script.duringCopy, () =>
          Effect.all(
            [
              look,
              supervisor.reconcile(app),
              look,
              supervisor.reconcileAll,
              look,
              supervisor.sweep,
              supervisor.wake(app),
              supervisor.reconcile(app),
              look,
            ],
            { concurrency: 1, discard: true },
          ),
        );
        const backups = yield* Backups;
        const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(operation.state, "done", operation.error ?? "");
        const seen = yield* Ref.get(during);
        assert.deepStrictEqual(seen, [["paused"], ["paused"], ["paused"], ["paused"]]);
        const after = yield* statesOf([app]);
        assert.deepStrictEqual(after, ["running"]);
      }),
    ),
  );

  it.effect("never ends a backup done while a writer it paused stays paused", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const app = yield* server(scene, "web", "app");
        yield* Ref.set(scene.script.watched, [app]);
        const control = yield* FakeEngineControl;
        yield* control.failNext("unpause container");
        const backups = yield* Backups;
        const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(operation.state, "failed");
        const during = yield* Ref.get(scene.script.seen);
        assert.deepStrictEqual(during, ["paused"]);
        // The step's cleanup put it back; nothing it recorded is left to put back.
        const after = yield* statesOf([app]);
        assert.deepStrictEqual(after, ["running"]);
        const writers =
          yield* TestAccess.select`SELECT writer_states_json FROM operation_step WHERE operation_id = ${operation.id}`;
        assert.deepStrictEqual(writers, [["[]"], ["[]"]]);
      }),
    ),
  );

  it.effect("fails a backup whose copy fails: its writers run again, nothing held or kept", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const game = yield* server(scene, "paper", "game");
        const app = yield* server(scene, "web", "app");
        yield* Ref.set(scene.script.watched, [game, app]);
        yield* Ref.set(scene.script.copyExit, 2);
        const backups = yield* Backups;
        const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(operation.state, "failed");
        assert.match(operation.error ?? "", /the volume's backup failed/u);
        assert.deepStrictEqual(
          Arr.map(operation.steps, (step) => step.state),
          ["failed", "cancelled"],
        );
        const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
        assert.deepStrictEqual(locks, []);
        const scratch = yield* Effect.flatMap(Host, (host) =>
          host.listDir(`${scene.volumesDir}/.scratch`, "", { limit: 100 }),
        );
        assert.deepStrictEqual(scratch._tag === "listed" ? scratch.entries : undefined, []);
        const observed2 = yield* Ref.get(scene.script.seen);
        assert.deepStrictEqual(observed2, ["exited", "paused"]);
        const observed3 = yield* statesOf([game, app]);
        assert.deepStrictEqual(observed3, ["running", "running"]);
        assert.deepStrictEqual(
          Arr.flatMap(operation.steps, (step) => step.writers),
          [],
        );
        const observed4 = yield* backupRows;
        assert.deepStrictEqual(observed4, []);
      }),
    ),
  );

  it.effect("lets go of the volume and its writers once copied, before the upload", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const game = yield* server(scene, "paper", "game");
        const uploading = yield* Deferred.make<void>();
        const upload = yield* Deferred.make<void>();
        yield* Ref.set(scene.script.aroundRun, (tag, run) =>
          tag === BackupSteps.STEPS.store
            ? Deferred.succeed(uploading, undefined).pipe(
                Effect.andThen(Deferred.await(upload)),
                Effect.andThen(run),
              )
            : run,
        );
        const backups = yield* Backups;
        const operationRunner = yield* OperationRunner;
        const { operationId: id } = yield* backups.backup(scene.admin, scene.volume.id);
        yield* Deferred.await(uploading);
        const held = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
        assert.deepStrictEqual(held, [], "the upload holds no lock");
        yield* TestLifecycle.stopNow(game);
        const states = yield* statesOf([game]);
        assert.deepStrictEqual(states, ["exited"]);
        const started = yield* TestLifecycle.startNow(game);
        assert.strictEqual(started._tag, "started");
        yield* Deferred.succeed(upload, undefined);
        const operation = yield* operationRunner.awaitOperation(id);
        assert.strictEqual(operation.state, "done");
        const rows = yield* backupRows;
        assert.deepStrictEqual(rows, [["manual", "done", 1]]);
      }),
    ),
  );

  it.effect("uploads a copied backup of a volume deleted before its upload", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const uploading = yield* Deferred.make<void>();
        const upload = yield* Deferred.make<void>();
        yield* Ref.set(scene.script.aroundRun, (tag, run) =>
          tag === BackupSteps.STEPS.store
            ? Deferred.succeed(uploading, undefined).pipe(
                Effect.andThen(Deferred.await(upload)),
                Effect.andThen(run),
              )
            : run,
        );
        const backups = yield* Backups;
        const operationRunner = yield* OperationRunner;
        const { operationId: id } = yield* backups.backup(scene.admin, scene.volume.id);
        yield* Deferred.await(uploading);
        const volumes = yield* Volumes.Volumes;
        yield* volumes.delete(scene.admin, scene.volume.id, { deleteBackups: false });
        const gone = yield* Effect.flip(
          Effect.flatMap(ReadDb, (readDb) => readDb.read(VolumeRows.fetchVolume(scene.volume.id))),
        );
        assert.strictEqual(gone._tag, "NotFound");
        yield* Deferred.succeed(upload, undefined);
        const operation = yield* operationRunner.awaitOperation(id);
        assert.strictEqual(operation.state, "done");
        const rows = yield* TestAccess.select`
          SELECT kind, state, project_id, volume_id, volume_name
          FROM backup
        `;
        assert.deepStrictEqual(rows, [
          ["manual", "done", scene.project.id, scene.volume.id, "world"],
        ]);
        const files = yield* Effect.promise(() =>
          NodeFSP.readdir(`${scene.backupsDir}/${scene.volume.id}`),
        );
        assert.strictEqual(files.length, 1);
      }),
    ),
  );

  it.effect("never prunes the backup an unfinished restore reads", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const policies = yield* BackupPolicies;
        const policy = yield* policies.create(scene.admin, scene.org, {
          name: "latest",
          tiers: { last: 1 },
          destination: { kind: "local" },
        });
        yield* write(
          SqlClient.SqlClient.use(
            (sql) =>
              sql`UPDATE volume SET backup_policy_id = ${policy.id} WHERE id = ${scene.volume.id}`,
          ),
        );
        const backups = yield* Backups;
        const operationRunner = yield* OperationRunner;
        const older = yield* ran(backups.scheduled(scene.volume.id));
        assert.strictEqual(older.state, "done");
        const source = yield* firstRecord(scene.admin, scene.project.id);
        yield* TestClock.adjust("1 hour");

        // The next scheduled backup lets go of the volume once copied, and waits to upload.
        const stores = yield* Ref.make(0);
        const uploading = yield* Deferred.make<void>();
        const upload = yield* Deferred.make<void>();
        const replacing = yield* Deferred.make<void>();
        const replace = yield* Deferred.make<void>();
        yield* Ref.set(scene.script.aroundRun, (tag, run) =>
          tag === BackupSteps.STEPS.store
            ? Effect.flatMap(
                Ref.getAndUpdate(stores, (n) => n + 1),
                (n) =>
                  n === 0
                    ? Deferred.succeed(uploading, undefined).pipe(
                        Effect.andThen(Deferred.await(upload)),
                        Effect.andThen(run),
                      )
                    : run,
              )
            : tag === BackupSteps.STEPS.replace
              ? Deferred.succeed(replacing, undefined).pipe(
                  Effect.andThen(Deferred.await(replace)),
                  Effect.andThen(run),
                )
              : run,
        );
        const newer = yield* backups.scheduled(scene.volume.id);
        yield* Deferred.await(uploading);
        // Meanwhile a restore of the older one takes the volume, and waits to replace it.
        const restoring = yield* backups.restore(scene.admin, source.id, { keepStopped: false });
        yield* Deferred.await(replacing);
        yield* Deferred.succeed(upload, undefined);
        const stored = yield* operationRunner.awaitOperation(newer);
        assert.strictEqual(stored.state, "done");
        const kept = yield* TestAccess.select`SELECT state FROM backup WHERE id = ${source.id}`;
        assert.deepStrictEqual(kept, [["done"]], "the restore's source outlives the prune");
        const refused = yield* Effect.flip(backups.delete(scene.admin, source.id));
        assert.strictEqual(refused._tag, "Conflict");

        yield* Deferred.succeed(replace, undefined);
        const restored = yield* operationRunner.awaitOperation(restoring);
        assert.strictEqual(restored.state, "done");
        const restores = yield* Ref.get(scene.script.restores);
        assert.strictEqual(restores, 1);
      }),
    ),
  );

  it.effect("fails a scheduled backup whose upload fails, holding nothing for the next one", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const game = yield* server(scene, "paper", "game");
        yield* Ref.set(scene.script.archive, undefined);
        const backups = yield* Backups;
        const failed = yield* ran(backups.scheduled(scene.volume.id));
        assert.strictEqual(failed.state, "failed");
        assert.include(failed.error, " is missing from storage.");
        assert.deepStrictEqual(
          Arr.map(failed.steps, (step) => step.state),
          ["done", "failed"],
        );
        const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
        assert.deepStrictEqual(locks, []);
        const rows = yield* backupRows;
        assert.deepStrictEqual(rows, [["scheduled", "failed", 0]]);
        const scratch = yield* Effect.flatMap(Host, (host) =>
          host.listDir(`${scene.volumesDir}/.scratch`, "", { limit: 100 }),
        );
        assert.deepStrictEqual(scratch._tag === "listed" ? scratch.entries : undefined, []);
        // Power stays with people: no operation answers for the server.
        const states = yield* statesOf([game]);
        assert.deepStrictEqual(states, ["running"]);
        const supervisor = yield* UnitReconciler;
        yield* supervisor.stop(scene.admin, game);
        const states2 = yield* statesOf([game]);
        assert.deepStrictEqual(states2, ["exited"]);
        yield* supervisor.start(scene.admin, game);
        yield* TestLifecycle.started(game);
        const states3 = yield* statesOf([game]);
        assert.deepStrictEqual(states3, ["running"]);

        yield* Ref.set(scene.script.archive, VOLUME_ARCHIVE);
        const next = yield* ran(backups.scheduled(scene.volume.id));
        assert.strictEqual(next.state, "done");
        const rows2 = yield* backupRows;
        assert.deepStrictEqual(rows2, [
          ["scheduled", "failed", 0],
          ["scheduled", "done", 1],
        ]);
      }),
    ),
  );

  it.effect("fails a scheduled backup whose copy fails, its writers put back", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const game = yield* server(scene, "paper", "game");
        const app = yield* server(scene, "web", "app");
        yield* Ref.set(scene.script.watched, [game, app]);
        yield* Ref.set(scene.script.copyExit, 2);
        const backups = yield* Backups;
        const failed = yield* ran(backups.scheduled(scene.volume.id));
        assert.strictEqual(failed.state, "failed");
        const seen = yield* Ref.get(scene.script.seen);
        assert.deepStrictEqual(seen, ["exited", "paused"]);
        const states = yield* statesOf([game, app]);
        assert.deepStrictEqual(states, ["running", "running"]);
        const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
        assert.deepStrictEqual(locks, []);
        const rows = yield* backupRows;
        assert.deepStrictEqual(rows, []);
      }),
    ),
  );

  it.effect("saves and stops a game over its console for a backup and for a restore", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const recipeRevision = yield* TestLifecycle.recipeRevision();
        const game = yield* server(scene, "paper", "game", { recipeRevision });
        const control = yield* FakeEngineControl;
        const container = yield* TestLifecycle.started(game);
        /** The game's run answering its console, as each stop finds it. */
        const obeying = Effect.andThen(
          TestLifecycle.consoleAttached(game),
          TestLifecycle.obeys(container, { saves: true, exits: true }),
        );
        const backups = yield* Backups;
        yield* obeying;
        const backedUp = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(backedUp.state, "done");
        const written = yield* TestLifecycle.stdinOf(container);
        assert.strictEqual(written, "save alloco\nexit\n");

        yield* obeying;
        const record = yield* firstRecord(scene.admin, scene.project.id);
        const restored = yield* ran(
          backups.restore(scene.admin, record.id, { keepStopped: false }),
        );
        assert.strictEqual(restored.state, "done");
        const twice = yield* TestLifecycle.stdinOf(container);
        assert.strictEqual(twice, "save alloco\nexit\nsave alloco\nexit\n");
        const calls = yield* control.calls;
        assert.notInclude(calls, "stop container", "each stop exited by itself, unsignalled");
        const states = yield* statesOf([game]);
        assert.deepStrictEqual(states, ["running"]);
      }),
    ),
  );

  it.effect("prunes scheduled backups by policy, never manual or safety ones", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const policies = yield* BackupPolicies;
        const policy = yield* policies.create(scene.admin, scene.org, {
          name: "latest",
          tiers: { last: 1 },
          destination: { kind: "local" },
        });
        yield* write(
          SqlClient.SqlClient.use(
            (sql) =>
              sql`UPDATE volume SET backup_policy_id = ${policy.id} WHERE id = ${scene.volume.id}`,
          ),
        );
        const backups = yield* Backups;
        const manual = yield* ran(backups.backup(scene.admin, scene.volume.id));
        yield* TestClock.adjust("1 hour");
        for (const _ of Arr.range(1, 3)) {
          yield* ran(backups.scheduled(scene.volume.id));
          yield* TestClock.adjust("1 hour");
        }
        const first = yield* firstRecord(scene.admin, scene.project.id);
        const restored = yield* ran(backups.restore(scene.admin, first.id, { keepStopped: false }));
        yield* TestClock.adjust("1 hour");
        yield* ran(backups.scheduled(scene.volume.id));
        assert.deepStrictEqual([manual.state, restored.state], ["done", "done"]);
        const observed5 = yield* backupRows;
        assert.deepStrictEqual(observed5, [
          ["manual", "done", 1],
          ["safety", "done", 1],
          ["scheduled", "done", 1],
        ]);
        const files = yield* Effect.promise(() =>
          NodeFSP.readdir(`${scene.backupsDir}/${scene.volume.id}`),
        );
        assert.strictEqual(files.length, 3);
      }),
    ),
  );

  it.effect("restores only with Data full on the project and Power write on every mounter", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const paper = yield* server(scene, "paper", "game");
        const viewer = yield* server(scene, "viewer", "app", { readOnly: true });
        const backups = yield* Backups;
        yield* ran(backups.backup(scene.admin, scene.volume.id));
        const record = yield* firstRecord(scene.admin, scene.project.id);
        const roles = yield* Roles;
        const archivist = yield* roles.create(scene.admin, scene.org, {
          name: "Archivist",
          levels: {
            console: "none",
            power: "read",
            data: "full",
            config: "read",
            network: "none",
            access: "none",
            node: "none",
          },
        });
        const pia = yield* TestAccess.join(
          scene.admin,
          "pia",
          Access.projectScope(scene.project.id),
          archivist.id,
        );
        const memberships = yield* Memberships;
        const operateAs = Effect.fn("operateAs")(function* (unit: Ids.UnitId) {
          const invite = yield* memberships.createInvite(scene.admin, {
            scope: Access.unitScope(unit),
            role: Access.OPERATOR_ROLE_ID,
          });
          yield* memberships.acceptInvite(Redacted.make(invite.code), {
            kind: "existing",
            principal: pia.principal,
          });
        });
        yield* operateAs(paper);
        const operator = yield* TestAccess.join(
          scene.admin,
          "otto",
          Access.orgScope(scene.org),
          Access.OPERATOR_ROLE_ID,
        );
        const refusals = yield* Effect.forEach(
          [pia.principal, operator.principal],
          (principal) =>
            TestAccess.refusal(backups.restore(principal, record.id, { keepStopped: true })),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(refusals, ["Forbidden", "Forbidden"]);
        yield* operateAs(viewer);
        const restored = yield* ran(
          backups.restore(pia.principal, record.id, { keepStopped: true }),
        );
        assert.strictEqual(restored.state, "done");
      }),
    ),
  );

  it.effect("refuses a restored volume whose directory no longer carries its quota project", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const backups = yield* Backups;
        const host = yield* FakeHostControl;
        yield* ran(backups.backup(scene.admin, scene.volume.id));
        const record = yield* firstRecord(scene.admin, scene.project.id);
        const allocation = yield* present(scene.volume.allocation ?? undefined);
        // The kernel's record for the project is still there; the directory's inode lost it.
        yield* host.setProjectOf(allocation.directory, { projectId: 0, inherit: false });
        const restore = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
        assert.strictEqual(restore.state, "needs_attention");
        assert.include(
          restore.error ?? "",
          `charged to project 0 without inheritance, not its quota project ${String(allocation.quotaProjectId)}`,
        );
      }),
    ),
  );

  it.effect("refuses a backup larger than the volume could ever hold, stopping nothing", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const backups = yield* Backups;
        yield* ran(backups.backup(scene.admin, scene.volume.id));
        const record = yield* firstRecord(scene.admin, scene.project.id);
        yield* write(
          SqlClient.SqlClient.use(
            (sql) => sql`UPDATE backup SET size_bytes = ${80 * MiB} WHERE id = ${record.id}`,
          ),
        );
        const before = (yield* workerJobs).length;
        const refused = yield* Effect.flip(
          backups.restore(scene.admin, record.id, { keepStopped: false }),
        );
        assert.strictEqual(refused._tag, "Conflict");
        assert.include(refused.message, "Raise its cap first.");
        assert.strictEqual((yield* workerJobs).length, before, "no worker ran");
      }),
    ),
  );

  it.effect("takes a safety backup first, stops every mounter and restarts the running ones", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const writer = yield* server(scene, "paper", "game");
        const reader = yield* server(scene, "viewer", "app", { readOnly: true });
        const backups = yield* Backups;
        yield* ran(backups.backup(scene.admin, scene.volume.id));
        const record = yield* firstRecord(scene.admin, scene.project.id);
        const kept = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
        assert.strictEqual(kept.state, "done");
        const observed6 = yield* statesOf([writer, reader]);
        assert.deepStrictEqual(observed6, ["exited", "exited"]);
        const observed7 = yield* Ref.get(scene.script.restores);
        assert.strictEqual(observed7, 1);
        yield* TestLifecycle.startNow(writer);
        yield* TestLifecycle.startNow(reader);
        const restarted = yield* ran(
          backups.restore(scene.admin, record.id, { keepStopped: false }),
        );
        assert.strictEqual(restarted.state, "done");
        const observed8 = yield* statesOf([writer, reader]);
        assert.deepStrictEqual(observed8, ["running", "running"]);
        const observed9 = yield* backupRows;
        assert.deepStrictEqual(observed9, [
          ["manual", "done", 1],
          ["safety", "done", 1],
          ["safety", "done", 1],
        ]);
      }),
    ),
  );

  it.effect.each([
    { include: false, backedUpWithout: ["eula.txt", "gone.txt"] },
    { include: true, backedUpWithout: ["gone.txt"] },
  ])(
    "decides what every backup and restore leaves out by one rule (managed files included: $include)",
    ({ include, backedUpWithout }) =>
      onNode((scene) =>
        Effect.gen(function* () {
          const unit = yield* server(scene, "paper", "game");
          yield* managedEula(unit);
          // A path nothing manages any more, until alloco unlinks it: a leftover, never backed up.
          yield* write(
            SqlClient.SqlClient.use(
              (sql) => sql`
              INSERT INTO file_redaction (unit_id, volume_id, rel_path, redacted_content, created_at)
              VALUES (${unit}, ${scene.volume.id}, 'gone.txt', '', 0)
            `,
            ),
          );
          yield* includeManagedFiles(scene, include);
          const backups = yield* Backups;
          yield* ran(backups.backup(scene.admin, scene.volume.id));
          yield* ran(backups.scheduled(scene.volume.id));
          const manual = yield* Effect.flatMap(recordsOf(scene.admin, scene.project.id), (all) =>
            present(all.find((record) => record.kind === "manual")),
          );
          const restored = yield* ran(
            backups.restore(scene.admin, manual.id, { keepStopped: true }),
          );
          assert.strictEqual(restored.state, "done");
          // Manual, scheduled, then the restore's safety backup; the restore itself.
          const backedUp = yield* excludedBy("backup");
          const restoredOver = yield* excludedBy("restore");
          assert.deepStrictEqual(backedUp, [backedUpWithout, backedUpWithout, backedUpWithout]);
          assert.deepStrictEqual(restoredOver, [["eula.txt", "gone.txt"]]);
          const records = yield* recordsOf(scene.admin, scene.project.id);
          assert.deepStrictEqual(
            records.map((record) => [record.kind, record.includesManagedFiles]),
            [
              ["safety", include],
              ["scheduled", include],
              ["manual", include],
            ],
          );
          // Recorded when copied, never read again: turning it around changes no backup taken.
          yield* includeManagedFiles(scene, !include);
          const after = yield* recordsOf(scene.admin, scene.project.id);
          assert.deepStrictEqual(
            after.map((record) => record.includesManagedFiles),
            [include, include, include],
          );
        }),
      ),
  );

  it.effect.each([
    { mounted: "by no server", by: [], leftOut: [] },
    { mounted: "by an app", by: ["app"], leftOut: [] },
    { mounted: "as a recipe's first volume", by: ["first"], leftOut: [".alloco"] },
    { mounted: "as a recipe's second volume", by: ["second"], leftOut: [] },
    { mounted: "as the first volume of a recipe with no steps", by: ["idle"], leftOut: [] },
    { mounted: "by an app and as a recipe's first", by: ["app", "first"], leftOut: [".alloco"] },
  ] as const)(
    "leaves a root .alloco out only where a recipe installs (mounted $mounted)",
    ({ by, leftOut }) =>
      onNode((scene) =>
        Effect.gen(function* () {
          for (const mounter of by) {
            if (mounter === "app") {
              yield* server(scene, "web", "app");
              continue;
            }
            const volumes =
              mounter === "second" ? ["/opt/server", "/data"] : ["/data", "/opt/server"];
            const recipeRevision = yield* TestLifecycle.recipeRevision(
              mounter === "idle" ? installing(volumes, " []") : installing(volumes),
            );
            yield* server(scene, mounter, "game", { recipeRevision });
          }
          const backups = yield* Backups;
          yield* ran(backups.backup(scene.admin, scene.volume.id));
          const record = yield* firstRecord(scene.admin, scene.project.id);
          yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
          // The manual backup, then the restore's safety backup.
          const backedUp = yield* leftOutByBackups;
          assert.deepStrictEqual(backedUp, [leftOut, leftOut]);
        }),
      ),
  );

  it.effect(
    "takes the right to reveal a project's secrets to include managed files, restore them or download them",
    () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const paper = yield* server(scene, "paper", "game");
          yield* managedEula(paper);
          const backups = yield* Backups;
          const volumes = yield* Volumes.Volumes;
          const roles = yield* Roles;
          const archivist = yield* roles.create(scene.admin, scene.org, {
            name: "Archivist",
            levels: {
              console: "none",
              power: "write",
              data: "full",
              config: "read",
              network: "none",
              access: "none",
              node: "none",
            },
          });
          const pia = yield* TestAccess.join(
            scene.admin,
            "pia",
            Access.projectScope(scene.project.id),
            archivist.id,
          );
          const agent = yield* TestAccess.agent(scene.admin, [
            { scope: Access.projectScope(scene.project.id), roleId: archivist.id },
          ]);
          const setting = (principal: Principal, include: boolean) =>
            Effect.flatMap(volumes.get(scene.admin, scene.volume.id), (read) =>
              volumes.setBackupPolicy(principal, scene.volume.id, {
                backupPolicyId: null,
                includeManagedFiles: include,
                revision: read.value.revision,
              }),
            );

          // Editing the backup settings alone turns it off, and changes the policy, but never on.
          const refused = yield* TestAccess.refusal(setting(pia.principal, true));
          assert.strictEqual(refused, "Forbidden");
          const off = yield* setting(pia.principal, false);
          assert.isFalse(off.includeManagedFiles);
          // A token holds only its grants, whatever its owner holds.
          const beyond = yield* TestAccess.refusal(setting(agent, true));
          assert.strictEqual(beyond, "Forbidden");
          const on = yield* setting(scene.admin, true);
          assert.isTrue(on.includeManagedFiles);

          yield* ran(backups.backup(scene.admin, scene.volume.id));
          const holding = yield* firstRecord(scene.admin, scene.project.id);
          assert.isTrue(holding.includesManagedFiles);
          yield* setting(pia.principal, false);
          yield* ran(backups.backup(scene.admin, scene.volume.id));
          const plain = yield* firstRecord(scene.admin, scene.project.id);
          assert.isFalse(plain.includesManagedFiles);

          // Every route that hands a backup's bytes over: a download, a restore in place, and a
          // restore into another volume of the project.
          const other = yield* volumes.create(scene.admin, scene.project.id, {
            name: "copy",
            capBytes: 64 * MiB,
            ownerUid: 1000,
            ownerGid: 1000,
          });
          const outcome = <A, E extends { readonly _tag: string }, R>(
            call: Effect.Effect<A, E, R>,
          ) => Effect.match(call, { onFailure: (error) => error._tag, onSuccess: () => "ok" });
          const restoring = (principal: Principal, backup: Ids.BackupId, into?: Ids.VolumeId) =>
            backups
              .restore(principal, backup, { keepStopped: true, volumeId: into })
              .pipe(ran, outcome);
          const routes = (principal: Principal, backup: Ids.BackupId) =>
            Effect.all(
              [
                outcome(backups.download(principal, backup)),
                restoring(principal, backup),
                restoring(principal, backup, other.id),
              ],
              { concurrency: 1 },
            );
          const byPerson = yield* routes(pia.principal, holding.id);
          assert.deepStrictEqual(byPerson, ["Forbidden", "Forbidden", "Forbidden"]);
          const byToken = yield* routes(agent, holding.id);
          assert.deepStrictEqual(byToken, ["Forbidden", "Forbidden", "Forbidden"]);
          const plainly = yield* routes(pia.principal, plain.id);
          assert.deepStrictEqual(plainly, ["ok", "ok", "ok"]);
        }),
      ),
  );

  it.effect("stages the archive for the owner alone and restores it as the owner", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const backups = yield* Backups;
        yield* ran(backups.backup(scene.admin, scene.volume.id));
        const record = yield* firstRecord(scene.admin, scene.project.id);
        const restored = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
        assert.strictEqual(restored.state, "done");
        const staged = yield* Ref.get(scene.script.staged);
        assert.deepStrictEqual(staged, [
          { uid: HOST_ROOT_UID, gid: HOST_ROOT_GID, mode: 0o711 },
          {
            uid: hostUid(scene.volume.owner?.uid ?? 0),
            gid: hostGid(scene.volume.owner?.gid ?? 0),
            mode: 0o400,
          },
        ]);
        const control = yield* FakeEngineControl;
        const created = yield* control.created;
        const restoring = Arr.findFirst(created, (body) => body.body.Cmd?.[0] === "restore").pipe(
          Option.map((found) => found.body),
          Option.getOrUndefined,
        );
        const worker = yield* present(restoring);
        assert.deepStrictEqual(worker.Entrypoint, AllocoWorker.WORKER_ENTRYPOINT);
        assert.strictEqual(worker.User, `${scene.volume.owner?.uid}:${scene.volume.owner?.gid}`);
        assert.deepStrictEqual(
          Arr.map(worker.HostConfig.Mounts, (mount) => [mount.Target, mount.ReadOnly]),
          [
            ["/v", false],
            ["/in", true],
          ],
        );
      }),
    ),
  );

  it.effect(
    "fails a backup its worker refuses, saying why, holding nothing and storing nothing",
    () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const game = yield* server(scene, "paper", "game");
          const backups = yield* Backups;
          yield* Ref.set(scene.script.copyExit, AllocoWorker.EXIT_REFUSED);
          yield* Ref.set(scene.script.copyResult, {
            status: "refused",
            detail: "world/caf\\xE9.dat: the name is not UTF-8: rename or remove it",
          });
          const refused = yield* ran(backups.backup(scene.admin, scene.volume.id));
          assert.strictEqual(refused.state, "failed");
          assert.strictEqual(
            refused.error,
            "the volume's backup was refused: world/caf\\xE9.dat: the name is not UTF-8: rename or remove it",
          );
          assert.deepStrictEqual(
            Arr.map(refused.steps, (step) => step.state),
            ["failed", "cancelled"],
          );
          assert.deepStrictEqual(
            Arr.flatMap(refused.steps, (step) => step.writers),
            [],
          );
          const resumed = yield* statesOf([game]);
          assert.deepStrictEqual(resumed, ["running"]);
          const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
          assert.deepStrictEqual(locks, []);
          const host = yield* Host;
          const scratch = yield* host.listDir(`${scene.volumesDir}/.scratch`, "", { limit: 100 });
          assert.deepStrictEqual(scratch, { _tag: "listed", entries: [], truncated: false });
          const stored = yield* backupRows;
          assert.deepStrictEqual(stored, []);
          const operationRunner = yield* OperationRunner;
          const settled = yield* Effect.flip(
            operationRunner.recover(scene.admin, refused.id, "retry"),
          );
          assert.strictEqual(settled._tag, "OperationNotRecoverable");

          yield* Ref.set(scene.script.copyExit, AllocoWorker.EXIT_DISK_FULL);
          yield* Ref.set(scene.script.copyResult, {
            status: "disk_full",
            detail: "/out/archive.tar.zst: write /out/archive.tar.zst: no space left on device",
          });
          const scratchFull = yield* ran(backups.backup(scene.admin, scene.volume.id));
          assert.strictEqual(scratchFull.state, "failed");
          assert.include(
            scratchFull.error ?? "",
            "the volume's backup ran out of scratch space: /out/archive.tar.zst: write /out/archive.tar.zst: no space left on device",
          );
          assert.notInclude(scratchFull.error ?? "", "does not fit the volume");
        }),
      ),
  );

  it.effect(
    "refuses an archive its worker refuses before deleting anything, putting its servers back",
    () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const writer = yield* server(scene, "paper", "game");
          const backups = yield* Backups;
          yield* ran(backups.backup(scene.admin, scene.volume.id));
          const record = yield* firstRecord(scene.admin, scene.project.id);
          yield* Ref.set(scene.script.restoreExit, AllocoWorker.EXIT_REFUSED);
          yield* Ref.set(scene.script.restoreResult, {
            status: "refused",
            detail: "dev: character devices are refused",
            mutated: false,
          });
          const restore = yield* ran(
            backups.restore(scene.admin, record.id, { keepStopped: false }),
          );
          assert.strictEqual(restore.state, "failed");
          assert.include(
            restore.error ?? "",
            `backup ${record.id} was refused: dev: character devices are refused; nothing was changed`,
          );
          const observed11 = yield* statesOf([writer]);
          assert.deepStrictEqual(observed11, ["running"]);
          const safety = yield* TestAccess.select`SELECT state FROM backup WHERE kind = 'safety'`;
          assert.deepStrictEqual(safety, [["done"]]);
          // The volume is as its server left it: no copy of it is pinned.
          const pinned = yield* TestAccess.select`SELECT restore_safety_id FROM volume`;
          assert.deepStrictEqual(pinned, [[null]]);
        }),
      ),
  );

  it.effect(
    "puts a restore's servers back as they were whichever step ends it before it writes",
    () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const writer = yield* server(scene, "paper", "game");
          const reader = yield* server(scene, "viewer", "app", { readOnly: true });
          const idle = yield* server(scene, "spare", "game");
          yield* pause(reader);
          yield* TestLifecycle.stopNow(idle);
          const backups = yield* Backups;
          yield* ran(backups.backup(scene.admin, scene.volume.id));
          const record = yield* firstRecord(scene.admin, scene.project.id);
          const failing = (tag: string, after: boolean) =>
            Ref.set(scene.script.aroundRun, (ran, run) => {
              if (ran !== tag) return run;
              const failed = StepFailed.make({ reason: `${tag} failed` });
              return after ? Effect.andThen(run, failed) : failed;
            });
          const cases = [
            {
              // The safety backup's worker refuses the volume.
              arrange: Effect.andThen(
                Ref.set(scene.script.copyExit, AllocoWorker.EXIT_REFUSED),
                Ref.set(scene.script.copyResult, {
                  status: "refused",
                  detail: "dev: character devices are refused",
                }),
              ),
              error: "the volume's backup was refused",
              steps: ["done", "done", "failed", "cancelled", "cancelled", "cancelled"],
            },
            {
              // The safety backup cannot be stored.
              arrange: failing(BackupSteps.STEPS.store, false),
              error: "store failed",
              steps: ["done", "done", "done", "failed", "cancelled", "cancelled"],
            },
            {
              // `stop` stopped every mounter, then failed.
              arrange: failing(BackupSteps.STEPS.stop, true),
              error: "stop failed",
              steps: ["done", "failed", "cancelled", "cancelled", "cancelled", "cancelled"],
            },
          ];
          for (const { arrange, error, steps } of cases) {
            yield* Ref.set(scene.script.copyExit, 0);
            yield* Ref.set(scene.script.copyResult, undefined);
            yield* Ref.set(scene.script.aroundRun, (_tag, run) => run);
            yield* arrange;
            const restore = yield* ran(
              backups.restore(scene.admin, record.id, { keepStopped: true }),
            );
            assert.strictEqual(restore.state, "failed");
            assert.include(restore.error ?? "", error);
            assert.deepStrictEqual(
              Arr.map(restore.steps, (step) => step.state),
              steps,
            );
            yield* TestLifecycle.recorded;
            const states = yield* statesOf([writer, reader, idle]);
            // The reader, paused outside alloco, runs again: nothing but an operation freezes it.
            assert.deepStrictEqual(states, ["running", "running", "exited"], error);
            const restores = yield* Ref.get(scene.script.restores);
            assert.strictEqual(restores, 0, "nothing was restored");
            const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
            assert.deepStrictEqual(locks, []);
          }

          // `replace` stopped before its handler ran at all (interrupted, say): it waits on a
          // person, and their abandon puts the servers back, since nothing was written.
          const operationRunner = yield* OperationRunner;
          yield* Ref.set(scene.script.aroundRun, (_tag, run) => run);
          yield* failing(BackupSteps.STEPS.replace, false);
          const interrupted = yield* ran(
            backups.restore(scene.admin, record.id, { keepStopped: false }),
          );
          assert.strictEqual(interrupted.state, "needs_attention");
          yield* operationRunner.recover(scene.admin, interrupted.id, "abandon");
          const back = yield* statesOf([writer, reader, idle]);
          assert.deepStrictEqual(back, ["running", "running", "exited"]);

          // Once `replace` may have written, the volume no longer holds what they ran on: a
          // person's abandon leaves every server stopped.
          yield* failing(BackupSteps.STEPS.replace, true);
          const halfway = yield* ran(
            backups.restore(scene.admin, record.id, { keepStopped: false }),
          );
          assert.strictEqual(halfway.state, "needs_attention");
          yield* operationRunner.recover(scene.admin, halfway.id, "abandon");
          const stopped = yield* statesOf([writer, reader, idle]);
          assert.deepStrictEqual(stopped, ["exited", "exited", "exited"]);
        }),
      ),
  );

  it.effect(
    "hands the restore the volume's room and the recorded digest, and says what it kept",
    () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const backups = yield* Backups;
          const made = yield* ran(backups.backup(scene.admin, scene.volume.id));
          assert.strictEqual(made.state, "done");
          const record = yield* firstRecord(scene.admin, scene.project.id);
          const restored = yield* ran(
            backups.restore(scene.admin, record.id, { keepStopped: true }),
          );
          assert.strictEqual(restored.state, "done");
          const digests =
            yield* TestAccess.select`SELECT sha256 FROM backup WHERE id = ${record.id}`;
          const jobs = yield* Ref.get(scene.script.restoreJobs);
          assert.deepStrictEqual(jobs, [
            {
              archive: "/in/restore.archive",
              source: "backup",
              exclude: [],
              room: {
                blockBytes: 4096,
                bytes: 64 * MiB - 4096,
                inodes: ProjectQuota.inodeCapOf(64 * MiB) - 1,
              },
              sha256: digests[0]?.[0],
              shared: null,
              volume: "/v",
            },
          ]);
          yield* Ref.set(scene.script.restoreExit, AllocoWorker.EXIT_DISK_FULL);
          yield* Ref.set(scene.script.restoreResult, {
            status: "disk_full",
            detail:
              "the entries take at least 2867200 bytes in 4096-byte blocks, more than the 2093056 bytes there is room for",
            mutated: false,
          });
          const over = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
          assert.strictEqual(over.state, "failed");
          assert.include(
            over.error ?? "",
            "does not fit the volume: the entries take at least 2867200 bytes in 4096-byte blocks, more than the 2093056 bytes there is room for; nothing was changed",
          );

          yield* Ref.set(scene.script.restoreExit, AllocoWorker.EXIT_DISK_FULL);
          yield* Ref.set(scene.script.restoreResult, {
            status: "disk_full",
            detail: "large: write /v/large: no space left on device",
            mutated: true,
          });
          const partial = yield* ran(
            backups.restore(scene.admin, record.id, { keepStopped: true }),
          );
          assert.strictEqual(partial.state, "needs_attention");
          assert.include(
            partial.error ?? "",
            "does not fit the volume: large: write /v/large: no space left on device. The volume was partially overwritten. Restore the retained safety backup.",
          );
        }),
      ),
  );

  it.effect("runs a token's backup or restore within its grants, and refuses one beyond them", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const backups = yield* Backups;
        yield* ran(backups.backup(scene.admin, scene.volume.id));
        const record = yield* firstRecord(scene.admin, scene.project.id);
        const scope = Access.orgScope(scene.org);

        const viewer = yield* TestAccess.agent(scene.admin, [
          { scope, roleId: Access.VIEWER_ROLE_ID },
        ]);
        const refused = [
          yield* TestAccess.refusal(backups.backup(viewer, scene.volume.id)),
          yield* TestAccess.refusal(backups.restore(viewer, record.id, { keepStopped: true })),
        ];
        assert.deepStrictEqual(refused, ["Forbidden", "Forbidden"]);

        const owner = yield* TestAccess.agent(scene.admin, [
          { scope, roleId: Access.OWNER_ROLE_ID },
        ]);
        const backedUp = yield* ran(backups.backup(owner, scene.volume.id));
        assert.strictEqual(backedUp.state, "done");
        const restored = yield* ran(backups.restore(owner, record.id, { keepStopped: true }));
        assert.strictEqual(restored.state, "done");
      }),
    ),
  );

  it.effect("deletes only a settled backup, retrying a failed removal", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const backups = yield* Backups;
        yield* ran(backups.backup(scene.admin, scene.volume.id));
        const record = yield* firstRecord(scene.admin, scene.project.id);
        yield* write(
          SqlClient.SqlClient.use(
            (sql) => sql`UPDATE backup SET state = 'running' WHERE id = ${record.id}`,
          ),
        );
        const running = yield* TestAccess.refusal(backups.delete(scene.admin, record.id));
        assert.strictEqual(running, "Conflict");
        yield* write(
          SqlClient.SqlClient.use(
            (sql) => sql`UPDATE backup SET state = 'done' WHERE id = ${record.id}`,
          ),
        );

        const archived = `${scene.backupsDir}/${scene.volume.id}/${record.id}.tar.zst`;
        yield* Effect.promise(() => NodeFSP.rm(archived));
        yield* Effect.promise(() => NodeFSP.mkdir(`${archived}/stuck`, { recursive: true }));
        const failed = yield* TestAccess.refusal(backups.delete(scene.admin, record.id));
        assert.strictEqual(failed, "BackupStoreError");
        const kept = yield* recordsOf(scene.admin, scene.project.id);
        assert.strictEqual(kept.length, 1);

        yield* Effect.promise(() => NodeFSP.rm(archived, { recursive: true }));
        const bus = yield* EventBus;
        const live = yield* bus.subscribe({});
        yield* backups.delete(scene.admin, record.id);
        const signals = yield* Queue.clear(live);
        assert.isTrue(
          Arr.some(
            signals,
            (signal) =>
              signal._tag === "event" &&
              signal.event.type === "resource.deleted" &&
              signal.event.resourceId === record.id,
          ),
        );
        const gone = yield* recordsOf(scene.admin, scene.project.id);
        assert.strictEqual(gone.length, 0);
        const again = yield* TestAccess.refusal(backups.delete(scene.admin, record.id));
        assert.strictEqual(again, "NotFound");
      }),
    ).pipe(Effect.scoped),
  );

  it.effect("announces every backup a policy prunes", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const policies = yield* BackupPolicies;
        const policy = yield* policies.create(scene.admin, scene.org, {
          name: "latest",
          tiers: { last: 1 },
          destination: { kind: "local" },
        });
        yield* write(
          SqlClient.SqlClient.use(
            (sql) =>
              sql`UPDATE volume SET backup_policy_id = ${policy.id} WHERE id = ${scene.volume.id}`,
          ),
        );
        const backups = yield* Backups;
        yield* ran(backups.scheduled(scene.volume.id));
        const doomed = yield* firstRecord(scene.admin, scene.project.id);
        yield* TestClock.adjust("1 hour");
        const bus = yield* EventBus;
        const live = yield* bus.subscribe({});
        yield* ran(backups.scheduled(scene.volume.id));
        const signals = yield* Queue.clear(live);
        const deleted = Arr.flatMap(signals, (signal) =>
          signal._tag === "event" && signal.event.type === "resource.deleted"
            ? [[signal.event.scope, signal.event.resourceId]]
            : [],
        );
        assert.deepStrictEqual(deleted, [[Access.projectScope(scene.project.id), doomed.id]]);
      }),
    ).pipe(Effect.scoped),
  );

  it.effect("brings back a mounter paused outside alloco around a restore", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const writer = yield* server(scene, "paper", "game");
        const reader = yield* server(scene, "viewer", "app", { readOnly: true });
        const backups = yield* Backups;
        yield* ran(backups.backup(scene.admin, scene.volume.id));
        const record = yield* firstRecord(scene.admin, scene.project.id);
        yield* pause(reader);
        const restored = yield* ran(
          backups.restore(scene.admin, record.id, { keepStopped: false }),
        );
        assert.strictEqual(restored.state, "done");
        // Frozen by no operation: a server wanted running answers again.
        yield* TestLifecycle.recorded;
        const states = yield* statesOf([writer, reader]);
        assert.deepStrictEqual(states, ["running", "running"]);
      }),
    ),
  );

  it.effect("never tells a duplicate delete it succeeded while the archive stays", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const backups = yield* Backups;
        yield* ran(backups.backup(scene.admin, scene.volume.id));
        const record = yield* firstRecord(scene.admin, scene.project.id);
        const archived = `${scene.backupsDir}/${scene.volume.id}/${record.id}.tar.zst`;
        yield* Effect.promise(() => NodeFSP.rm(archived));
        yield* Effect.promise(() => NodeFSP.mkdir(`${archived}/stuck`, { recursive: true }));
        const attempt = TestAccess.refusal(backups.delete(scene.admin, record.id));
        const both = yield* Effect.all([attempt, attempt], { concurrency: "unbounded" });
        assert.deepStrictEqual(both, ["BackupStoreError", "BackupStoreError"]);
        const kept = yield* recordsOf(scene.admin, scene.project.id);
        assert.strictEqual(kept.length, 1);
        yield* Effect.promise(() => NodeFSP.rm(archived, { recursive: true }));
        yield* backups.delete(scene.admin, record.id);
        const gone = yield* recordsOf(scene.admin, scene.project.id);
        assert.strictEqual(gone.length, 0);
      }),
    ),
  );

  it.effect("restores a shared volume as root, with its owners and its share group", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const volumes = yield* Volumes.Volumes;
        const shared = yield* volumes.create(scene.admin, scene.project.id, {
          name: "shared-world",
          capBytes: 64 * MiB,
          ownerUid: 1000,
          ownerGid: 1000,
          shareGroupGid: 2000,
        });
        const operationRunner = yield* OperationRunner;
        const prepared = yield* VolumeProvisioner.prepare(scene.admin, shared, {
          workerImage: WORKER,
        });
        yield* operationRunner.awaitOperation(prepared);
        const backups = yield* Backups;
        yield* ran(backups.backup(scene.admin, shared.id));
        const record = yield* firstRecord(scene.admin, scene.project.id);
        const restored = yield* ran(
          backups.restore(scene.admin, record.id, { keepStopped: false }),
        );
        assert.strictEqual(restored.state, "done");
        const control = yield* FakeEngineControl;
        const created = yield* control.created;
        const restoreWorkers = Arr.filter(created, (item) => item.body.Cmd?.[0] === "restore");
        assert.isAbove(restoreWorkers.length, 0);
        const worker = restoreWorkers.at(-1);
        assert.strictEqual(worker?.body.User, "0:0");
        assert.deepStrictEqual(worker?.body.HostConfig.CapAdd, ["CHOWN", "DAC_OVERRIDE"]);
        assert.notInclude(worker?.body.HostConfig.CapAdd ?? [], "FOWNER");
        const jobs = yield* Ref.get(scene.script.restoreJobs);
        assert.deepInclude(jobs.at(-1), { shared: { ownerUid: 1000, shareGid: 2000 } });
        // Every copy, the safety backup's included, reads as root with only DAC_READ_SEARCH.
        const copies = Arr.filter(created, (item) => item.body.Cmd?.[0] === "backup");
        assert.isAbove(copies.length, 1);
        for (const copy of copies) {
          assert.strictEqual(copy.body.User, "0:0");
          assert.deepStrictEqual(copy.body.HostConfig.CapAdd, ["DAC_READ_SEARCH"]);
          assert.isTrue(copy.body.HostConfig.ReadonlyRootfs);
          const volume = Arr.findFirst(copy.body.HostConfig.Mounts, (m) => m.Target === "/v");
          assert.isTrue(Option.isSome(volume) && volume.value.ReadOnly === true);
        }
      }),
    ),
  );
  it.effect(
    "pins the copy from before a later failed restore once its server ran since an earlier one",
    () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const backups = yield* Backups;
          const operationRunner = yield* OperationRunner;
          const supervisor = yield* UnitReconciler;
          const game = yield* server(scene, "paper", "game");
          yield* ran(backups.backup(scene.admin, scene.volume.id));
          const record = yield* firstRecord(scene.admin, scene.project.id);
          const safeties = Effect.map(recordsOf(scene.admin, scene.project.id), (found) =>
            found.filter((backup) => backup.kind === "safety").map((backup) => backup.id),
          );
          const failing = Effect.andThen(
            Ref.set(scene.script.restoreExit, AllocoWorker.EXIT_DISK_FULL),
            Ref.set(scene.script.restoreResult, {
              status: "disk_full",
              detail: "large: write /v/large: no space left on device",
              mutated: true,
            }),
          );
          // Episode one: a restore overwrites part of the volume and fails. A person gives up on
          // it, repairs the world by hand and starts the server again; nothing is ever restored.
          yield* failing;
          const first = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
          assert.strictEqual(first.state, "needs_attention");
          yield* operationRunner.recover(scene.admin, first.id, "abandon");
          const old = yield* safeties;
          assert.lengthOf(old, 1);
          yield* TestClock.adjust("1 hour");
          yield* supervisor.start(scene.admin, game);
          yield* TestLifecycle.started(game);
          const started = yield* statesOf([game]);
          assert.deepStrictEqual(started, ["running"]);

          // Episode two, any time later: another restore overwrites part of the volume and fails.
          // Its safety backup is the only copy of what the server wrote since.
          const second = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
          assert.include(second.error ?? "", "Restore the retained safety backup");
          const current = (yield* safeties).filter((id) => !old.includes(id));
          assert.lengthOf(current, 1);
          yield* operationRunner.recover(scene.admin, second.id, "abandon");
          for (let round = 0; round < Retention.SAFETY_BACKUPS_KEPT; round++) {
            const again = yield* ran(
              backups.restore(scene.admin, record.id, { keepStopped: true }),
            );
            assert.strictEqual(again.state, "needs_attention");
            yield* operationRunner.recover(scene.admin, again.id, "abandon");
            yield* backups.settle;
          }
          const kept = yield* safeties;
          assert.include(
            kept,
            current[0],
            "the copy from before the second failed restore was pruned; the one still pinned predates everything the server wrote since",
          );
        }),
      ),
  );

  it.effect.each([
    { exit: "refused room to stage its archive" },
    { exit: "finds its archive gone" },
    { exit: "fetches an archive that is not what was recorded" },
    { exit: "has its check refuse the archive" },
    { exit: "has its worker refuse the archive" },
  ] as const)("puts a restore's servers back when it $exit, having changed nothing", ({ exit }) =>
    onNode((scene) =>
      Effect.gen(function* () {
        const host = yield* FakeHostControl;
        const backups = yield* Backups;
        const game = yield* server(scene, "paper", "game");
        yield* ran(backups.backup(scene.admin, scene.volume.id));
        const record = yield* firstRecord(scene.admin, scene.project.id);
        const archive = `${scene.backupsDir}/${scene.volume.id}/${record.id}.tar.zst`;
        const total = 200 * 1024 * MiB;
        const free = (bytes: number) =>
          Option.some({
            availableBytes: bytes + reserveOf(total),
            totalBytes: total,
            blockBytes: 4096,
            availableFiles: 10_000,
            totalFiles: 13_000_000,
          });
        // The check fetches and reads the archive before anything stops; the restore worker runs
        // once the safety backup is taken, as `replace` begins.
        const arrange = {
          "refused room to stage its archive": host.setStorage(scene.volumesDir, free(0)),
          "finds its archive gone": Effect.promise(() => NodeFSP.unlink(archive)),
          "fetches an archive that is not what was recorded": Effect.promise(() =>
            NodeFSP.readFile(archive).then((stored) =>
              NodeFSP.writeFile(
                archive,
                Buffer.from([(stored[0] ?? 0) ^ 0xff, ...stored.subarray(1)]),
              ),
            ),
          ),
          "has its check refuse the archive": Effect.andThen(
            Ref.set(scene.script.checkExit, AllocoWorker.EXIT_REFUSED),
            Ref.set(scene.script.checkResult, {
              status: "refused",
              detail: "config/motd.txt/sub: it lies below config/motd.txt, a file alloco manages",
              mutated: false,
            }),
          ),
          "has its worker refuse the archive": Effect.andThen(
            Ref.set(scene.script.restoreExit, AllocoWorker.EXIT_REFUSED),
            Ref.set(scene.script.restoreResult, {
              status: "refused",
              detail: "dev: character devices are refused",
              mutated: false,
            }),
          ),
        }[exit];
        const at =
          exit === "has its worker refuse the archive"
            ? BackupSteps.STEPS.replace
            : BackupSteps.STEPS.check;
        yield* host.setStorage(scene.volumesDir, free(100 * MiB));
        yield* Ref.set(scene.script.aroundRun, (tag, run) =>
          tag === at ? Effect.andThen(arrange, run) : run,
        );
        const before = yield* backupRows;
        const restore = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: false }));
        assert.strictEqual(restore.state, "failed", restore.error ?? "");
        assert.match(restore.error ?? "", /(; nothing was changed| Nothing was changed\.)$/u);
        const restores = yield* Ref.get(scene.script.restores);
        assert.strictEqual(restores, exit === "has its worker refuse the archive" ? 1 : 0);
        const states = yield* statesOf([game]);
        assert.deepStrictEqual(
          states,
          ["running"],
          "the restore changed nothing and ended, yet its server stays stopped",
        );
        const pinned = yield* TestAccess.select`SELECT restore_safety_id FROM volume`;
        assert.deepStrictEqual(pinned, [[null]], "nothing changed, so nothing is pinned");
        const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
        assert.deepStrictEqual(locks, []);
        if (at === BackupSteps.STEPS.check) {
          const after = yield* backupRows;
          assert.deepStrictEqual(after, before, "a refused archive takes no safety backup");
          const stops = Arr.map(restore.steps, (step) => step.state);
          assert.deepStrictEqual(stops.slice(0, 2), ["failed", "cancelled"]);
        }
      }),
    ),
  );

  it.effect(
    "refuses a node-local archive the disk has no room for once it is stored, leaving nothing",
    () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const host = yield* FakeHostControl;
          const backups = yield* Backups;
          const total = 200 * 1024 * MiB;
          const free = (bytes: number) =>
            Option.some({
              availableBytes: bytes + reserveOf(total),
              totalBytes: total,
              blockBytes: 4096,
              availableFiles: 10_000,
              totalFiles: 13_000_000,
            });
          // The node's backups on a disk of their own, which fills while the copy runs.
          yield* host.setStorage(scene.backupsDir, free(100 * MiB));
          yield* Ref.set(scene.script.aroundRun, (tag, run) =>
            tag === BackupSteps.STEPS.store
              ? Effect.andThen(host.setStorage(scene.backupsDir, free(0)), run)
              : run,
          );
          const made = yield* ran(backups.backup(scene.admin, scene.volume.id));
          assert.strictEqual(made.state, "failed");
          assert.include(made.error ?? "", "Not enough disk space for this backup");
          const records = yield* recordsOf(scene.admin, scene.project.id);
          assert.deepStrictEqual(
            records.map((record) => record.state),
            ["failed"],
          );
          const stored = yield* Effect.promise(() =>
            NodeFSP.readdir(scene.backupsDir, { recursive: true }),
          );
          assert.deepStrictEqual(stored, [], "the refused archive left something behind");
          const scratch = yield* Effect.flatMap(Host, (live) =>
            live.listDir(BackupSteps.scratchRootOf(scene.volumesDir), "", { limit: 100 }),
          );
          assert.deepStrictEqual(
            scratch._tag === "listed" ? scratch.entries : undefined,
            [],
            "the refused backup left its scratch copy",
          );
          const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
          assert.deepStrictEqual(locks, []);
        }),
      ),
  );

  it.effect(
    "refuses a restore whose archive the disk has no room to stage by the time it is fetched",
    () =>
      onNode((scene) =>
        Effect.gen(function* () {
          const host = yield* FakeHostControl;
          const backups = yield* Backups;
          yield* ran(backups.backup(scene.admin, scene.volume.id));
          const record = yield* firstRecord(scene.admin, scene.project.id);
          const total = 200 * 1024 * MiB;
          const free = (bytes: number) =>
            Option.some({
              availableBytes: bytes + reserveOf(total),
              totalBytes: total,
              blockBytes: 4096,
              availableFiles: 10_000,
              totalFiles: 13_000_000,
            });
          yield* host.setStorage(scene.volumesDir, free(100 * MiB));
          yield* Ref.set(scene.script.aroundRun, (tag, run) =>
            tag === BackupSteps.STEPS.check
              ? Effect.andThen(host.setStorage(scene.volumesDir, free(0)), run)
              : run,
          );
          const restore = yield* ran(
            backups.restore(scene.admin, record.id, { keepStopped: true }),
          );
          assert.include(restore.error ?? "", "Not enough disk space for this restore");
          const restores = yield* Ref.get(scene.script.restores);
          assert.strictEqual(restores, 0, "nothing was restored");
          const pinned = yield* TestAccess.select`SELECT restore_safety_id FROM volume`;
          assert.deepStrictEqual(pinned, [[null]], "nothing changed, so nothing is pinned");
        }),
      ),
  );
});
