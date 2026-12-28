import * as NodeFSP from "node:fs/promises";

import { Access, Ids, Ownership, Retention } from "@alloco/contract";
import { sha256Hex } from "@alloco/core/crypto/Crypto.ts";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import { installationTag } from "@alloco/runtime/engine/UnitContainer.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { HOST_ROOT_GID, HOST_ROOT_UID, hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import * as ProjectQuota from "@alloco/runtime/host/ProjectQuota.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { Memberships } from "#access/MembershipService.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { Roles } from "#access/RoleService.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Units } from "#catalog/UnitService.ts";
import { unitLock, volumeLock } from "#ops/Locks.ts";
import { StepFailed } from "#ops/OperationErrors.ts";
import * as OperationQueries from "#ops/OperationQueries.ts";
import { reserveOf } from "#storage/DiskRoom.ts";
import * as VolumeMounts from "#storage/VolumeMounts.ts";
import * as VolumeProvisioner from "#storage/VolumeProvisioner.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import * as Volumes from "#storage/VolumeService.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { EngineWatcher } from "#units/EngineWatcher.ts";
import { NOT_ENOUGH_BUDGET } from "#units/reconciler/Causes.ts";
import { expectValue } from "#units/TestLifecycle.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";
import { awaitActivity } from "#units/TestLifecycleHarness.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";

import * as BackupScratch from "./BackupScratch.ts";
import * as BackupStepStates from "./BackupStepStates.ts";
import {
  backupRows,
  dyingAt,
  excludedBy,
  firstRecord,
  takeBackup,
  heldUpload,
  IMAGE,
  includeManagedFiles,
  keyOf,
  leftOutByBackups,
  managedEula,
  MiB,
  onNode,
  pause,
  present,
  ran,
  recordsOf,
  retainOne,
  type Scene,
  server,
  statesOf,
  VOLUME_ARCHIVE,
  WORKER,
  workerJobs,
  write,
} from "./TestBackups.ts";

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
    onNode(function* (scene, backups) {
      const game = yield* server(scene, "paper", "game");
      const app = yield* server(scene, "web", "app");
      yield* Ref.set(scene.script.watched, [game, app]);
      yield* expectValue(statesOf([game, app]), ["running", "running"]);
      const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(operation.state, "done");
      yield* expectValue(Ref.get(scene.script.seen), ["paused", "paused"]);
      yield* expectValue(statesOf([game, app]), ["running", "running"]);
      const record = yield* firstRecord(scene);
      assert.deepInclude(record, {
        kind: "manual",
        state: "done",
        sizeBytes: VOLUME_ARCHIVE.length,
      });
      assert.strictEqual(record.sha256, sha256Hex(VOLUME_ARCHIVE));
      const key = yield* keyOf(record.id);
      // A random part: a rolled-back node, or another sharing the bucket, never reuses the key.
      assert.match(
        key,
        new RegExp(`^${scene.volume.id}/${record.id}\\.[0-9a-z]{8}\\.tar\\.zst$`, "u"),
      );
      const stored = yield* Effect.promise(() => NodeFSP.readFile(`${scene.backupsDir}/${key}`));
      assert.strictEqual(sha256Hex(stored), sha256Hex(VOLUME_ARCHIVE));
    }),
  );

  it.effect("freezes writers only for a snapshot, and archives it while they run", () =>
    onNode(function* (scene, backups) {
      const game = yield* server(scene, "paper", "game");
      const app = yield* server(scene, "web", "app");
      yield* Ref.set(scene.script.watched, [game, app]);
      const copies = yield* Ref.make<ReadonlyArray<unknown>>([]);
      yield* Ref.set(scene.script.duringCopy, (job) =>
        Ref.update(copies, (jobs) => [...jobs, job]),
      );
      yield* Ref.set(scene.script.copyResult, { status: "ok", snapshotted: true });
      const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(operation.state, "done", operation.error ?? "");
      const [copy] = yield* Ref.get(copies);
      assert.include(copy, { snapshot: "/out/snapshot", archive: "/out/archive.tar.zst" });
      yield* expectValue(Ref.get(scene.script.seen), ["paused", "paused"]);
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
      const record = yield* firstRecord(scene);
      assert.deepInclude(record, { state: "done", sizeBytes: VOLUME_ARCHIVE.length });
      assert.strictEqual(record.sha256, sha256Hex(VOLUME_ARCHIVE));
      const host = yield* FakeHostControl;
      const scratch = BackupScratch.scratchRootOf(scene.volumesDir);
      const snapshot = yield* host.entry(`${scratch}/${record.id}/snapshot/entries.jsonl`);
      const left = yield* host.entry(`${scratch}/${record.id}`);
      assert.isUndefined(snapshot);
      assert.isUndefined(left);
    }),
  );

  it.effect("fails a backup whose snapshot cannot be archived, its writers left running", () =>
    onNode(function* (scene, backups) {
      const app = yield* server(scene, "web", "app");
      yield* Ref.set(scene.script.watched, [app]);
      yield* Ref.set(scene.script.copyResult, { status: "ok", snapshotted: true });
      yield* Ref.set(scene.script.packExit, AllocoWorker.EXIT_DISK_FULL);
      yield* Ref.set(scene.script.packResult, {
        status: "disk_full",
        detail: "/out/archive.tar.zst: write /out/archive.tar.zst: no space left on device",
      });
      const failed = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(failed.state, "failed");
      assert.deepStrictEqual(
        Arr.map(failed.steps, (step) => step.state),
        ["done", "failed"],
      );
      assert.include(failed.error ?? "", "the volume's backup ran out of scratch space");
      yield* expectValue(statesOf([app]), ["running"]);
      yield* expectValue(backupRows, [["manual", "failed", 0]]);
      const host = yield* Host;
      const left = yield* host.listDir(BackupScratch.scratchRootOf(scene.volumesDir), "", {
        limit: 100,
      });
      assert.deepStrictEqual(left._tag === "listed" ? left.entries : undefined, []);
      const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
      assert.deepStrictEqual(locks, []);
    }),
  );

  it.effect("never restarts a crashed server's own container onto a volume lost under it", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const activity = yield* supervisor.activity;
      const engine = yield* Engine;
      const control = yield* FakeEngineControl;
      const paper = yield* server(scene, "paper", "game");
      const container = yield* TestLifecycle.containerOf(paper);
      const [found] = yield* engine.listVolumes({ [Label.volume]: scene.volume.id });
      if (found === undefined) return assert.fail("the volume has no engine volume");
      // Its name now holds a volume that is not this one; the crash restart reuses the container.
      yield* control.plantForeignVolume(found.name, {});
      yield* control.exit(container, { exitCode: 1 });
      yield* TestClock.adjust("1 minute");
      const ended = yield* awaitActivity(
        activity,
        (entry) => entry._tag === "restartFailed" || entry._tag === "restarted",
      );
      assert.include(ended._tag === "restartFailed" ? ended.reason : ended._tag, "is lost");
      const after = yield* engine.inspectContainer(container);
      assert.isFalse(after.state.running);
    }),
  );

  it.effect("never backs up, restores or starts on a lost engine volume, nor makes it again", () =>
    onNode(function* (scene, backups) {
      const done = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(done.state, "done");
      const good = yield* firstRecord(scene);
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
      yield* expectValue(backupRows, [["manual", "done", 1]]);

      const started = yield* Effect.flip(server(scene, "paper", "game"));
      assert.include(started.message, "is lost; it is never recreated empty");
      assert.strictEqual((yield* workerJobs).length, before, "no worker ran");
      yield* expectValue(engine.listContainers({ [Label.kind]: "server" }), []);
      const made = yield* Effect.flip(engine.inspectVolume(found.name));
      assert.strictEqual(made._tag, "EngineNotFound");
    }),
  );

  it.effect("runs no backup, safety backup or restore beside a duplicate writing the volume", () =>
    onNode(function* (scene, backups) {
      const unit = yield* server(scene, "paper", "game");
      const record = yield* takeBackup(scene);
      yield* TestLifecycle.stopNow(scene.admin, unit);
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
      const restored = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: false }));
      assert.strictEqual(restored.state, "failed");
      assert.include(restored.error, "paper-duplicate");
      assert.strictEqual((yield* workerJobs).length, before, "no worker ran beside it");
      const still = yield* engine.inspectContainer(duplicate);
      assert.isTrue(still.state.running, "alloco never stops what it does not own");
    }),
  );

  it.effect.each(["legacy", "readable"] as const)(
    "never backs up beside a running copy under the server's labels and a %s name",
    (scheme) =>
      onNode(function* (scene, backups) {
        const unit = yield* server(scene, "paper", "game");
        const engine = yield* Engine;
        const data = yield* present(scene.volume.allocation ?? undefined);
        const own = yield* TestLifecycle.containerOf(unit);
        // Named as alloco names this server, which the engine no longer refuses beside its own.
        const name =
          scheme === "legacy"
            ? objectName(engine.installation, unit)
            : `paper-copy.${unit}.${installationTag(engine.installation)}`;
        const duplicate = yield* engine.createContainer({
          name,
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
        assert.include(backedUp.error, name);
        assert.strictEqual((yield* workerJobs).length, before, "no worker ran beside it");
        assert.isTrue((yield* engine.inspectContainer(duplicate)).state.running);
        assert.strictEqual(yield* TestLifecycle.containerOf(unit), own, "the server stays its own");
        assert.isTrue((yield* engine.inspectContainer(own)).state.running);
      }),
  );

  it.effect("keeps a paused writer paused through every pass during the copy (B17)", () =>
    onNode(function* (scene, backups) {
      const supervisor = yield* UnitReconciler;
      const watcher = yield* EngineWatcher;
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
            // The node's own passes while the longest copy lasts.
            TestClock.adjust("15 seconds"),
            watcher.reconcile,
            supervisor.reconcile(app),
            look,
          ],
          { concurrency: 1, discard: true },
        ),
      );
      const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(operation.state, "done", operation.error ?? "");
      yield* expectValue(Ref.get(during), [
        ["paused"],
        ["paused"],
        ["paused"],
        ["paused"],
        ["paused"],
      ]);
      yield* expectValue(statesOf([app]), ["running"]);
    }),
  );

  it.effect("never ends a backup done while a writer it paused stays paused", () =>
    onNode(function* (scene, backups) {
      const app = yield* server(scene, "web", "app");
      yield* Ref.set(scene.script.watched, [app]);
      const control = yield* FakeEngineControl;
      yield* control.failNext("unpause container", 2);
      const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(operation.state, "failed");
      yield* expectValue(Ref.get(scene.script.seen), ["paused"]);
      // The step's cleanup put it back; nothing it recorded is left to put back.
      yield* expectValue(statesOf([app]), ["running"]);
      const writers =
        yield* TestAccess.select`SELECT writer_states_json FROM operation_step WHERE operation_id = ${operation.id}`;
      assert.deepStrictEqual(writers, [["[]"], ["[]"]]);
    }),
  );

  it.effect.each(["manual", "scheduled"] as const)(
    "fails a %s backup whose copy fails: its writers run again, nothing held or kept",
    (kind) =>
      onNode(function* (scene, backups) {
        const game = yield* server(scene, "paper", "game");
        const app = yield* server(scene, "web", "app");
        yield* Ref.set(scene.script.watched, [game, app]);
        yield* Ref.set(scene.script.copyExit, 2);
        const operation = yield* kind === "scheduled"
          ? ran(backups.scheduled(scene.volume.id))
          : ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(operation.state, "failed");
        assert.match(operation.error ?? "", /the volume's backup failed/u);
        yield* expectValue(workerJobs, ["backup"]);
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
        yield* expectValue(Ref.get(scene.script.seen), ["paused", "paused"]);
        yield* expectValue(statesOf([game, app]), ["running", "running"]);
        assert.deepStrictEqual(
          Arr.flatMap(operation.steps, (step) => step.writers),
          [],
        );
        yield* expectValue(backupRows, []);
      }),
  );

  it.effect("lets go of the volume and its writers once copied, before the upload", () =>
    onNode(function* (scene, backups, operationRunner) {
      const game = yield* server(scene, "paper", "game");
      const { uploading, upload } = yield* heldUpload(scene);

      const { operationId: id } = yield* backups.backup(scene.admin, scene.volume.id);
      yield* Deferred.await(uploading);
      const held = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
      assert.deepStrictEqual(held, [], "the upload does not hold a lock");
      yield* TestLifecycle.stopNow(scene.admin, game);
      yield* expectValue(statesOf([game]), ["exited"]);
      const started = yield* TestLifecycle.startNow(game);
      assert.strictEqual(started._tag, "started");
      yield* Deferred.succeed(upload, undefined);
      const operation = yield* operationRunner.awaitOperation(id);
      assert.strictEqual(operation.state, "done");
      yield* expectValue(backupRows, [["manual", "done", 1]]);
    }),
  );

  it.effect("uploads a copied backup of a volume deleted before its upload", () =>
    onNode(function* (scene, backups, operationRunner) {
      const { uploading, upload } = yield* heldUpload(scene);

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
  );

  it.effect("fails a scheduled backup whose upload fails, holding nothing for the next one", () =>
    onNode(function* (scene, backups) {
      const game = yield* server(scene, "paper", "game");
      yield* Ref.set(scene.script.archive, undefined);
      const failed = yield* ran(backups.scheduled(scene.volume.id));
      assert.strictEqual(failed.state, "failed");
      assert.include(failed.error, " is missing from storage.");
      assert.deepStrictEqual(
        Arr.map(failed.steps, (step) => step.state),
        ["done", "failed"],
      );
      const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
      assert.deepStrictEqual(locks, []);
      yield* expectValue(backupRows, [["scheduled", "failed", 0]]);
      const scratch = yield* Effect.flatMap(Host, (host) =>
        host.listDir(`${scene.volumesDir}/.scratch`, "", { limit: 100 }),
      );
      assert.deepStrictEqual(scratch._tag === "listed" ? scratch.entries : undefined, []);
      // Power stays with people: no operation answers for the server.
      yield* expectValue(statesOf([game]), ["running"]);
      const supervisor = yield* UnitReconciler;
      yield* supervisor.stop(scene.admin, game);
      yield* expectValue(statesOf([game]), ["exited"]);
      yield* supervisor.start(scene.admin, game);
      yield* TestLifecycle.started(game);
      yield* expectValue(statesOf([game]), ["running"]);

      yield* Ref.set(scene.script.archive, VOLUME_ARCHIVE);
      const next = yield* ran(backups.scheduled(scene.volume.id));
      assert.strictEqual(next.state, "done");
      yield* expectValue(backupRows, [
        ["scheduled", "failed", 0],
        ["scheduled", "done", 1],
      ]);
    }),
  );

  it.effect("has a game save before a backup pauses it, and saves and stops it for a restore", () =>
    onNode(function* (scene, backups) {
      const recipeRevision = yield* TestLifecycle.recipeRevision();
      const game = yield* server(scene, "paper", "game", { recipeRevision });
      const control = yield* FakeEngineControl;
      const container = yield* TestLifecycle.started(game);
      yield* Ref.set(scene.script.watched, [game]);
      /** The game's run answering its console, as each save finds it. */
      const obeying = Effect.andThen(
        TestLifecycle.consoleAttached(game),
        TestLifecycle.obeys(container, { saves: true, exits: true }),
      );
      const runs = TestAccess.select`SELECT id FROM run WHERE unit_id = ${game}`;
      const before = yield* runs;
      const answering = yield* obeying;
      const backedUp = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(backedUp.state, "done");
      yield* expectValue(TestLifecycle.stdinOf(container), "save alloco\n");
      yield* expectValue(Ref.get(scene.script.seen), ["paused"]);
      yield* expectValue(statesOf([game]), ["running"]);
      yield* expectValue(runs, before, "the backup kept the game's run");
      assert.isUndefined(backedUp.steps[0]?.checkpoint.note);
      yield* Fiber.interrupt(answering);

      yield* obeying;
      const record = yield* firstRecord(scene);
      const restored = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: false }));
      assert.strictEqual(restored.state, "done");
      yield* expectValue(TestLifecycle.stdinOf(container), "save alloco\nsave alloco\nexit\n");
      const calls = yield* control.calls;
      assert.notInclude(calls, "stop container", "each stop exited by itself, unsignalled");
      yield* expectValue(statesOf([game]), ["running"]);
    }),
  );

  it.effect.each([
    { recipe: "waits 5 seconds", timeoutMs: 5000, waited: "5 seconds" },
    { recipe: "waits an hour", timeoutMs: 3_600_000, waited: "1 minute" },
  ] as const)(
    "backs up what is on disk when a game whose recipe $recipe never confirms its save, and says so",
    ({ timeoutMs, waited }) =>
      onNode(function* (scene, backups) {
        const recipeRevision = yield* TestLifecycle.recipeRevision(
          TestLifecycle.GRACEFUL_RECIPE.replace("timeoutMs: 5000", `timeoutMs: ${timeoutMs}`),
        );
        const game = yield* server(scene, "paper", "game", { recipeRevision });
        const container = yield* TestLifecycle.started(game);
        yield* TestLifecycle.consoleAttached(game);
        yield* Ref.set(scene.script.watched, [game]);
        const backing = yield* Effect.forkChild(ran(backups.backup(scene.admin, scene.volume.id)));
        yield* TestLifecycle.toldOnStdin(container, "save alloco\n");
        yield* Effect.replicateEffect(Effect.yieldNow, 100);
        yield* TestClock.adjust(waited);
        const operation = yield* Fiber.join(backing);
        assert.strictEqual(operation.state, "done", operation.error ?? "");
        yield* expectValue(Ref.get(scene.script.seen), ["paused"]);
        yield* expectValue(statesOf([game]), ["running"]);
        const { value } = yield* Effect.flatMap(OperationQueries.OperationQueries, (queries) =>
          queries.log(scene.admin, operation.id, undefined),
        ).pipe(Effect.provide(OperationQueries.layer));
        assert.include(value.entries[0]?.output, "paper did not confirm that it saved");
      }),
  );

  it.effect.each([
    { disk: "cannot clone files", clones: false, freeMiB: 1024, says: "The server would freeze" },
    { disk: "has no room for a snapshot", clones: true, freeMiB: 400, says: "Free up space" },
  ] as const)(
    "refuses to freeze a server for a large copy where the disk $disk, and copies once it stops",
    ({ clones, freeMiB, says }) =>
      onNode(function* (scene, backups) {
        const host = yield* FakeHostControl;
        const control = yield* FakeEngineControl;
        const game = yield* server(scene, "paper", "game");
        const directory = scene.volume.allocation?.directory ?? "";
        const total = 200 * 1024 * MiB;
        yield* host.setClones(scene.volumesDir, clones);
        yield* host.setStorage(
          scene.volumesDir,
          Option.some({
            availableBytes: freeMiB * MiB + reserveOf(total),
            totalBytes: total,
            blockBytes: 4096,
            availableFiles: 10_000,
            totalFiles: 13_000_000,
          }),
        );
        yield* host.addFile(`${directory}/small.dat`, new Uint8Array(8 * MiB));
        const small = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(small.state, "done", small.error ?? "");

        yield* host.addFile(`${directory}/world.dat`, new Uint8Array(300 * MiB));
        const before = (yield* control.calls).length;
        const refused = yield* ran(backups.scheduled(scene.volume.id));
        assert.strictEqual(refused.state, "failed");
        assert.include(refused.error ?? "", says);
        assert.include(refused.error ?? "", "top the server");
        const calls = (yield* control.calls).slice(before);
        assert.notInclude(calls, "pause container");
        assert.notInclude(calls, "start container");
        yield* expectValue(
          TestAccess.select`SELECT kind FROM alert WHERE subject = ${`volume:${scene.volume.id}`}`,
          [["backup_failed"]],
        );

        yield* TestLifecycle.stopNow(scene.admin, game);
        // With no server paused for it, a copy may take as long as it needs.
        yield* Ref.set(scene.script.duringCopy, () => TestClock.adjust("10 minutes"));
        const stopped = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(stopped.state, "done", stopped.error ?? "");
      }),
  );

  it.effect("resumes a server whose copy takes too long, and fails the backup", () =>
    onNode(function* (scene, backups) {
      const game = yield* server(scene, "paper", "game");
      const copying = yield* Deferred.make<void>();
      yield* Ref.set(scene.script.duringCopy, () =>
        Effect.andThen(Deferred.succeed(copying, undefined), Effect.never),
      );
      const backing = yield* Effect.forkChild(ran(backups.backup(scene.admin, scene.volume.id)));
      yield* Deferred.await(copying);
      yield* expectValue(statesOf([game]), ["paused"]);
      yield* Effect.replicateEffect(Effect.yieldNow, 100);
      yield* TestClock.adjust("30 seconds");
      const operation = yield* Fiber.join(backing);
      assert.strictEqual(operation.state, "failed");
      assert.include(operation.error ?? "", "took too long");
      yield* expectValue(statesOf([game]), ["running"]);
    }),
  );

  it.effect("makes a copy again that was cut short, however its worker ended", () =>
    onNode(function* (scene, backups) {
      const game = yield* server(scene, "paper", "game");
      yield* Ref.set(scene.script.watched, [game]);
      const copying = yield* Deferred.make<void>();
      yield* Ref.set(scene.script.duringCopy, () =>
        Effect.asVoid(Deferred.succeed(copying, undefined)),
      );
      const includeManaged = write(
        WriteSql.use(
          (sql) => sql`UPDATE volume SET backup_managed_files = 1 WHERE id = ${scene.volume.id}`,
        ),
      );
      const commits = yield* CommitCoordinator;
      yield* dyingAt(
        scene,
        Deferred.await(copying),
        Effect.replicateEffect(Effect.yieldNow, 100).pipe(
          Effect.andThen(includeManaged.pipe(Effect.provideService(CommitCoordinator, commits))),
          Effect.orDie,
        ),
      );
      const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(operation.state, "done", operation.error ?? "");
      yield* expectValue(workerJobs, ["backup", "backup"]);
      yield* expectValue(Ref.get(scene.script.seen), ["paused"]);
      yield* expectValue(statesOf([game]), ["running"]);
      const record = yield* firstRecord(scene);
      assert.isTrue(record.includesManagedFiles, "as the volume is set when it is copied");
    }),
  );

  it.effect("resumes a server a killed node left paused, and copies its volume again", () =>
    onNode(function* (scene, backups) {
      const game = yield* server(scene, "paper", "game");
      yield* Ref.set(scene.script.watched, [game]);
      const control = yield* FakeEngineControl;
      const engine = yield* Engine;
      const container = yield* TestLifecycle.containerOf(game);
      const copying = yield* Deferred.make<void>();
      yield* Ref.set(scene.script.duringCopy, () =>
        Effect.asVoid(Deferred.succeed(copying, undefined)),
      );
      yield* dyingAt(
        scene,
        Deferred.await(copying),
        // Killed, it would not have resumed the server either.
        Effect.orDie(engine.pauseContainer(container)),
      );
      const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(operation.state, "done", operation.error ?? "");
      const calls = yield* control.calls;
      assert.lengthOf(
        Arr.filter(calls, (call) => call === "pause container"),
        3,
      );
      yield* expectValue(Ref.get(scene.script.seen), ["paused"]);
      yield* expectValue(statesOf([game]), ["running"]);
    }),
  );

  it.effect.each(["still copies", "has ended"] as const)(
    "goes on after a restart with a worker that %s, where no server was paused",
    (worker) =>
      onNode(function* (scene, backups) {
        const control = yield* FakeEngineControl;
        const reached = yield* Deferred.make<void>();
        const end = yield* Deferred.make<void>();
        const removing = yield* control.pauseNext("remove container");
        yield* Ref.set(scene.script.duringCopy, () =>
          worker === "has ended"
            ? Effect.void
            : Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(end)),
        );
        yield* dyingAt(
          scene,
          Deferred.await(worker === "has ended" ? removing.reached : reached),
          Effect.andThen(
            Deferred.succeed(end, undefined),
            Effect.asVoid(Deferred.succeed(removing.release, undefined)),
          ),
        );
        const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(operation.state, "done", operation.error ?? "");
        yield* expectValue(workerJobs, ["backup"]);
      }),
  );

  it.effect.each([true, false])(
    "fails a backup beside which something else began to write (servers paused: %s)",
    (paused) =>
      onNode(function* (scene, backups) {
        const games = paused ? [yield* server(scene, "paper", "game")] : [];
        const control = yield* FakeEngineControl;
        const directory = scene.volume.allocation?.directory ?? "";
        yield* Ref.set(scene.script.duringCopy, () =>
          control
            .plantForeignContainer(
              "intruder",
              {},
              { mounts: [{ type: "folder", source: directory, target: "/data" }] },
            )
            .pipe(Effect.asVoid),
        );
        const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(operation.state, "failed");
        assert.include(operation.error ?? "", "intruder");
        yield* expectValue(
          statesOf(games),
          Arr.map(games, () => "running"),
        );
      }),
  );

  it.effect("backs up a volume whose paused server is killed during the copy", () =>
    onNode(function* (scene, backups) {
      const game = yield* server(scene, "paper", "game");
      const engine = yield* Engine;
      const container = yield* TestLifecycle.containerOf(game);
      yield* Ref.set(scene.script.duringCopy, () => Effect.orDie(engine.killContainer(container)));
      const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(operation.state, "done", operation.error ?? "");
    }),
  );

  it.effect.each([true, false])(
    "bounds what a copy reads only while it keeps servers paused (%s)",
    (paused) =>
      onNode(function* (scene, backups) {
        if (paused) yield* server(scene, "paper", "game");
        const jobs = yield* Ref.make<ReadonlyArray<unknown>>([]);
        yield* Ref.set(scene.script.duringCopy, (job) =>
          Ref.update(jobs, (seen) => [
            ...seen,
            Predicate.hasProperty(job, "maxReadBytes") ? job.maxReadBytes : undefined,
          ]),
        );
        const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(operation.state, "done", operation.error ?? "");
        yield* expectValue(Ref.get(jobs), [paused ? 256 * MiB : null]);
        yield* expectValue(TestAccess.select`SELECT unsaved FROM backup`, [[0]]);
      }),
  );

  it.effect("asks again after a timeout and warns only on the ambiguous backup", () =>
    onNode(function* (scene, backups) {
      const recipeRevision = yield* TestLifecycle.recipeRevision();
      const game = yield* server(scene, "paper", "game", { recipeRevision });
      const container = yield* TestLifecycle.started(game);
      yield* TestLifecycle.consoleAttached(game);
      const writes = yield* VolumeWrites;
      // A direct write under way keeps the step between its save and its copy.
      const letWrite = yield* Deferred.make<void>();
      const writing = yield* Effect.forkChild(
        writes.exclusive(scene.volume.id, Deferred.await(letWrite)),
      );
      const died = yield* Deferred.make<void>();
      const answering = yield* Deferred.make<void>();
      const die = yield* Deferred.make<void>();
      yield* dyingAt(
        scene,
        Deferred.await(die),
        Effect.andThen(Deferred.succeed(died, undefined), Deferred.await(answering)),
      );
      const backing = yield* Effect.forkChild(ran(backups.backup(scene.admin, scene.volume.id)));
      yield* TestLifecycle.toldOnStdin(container, "save alloco\n");
      yield* Effect.replicateEffect(Effect.yieldNow, 100);
      yield* TestClock.adjust("5 seconds");
      yield* Effect.replicateEffect(Effect.yieldNow, 100);
      yield* expectValue(
        TestAccess.select`
          SELECT count(*) FROM operation_step WHERE checkpoint_json LIKE '%did not confirm%'
        `,
        [[1]],
      );
      yield* Deferred.succeed(die, undefined);
      yield* Deferred.await(died);
      yield* Deferred.succeed(letWrite, undefined);
      yield* Fiber.join(writing);
      yield* TestLifecycle.obeys(container, { saves: true, exits: true });
      yield* Deferred.succeed(answering, undefined);
      const operation = yield* Fiber.join(backing);
      assert.strictEqual(operation.state, "done", operation.error ?? "");
      assert.include(operation.steps[0]?.checkpoint.note, "may not contain the latest changes");
      yield* expectValue(TestAccess.select`SELECT unsaved FROM backup`, [[1]]);
      yield* expectValue(TestLifecycle.stdinOf(container), "save alloco\nsave alloco\n");
      yield* TestLifecycle.obeys(container, { saves: true, exits: true });
      const next = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(next.state, "done", next.error ?? "");
      assert.isUndefined(next.steps[0]?.checkpoint.note);
      yield* expectValue(TestAccess.select`SELECT unsaved FROM backup ORDER BY unsaved`, [
        [0],
        [1],
      ]);
    }),
  );

  it.effect("waits for a console alloco has yet to attach again before it asks for a save", () =>
    onNode(function* (scene, backups) {
      const recipeRevision = yield* TestLifecycle.recipeRevision();
      const game = yield* server(scene, "paper", "game", { recipeRevision });
      const container = yield* TestLifecycle.started(game);
      yield* TestLifecycle.consoleAttached(game);
      yield* TestLifecycle.obeys(container, { saves: true, exits: true });
      const broker = yield* ConsoleBroker;
      yield* broker.detach(game);
      const backing = yield* Effect.forkChild(ran(backups.backup(scene.admin, scene.volume.id)));
      yield* Effect.replicateEffect(Effect.yieldNow, 200);
      yield* TestClock.adjust("5 seconds");
      yield* broker.attach(game, container, 1);
      const operation = yield* Fiber.join(backing);
      assert.strictEqual(operation.state, "done", operation.error ?? "");
      yield* expectValue(TestLifecycle.stdinOf(container), "save alloco\n");
      assert.isUndefined(operation.steps[0]?.checkpoint.note);
    }),
  );

  it.effect("asks no save of a server that is still starting, and says so", () =>
    onNode(function* (scene, backups) {
      const recipeRevision = yield* TestLifecycle.recipeRevision(
        TestLifecycle.GRACEFUL_RECIPE.replace(
          "volumes:\n",
          'readiness: { type: console, doneLine: "Done (" }\nvolumes:\n',
        ),
      );
      const game = yield* server(scene, "paper", "game", { recipeRevision });
      const container = yield* TestLifecycle.started(game);
      yield* TestLifecycle.consoleAttached(game);
      const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(operation.state, "done", operation.error ?? "");
      yield* expectValue(TestLifecycle.stdinOf(container), "");
      assert.include(operation.steps[0]?.checkpoint.note ?? "", "paper was still starting");
    }),
  );

  it.effect("makes the copy's worker before it pauses anything", () =>
    onNode(function* (scene, backups) {
      yield* server(scene, "paper", "game");
      const control = yield* FakeEngineControl;
      const before = (yield* control.calls).length;
      const operation = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(operation.state, "done", operation.error ?? "");
      const calls = (yield* control.calls).slice(before);
      const order = Arr.filter(calls, (call) =>
        ["create container", "pause container", "start container", "unpause container"].includes(
          call,
        ),
      );
      assert.deepStrictEqual(order, [
        "create container",
        "pause container",
        "start container",
        "unpause container",
      ]);
    }),
  );

  it.effect(
    "restores only with backups.manage on the project and power.control on every mounter",
    () =>
      onNode(function* (scene, backups) {
        const paper = yield* server(scene, "paper", "game");
        const viewer = yield* server(scene, "viewer", "app", { readOnly: true });
        const record = yield* takeBackup(scene);
        const roles = yield* Roles;
        const archivist = yield* roles.create(scene.admin, scene.org, {
          name: "Archivist",
          permissions: ["files.write", "backups.manage", "volumes.delete", "settings.read"],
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
  );

  it.effect("refuses a restored volume whose directory no longer carries its quota project", () =>
    onNode(function* (scene, backups) {
      const host = yield* FakeHostControl;
      const record = yield* takeBackup(scene);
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
  );

  it.effect("refuses a backup larger than the volume could ever hold, stopping nothing", () =>
    onNode(function* (scene, backups) {
      const record = yield* takeBackup(scene);
      yield* write(
        WriteSql.use(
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
  );

  it.effect(
    "keeps the restore locks during safety upload and excludes writes through verification",
    () =>
      onNode(function* (scene, backups, runner) {
        const writer = yield* server(scene, "paper", "game");
        const record = yield* takeBackup(scene);
        const { uploading, upload } = yield* heldUpload(scene);
        const id = yield* backups.restore(scene.admin, record.id, { keepStopped: true });
        yield* Deferred.await(uploading);
        const held = TestAccess.select`
          SELECT resource_key FROM operation_lock WHERE operation_id = ${id} ORDER BY resource_key
        `;
        yield* expectValue(held, [[unitLock(writer)], [volumeLock(scene.volume.id)]]);

        const engine = yield* FakeEngineControl;
        const creating = yield* engine.pauseNext("create container");
        yield* Deferred.succeed(upload, undefined);
        yield* Deferred.await(creating.reached);
        const host = yield* FakeHostControl;
        const allocation = yield* present(scene.volume.allocation ?? undefined);
        const verified = yield* Ref.make(false);
        yield* host.interceptOnce(
          "invalidateDiskUsageCache",
          allocation.directory,
          Ref.set(verified, true),
        );
        const writes = yield* VolumeWrites;
        const competing = yield* Effect.forkChild(
          writes.exclusive(scene.volume.id, Ref.get(verified)),
          { startImmediately: true },
        );
        yield* Deferred.succeed(creating.release, undefined);
        const restored = yield* runner.awaitOperation(id);
        assert.strictEqual(restored.state, "done", restored.error ?? "");
        assert.isTrue(yield* Fiber.join(competing), "a writer entered before verification");
        yield* expectValue(held, []);
      }),
  );

  it.effect("refuses the first write if the safety archive went missing after upload", () =>
    onNode(function* (scene, backups, runner) {
      const record = yield* takeBackup(scene);
      const { uploading, upload } = yield* heldUpload(scene);
      const id = yield* backups.restore(scene.admin, record.id, { keepStopped: true });
      yield* Deferred.await(uploading);
      const engine = yield* FakeEngineControl;
      const creating = yield* engine.pauseNext("create container");
      yield* Deferred.succeed(upload, undefined);
      yield* Deferred.await(creating.reached);
      yield* write(
        WriteSql.use((sql) => sql`UPDATE backup SET state = 'missing' WHERE kind = 'safety'`),
      );
      yield* Deferred.succeed(creating.release, undefined);
      const restore = yield* runner.awaitOperation(id);
      assert.strictEqual(restore.state, "failed", restore.error ?? "");
      assert.include(restore.error ?? "", "safety backup");
      yield* expectValue(Ref.get(scene.script.restores), 0);
      yield* expectValue(
        TestAccess.select`SELECT interrupted_write, restore_safety_id FROM volume`,
        [[null, null]],
      );
    }),
  );

  it.effect("stops a writer that returned between the safety backup and replacement", () =>
    onNode(function* (scene, backups) {
      const writer = yield* server(scene, "paper", "game");
      const record = yield* takeBackup(scene);
      const engine = yield* Engine;
      const container = yield* TestLifecycle.containerOf(writer);
      yield* Ref.set(scene.script.aroundRun, (tag, run) =>
        tag === BackupStepStates.STEPS.replace
          ? Effect.andThen(Effect.orDie(engine.startContainer(container)), run)
          : run,
      );
      const restored = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
      assert.strictEqual(restored.state, "done", restored.error ?? "");
      yield* expectValue(statesOf([writer]), ["exited"]);
      yield* expectValue(Ref.get(scene.script.restores), 1);
    }),
  );

  it.effect("takes a safety backup first, stops every mounter and restarts the running ones", () =>
    onNode(function* (scene, backups) {
      const writer = yield* server(scene, "paper", "game");
      const reader = yield* server(scene, "viewer", "app", { readOnly: true });
      const record = yield* takeBackup(scene);
      const kept = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
      assert.strictEqual(kept.state, "done");
      yield* expectValue(statesOf([writer, reader]), ["exited", "exited"]);
      yield* expectValue(Ref.get(scene.script.restores), 1);
      yield* TestLifecycle.startNow(writer);
      yield* TestLifecycle.startNow(reader);
      const restarted = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: false }));
      assert.strictEqual(restarted.state, "done");
      yield* expectValue(statesOf([writer, reader]), ["running", "running"]);
      yield* expectValue(backupRows, [
        ["manual", "done", 1],
        ["safety", "done", 1],
        ["safety", "done", 1],
      ]);
    }),
  );

  it.effect.each([
    { include: false, backedUpWithout: ["eula.txt", "gone.txt"] },
    { include: true, backedUpWithout: ["gone.txt"] },
  ])(
    "decides what every backup and restore leaves out by one rule (managed files included: $include)",
    ({ include, backedUpWithout }) =>
      onNode(function* (scene, backups) {
        const unit = yield* server(scene, "paper", "game");
        yield* managedEula(unit);
        // A path nothing manages any more, until alloco unlinks it: a leftover, never backed up.
        yield* write(
          WriteSql.use(
            (sql) => sql`
              INSERT INTO file_redaction (unit_id, volume_id, rel_path, redacted_content, created_at)
              VALUES (${unit}, ${scene.volume.id}, 'gone.txt', '', 0)
            `,
          ),
        );
        yield* includeManagedFiles(scene, include);
        yield* ran(backups.backup(scene.admin, scene.volume.id));
        yield* ran(backups.scheduled(scene.volume.id));
        const manual = yield* Effect.flatMap(recordsOf(scene), (all) =>
          present(all.find((record) => record.kind === "manual")),
        );
        const restored = yield* ran(backups.restore(scene.admin, manual.id, { keepStopped: true }));
        assert.strictEqual(restored.state, "done");
        // Manual, scheduled, then the restore's safety backup; the restore itself.
        const backedUp = yield* excludedBy("backup");
        const restoredOver = yield* excludedBy("restore");
        assert.deepStrictEqual(backedUp, [backedUpWithout, backedUpWithout, backedUpWithout]);
        assert.deepStrictEqual(restoredOver, [["eula.txt", "gone.txt"]]);
        const records = yield* recordsOf(scene);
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
        const after = yield* recordsOf(scene);
        assert.deepStrictEqual(
          after.map((record) => record.includesManagedFiles),
          [include, include, include],
        );
      }),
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
      onNode(function* (scene, backups) {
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
        const record = yield* takeBackup(scene);
        yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
        // The manual backup, then the restore's safety backup.
        yield* expectValue(leftOutByBackups, [leftOut, leftOut]);
      }),
  );

  it.effect(
    "takes the right to reveal a project's secrets to include managed files, restore them or download them",
    () =>
      onNode(function* (scene, backups) {
        const paper = yield* server(scene, "paper", "game");
        yield* managedEula(paper);
        const volumes = yield* Volumes.Volumes;
        const roles = yield* Roles;
        const archivist = yield* roles.create(scene.admin, scene.org, {
          name: "Archivist",
          permissions: [
            "power.control",
            "power.update",
            "files.write",
            "backups.manage",
            "volumes.delete",
            // Editing settings is not reading their secrets.
            "settings.write",
          ],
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
        yield* expectValue(TestAccess.refusal(setting(pia.principal, true)), "Forbidden");
        const off = yield* setting(pia.principal, false);
        assert.isFalse(off.includeManagedFiles);
        // A token holds only its grants, whatever its owner holds.
        yield* expectValue(TestAccess.refusal(setting(agent, true)), "Forbidden");
        const on = yield* setting(scene.admin, true);
        assert.isTrue(on.includeManagedFiles);

        const holding = yield* takeBackup(scene);
        assert.isTrue(holding.includesManagedFiles);
        yield* setting(pia.principal, false);
        const plain = yield* takeBackup(scene);
        assert.isFalse(plain.includesManagedFiles);

        // Every route that hands a backup's bytes over: a download, a restore in place, and a
        // restore into another volume of the project.
        const other = yield* volumes.create(scene.admin, scene.project.id, {
          name: "copy",
          capBytes: 64 * MiB,
          ownerUid: 1000,
          ownerGid: 1000,
        });
        const outcome = <A, E extends { readonly _tag: string }, R>(call: Effect.Effect<A, E, R>) =>
          Effect.match(call, { onFailure: (error) => error._tag, onSuccess: () => "ok" });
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
        yield* expectValue(routes(pia.principal, holding.id), [
          "Forbidden",
          "Forbidden",
          "Forbidden",
        ]);
        yield* expectValue(routes(agent, holding.id), ["Forbidden", "Forbidden", "Forbidden"]);
        yield* expectValue(routes(pia.principal, plain.id), ["ok", "ok", "ok"]);

        // Whoever views files downloads a backup of them, and restores none.
        const vera = yield* TestAccess.join(
          scene.admin,
          "vera",
          Access.projectScope(scene.project.id),
          Access.VIEWER_ROLE_ID,
        );
        yield* expectValue(routes(vera.principal, plain.id), ["ok", "Forbidden", "Forbidden"]);
        yield* expectValue(routes(vera.principal, holding.id), [
          "Forbidden",
          "Forbidden",
          "Forbidden",
        ]);
      }),
  );

  it.effect("stages the archive for the owner alone and restores it as the owner", () =>
    onNode(function* (scene, backups) {
      const record = yield* takeBackup(scene);
      const restored = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
      assert.strictEqual(restored.state, "done");
      yield* expectValue(Ref.get(scene.script.staged), [
        { uid: HOST_ROOT_UID, gid: HOST_ROOT_GID, mode: 0o711 },
        {
          uid: hostUid(scene.volume.owner?.uid ?? 0),
          gid: hostGid(scene.volume.owner?.gid ?? 0),
          mode: 0o400,
        },
      ]);
      const control = yield* FakeEngineControl;
      const created = yield* control.created;
      const restoring = Arr.findFirst(
        created,
        (made) => made.resolved.process.cmd?.[0] === "restore",
      ).pipe(
        Option.map((found) => found.resolved),
        Option.getOrUndefined,
      );
      const worker = yield* present(restoring);
      assert.deepStrictEqual(worker.process.entrypoint, AllocoWorker.WORKER_ENTRYPOINT);
      assert.strictEqual(
        `${worker.user.uid}:${worker.user.gid}`,
        `${scene.volume.owner?.uid}:${scene.volume.owner?.gid}`,
      );
      assert.deepStrictEqual(
        Arr.map(worker.mounts, (mount) => [mount.target, mount.readOnly]),
        [
          ["/v", false],
          ["/in", true],
        ],
      );
    }),
  );

  it.effect(
    "fails a backup its worker refuses, saying why, holding nothing and storing nothing",
    () =>
      onNode(function* (scene, backups, operationRunner) {
        const game = yield* server(scene, "paper", "game");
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
        yield* expectValue(statesOf([game]), ["running"]);
        const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
        assert.deepStrictEqual(locks, []);
        const host = yield* Host;
        const scratch = yield* host.listDir(`${scene.volumesDir}/.scratch`, "", { limit: 100 });
        assert.deepStrictEqual(scratch, { _tag: "listed", entries: [], truncated: false });
        yield* expectValue(backupRows, []);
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
  );

  it.effect(
    "refuses an archive its worker refuses before deleting anything, putting its servers back",
    () =>
      onNode(function* (scene, backups) {
        const writer = yield* server(scene, "paper", "game");
        const record = yield* takeBackup(scene);
        yield* Ref.set(scene.script.restoreExit, AllocoWorker.EXIT_REFUSED);
        yield* Ref.set(scene.script.restoreResult, {
          status: "refused",
          detail: "dev: character devices are refused",
          mutated: false,
        });
        const restore = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: false }));
        assert.strictEqual(restore.state, "failed");
        assert.include(
          restore.error ?? "",
          `The restore was refused: dev: character devices are refused\nNothing was changed.`,
        );
        yield* expectValue(statesOf([writer]), ["running"]);
        const safety = yield* TestAccess.select`SELECT state FROM backup WHERE kind = 'safety'`;
        assert.deepStrictEqual(safety, [["done"]]);
        // The volume is as its server left it: no copy of it is pinned.
        const pinned = yield* TestAccess.select`SELECT restore_safety_id FROM volume`;
        assert.deepStrictEqual(pinned, [[null]]);
      }),
  );

  it.effect(
    "puts a restore's servers back as they were whichever step ends it before it writes",
    () =>
      onNode(function* (scene, backups, operationRunner) {
        const writer = yield* server(scene, "paper", "game");
        const reader = yield* server(scene, "viewer", "app", { readOnly: true });
        const idle = yield* server(scene, "spare", "game");
        yield* pause(reader);
        yield* TestLifecycle.stopNow(scene.admin, idle);
        const record = yield* takeBackup(scene);
        const failing = (tag: string, after: boolean) =>
          Ref.set(scene.script.aroundRun, (ran, run) => {
            if (ran !== tag) return run;
            const failed = StepFailed.make({ reason: `${tag} failed` });
            return after ? Effect.andThen(run, failed) : failed;
          });
        const engine = yield* FakeEngineControl;
        const cases = [
          {
            arrange: Ref.set(scene.script.aroundRun, (tag, run) =>
              tag === BackupStepStates.STEPS.replace
                ? Effect.andThen(engine.failNext("create container"), run)
                : run,
            ),
            error: "create container",
            steps: ["done", "done", "done", "done", "failed", "cancelled"],
          },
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
            arrange: failing(BackupStepStates.STEPS.store, false),
            error: "store failed",
            steps: ["done", "done", "done", "failed", "cancelled", "cancelled"],
          },
          {
            // `stop` stopped every mounter, then failed.
            arrange: failing(BackupStepStates.STEPS.stop, true),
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
          yield* expectValue(Ref.get(scene.script.restores), 0, "nothing was restored");
          const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
          assert.deepStrictEqual(locks, []);
        }

        // `replace` stopped before its handler ran at all (interrupted, say): it waits on a
        // person, and their abandon puts the servers back, since nothing was written.
        yield* Ref.set(scene.script.aroundRun, (_tag, run) => run);
        yield* failing(BackupStepStates.STEPS.replace, false);
        const interrupted = yield* ran(
          backups.restore(scene.admin, record.id, { keepStopped: false }),
        );
        assert.strictEqual(interrupted.state, "needs_attention");
        yield* operationRunner.recover(scene.admin, interrupted.id, "abandon");
        yield* expectValue(statesOf([writer, reader, idle]), ["running", "running", "exited"]);

        // Once `replace` may have written, the volume no longer holds what they ran on: a
        // person's abandon leaves every server stopped.
        yield* Ref.set(scene.script.aroundRun, (_tag, run) => run);
        yield* Ref.set(scene.script.restoreExit, 137);
        yield* Ref.set(scene.script.restoreResult, null);
        const halfway = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: false }));
        assert.strictEqual(halfway.state, "needs_attention");
        yield* operationRunner.recover(scene.admin, halfway.id, "abandon");
        yield* expectValue(statesOf([writer, reader, idle]), ["exited", "exited", "exited"]);
      }),
  );

  /** Servers that want to run without a live container: one waits for its dependency, one crashed. */
  const startingLater = Effect.fn("startingLater")(function* (scene: Scene) {
    const reconciler = yield* UnitReconciler;
    const units = yield* Units;
    const crashed = yield* server(scene, "crashed", "game");
    const waiting = yield* server(scene, "waiting", "game");
    const dependency = yield* units.create(scene.admin, scene.project.id, {
      name: "database",
      kind: "app",
      limits: { cpuMillis: 500, memoryMiB: 512, pidsLimit: 256 },
    });
    yield* write(
      WriteSql.use(
        (sql) => sql`
          INSERT INTO unit_dependency (unit_id, starts_after_unit_id)
          VALUES (${waiting}, ${dependency.id})
        `,
      ),
    );
    yield* reconciler.stop(scene.admin, waiting);
    const record = yield* takeBackup(scene);
    yield* reconciler.start(scene.admin, waiting);
    yield* TestLifecycle.unitIs(waiting, (unit) => unit.state === "waiting");
    const container = yield* TestLifecycle.containerOf(crashed);
    yield* TestLifecycle.exits(container, { exitCode: 1 });
    yield* TestLifecycle.unitIs(crashed, (unit) => unit.run === null);
    return { record, later: [crashed, waiting] };
  });

  const wantedOf = (units: ReadonlyArray<Ids.UnitId>) =>
    Effect.forEach(
      units,
      (unit) =>
        Effect.map(
          TestAccess.select`SELECT wanted_state FROM unit WHERE id = ${unit}`,
          (rows) => rows[0]?.[0],
        ),
      { concurrency: 1 },
    );

  /** Lets every dependency wait and restart delay run out. */
  const waitOut = Effect.andThen(TestClock.adjust("10 minutes"), TestLifecycle.recorded);

  it.effect.each([true, false])(
    "never starts a server that was to start later on a volume left half replaced (progress readable: %s)",
    (readable) =>
      onNode(function* (scene, backups, operationRunner) {
        const { record, later } = yield* startingLater(scene);
        yield* Ref.set(scene.script.restoreExit, 137);
        yield* Ref.set(scene.script.restoreResult, null);
        const restore = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: false }));
        assert.strictEqual(restore.state, "needs_attention");
        yield* expectValue(wantedOf(later), ["running", "running"], "a retry can still start them");
        if (!readable) {
          yield* write(
            WriteSql.use(
              (sql) => sql`
                UPDATE operation_step
                SET checkpoint_json = json_set(checkpoint_json, '$.state.phase', 'unknown')
                WHERE operation_id = ${restore.id} AND tag = ${BackupStepStates.STEPS.replace}
              `,
            ),
          );
        }
        const { state } = yield* operationRunner.recover(scene.admin, restore.id, "abandon");
        assert.strictEqual(state, "cancelled");
        yield* waitOut;
        yield* expectValue(statesOf(later), ["exited", "exited"]);
        yield* expectValue(wantedOf(later), ["stopped", "stopped"]);
      }),
  );

  it.effect.each([true, false])(
    "leaves a server that was to start later as asked once restored (keep stopped: %s)",
    (keepStopped) =>
      onNode(function* (scene, backups) {
        const { record, later } = yield* startingLater(scene);
        const restore = yield* ran(backups.restore(scene.admin, record.id, { keepStopped }));
        assert.strictEqual(restore.state, "done", restore.error ?? "");
        yield* expectValue(statesOf(later), ["exited", "exited"], "not before their turn");
        yield* waitOut;
        const [state, wanted] = keepStopped ? ["exited", "stopped"] : ["running", "running"];
        yield* expectValue(statesOf(later), [state, state]);
        yield* expectValue(wantedOf(later), [wanted, wanted]);
      }),
  );

  it.effect("is not done while a server it stopped cannot start again", () =>
    onNode(function* (scene, backups) {
      const engine = yield* FakeEngineControl;
      yield* server(scene, "paper", "game");
      const record = yield* takeBackup(scene);
      yield* Ref.set(scene.script.aroundRun, (tag, run) =>
        tag === BackupStepStates.STEPS.start
          ? Effect.andThen(engine.failNext("start container", 1, "server"), run)
          : run,
      );
      const restore = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: false }));
      assert.strictEqual(restore.state, "needs_attention");
    }),
  );

  it.effect("still starts a server that was to start later when nothing was replaced", () =>
    onNode(function* (scene, backups) {
      const { record, later } = yield* startingLater(scene);
      yield* Ref.set(scene.script.copyExit, 1);
      const restore = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
      assert.strictEqual(restore.state, "failed");
      yield* waitOut;
      yield* expectValue(statesOf(later), ["running", "running"]);
    }),
  );

  it.effect.each([true, false])(
    "abandons a restore whose servers could not start as it was asked (keep stopped: %s)",
    (keepStopped) =>
      onNode(function* (scene, backups, operationRunner) {
        const writer = yield* server(scene, "paper", "game");
        const { record, later } = yield* startingLater(scene);
        yield* Ref.set(scene.script.aroundRun, (tag, run) =>
          tag === BackupStepStates.STEPS.start
            ? Effect.fail(StepFailed.make({ reason: "start failed" }))
            : run,
        );
        const restore = yield* ran(backups.restore(scene.admin, record.id, { keepStopped }));
        assert.strictEqual(restore.state, "needs_attention");
        const { state } = yield* operationRunner.recover(scene.admin, restore.id, "abandon");
        assert.strictEqual(state, "cancelled");
        yield* waitOut;
        const all = [writer, ...later];
        const [status, wanted] = keepStopped ? ["exited", "stopped"] : ["running", "running"];
        yield* expectValue(statesOf(all), [status, status, status]);
        yield* expectValue(wantedOf(all), [wanted, wanted, wanted]);
      }),
  );

  it.effect.each([true, false])(
    "abandons a restore that failed once the volume was replaced as it was asked (keep stopped: %s)",
    (keepStopped) =>
      onNode(function* (scene, backups, operationRunner) {
        const writer = yield* server(scene, "paper", "game");
        const { record, later } = yield* startingLater(scene);
        yield* Ref.set(scene.script.aroundRun, (tag, run) =>
          tag === BackupStepStates.STEPS.replace
            ? Effect.andThen(run, StepFailed.make({ reason: "scratch stays" }))
            : run,
        );
        const restore = yield* ran(backups.restore(scene.admin, record.id, { keepStopped }));
        assert.strictEqual(restore.state, "needs_attention");
        yield* operationRunner.recover(scene.admin, restore.id, "abandon");
        yield* waitOut;
        const all = [writer, ...later];
        const [status, wanted] = keepStopped ? ["exited", "stopped"] : ["running", "running"];
        yield* expectValue(statesOf(all), [status, status, status]);
        yield* expectValue(wantedOf(all), [wanted, wanted, wanted]);
      }),
  );

  it.effect(
    "ends an unwritten restore whose server no longer fits the budget, and retries it",
    () =>
      onNode(function* (scene, backups) {
        const writer = yield* server(scene, "paper", "game");
        const record = yield* takeBackup(scene);
        const commits = yield* CommitCoordinator;
        const budgetCpu = (cpuMillis: number) =>
          WriteSql.use(
            (sql) =>
              sql`UPDATE organisation SET budget_cpu_millis = ${cpuMillis} WHERE id = ${scene.org}`,
          ).pipe(write, Effect.provideService(CommitCoordinator, commits));
        const before = yield* TestAccess.select`SELECT budget_cpu_millis FROM organisation`;
        yield* Ref.set(scene.script.aroundRun, (tag, run) =>
          tag === BackupStepStates.STEPS.copy
            ? Effect.andThen(budgetCpu(100), StepFailed.make({ reason: "copy failed" }))
            : run,
        );
        const restore = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: false }));
        assert.strictEqual(restore.state, "failed", restore.error ?? "");
        const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
        assert.deepStrictEqual(locks, []);
        yield* TestLifecycle.recorded;
        const shown =
          yield* TestAccess.select`SELECT wanted_state, observed_state, observed_cause FROM unit`;
        assert.deepStrictEqual(shown, [["running", "stopped", NOT_ENOUGH_BUDGET]]);
        yield* budgetCpu(Number(before[0]?.[0]));
        yield* waitOut;
        yield* expectValue(statesOf([writer]), ["running"]);
      }),
  );

  it.effect(
    "ends an abandoned restore whose scratch folder cannot be removed, its server back",
    () =>
      onNode(function* (scene, backups, operationRunner) {
        const host = yield* FakeHostControl;
        const writer = yield* server(scene, "paper", "game");
        const record = yield* takeBackup(scene);
        const scratchRoot = BackupScratch.scratchRootOf(scene.volumesDir);
        yield* Ref.set(scene.script.aroundRun, (tag, run) =>
          tag === BackupStepStates.STEPS.replace
            ? Effect.andThen(host.failRemovals(scratchRoot, "EIO"), run)
            : run,
        );
        const restore = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: false }));
        assert.strictEqual(restore.state, "needs_attention");
        assert.include(restore.error ?? "", "EIO");
        yield* expectValue(Ref.get(scene.script.restores), 1);
        const { state } = yield* operationRunner.recover(scene.admin, restore.id, "abandon");
        assert.strictEqual(state, "cancelled");
        const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
        assert.deepStrictEqual(locks, []);
        yield* TestLifecycle.recorded;
        yield* expectValue(statesOf([writer]), ["running"]);
      }),
  );

  it.effect("ends an unwritten restore without pausing again a server it found paused", () =>
    onNode(function* (scene, backups) {
      const engine = yield* FakeEngineControl;
      const reader = yield* server(scene, "viewer", "app", { readOnly: true });
      const writer = yield* server(scene, "paper", "game");
      const record = yield* takeBackup(scene);
      const live = yield* Engine;
      const container = yield* TestLifecycle.containerOf(reader);
      yield* Ref.set(scene.script.copyExit, 1);
      yield* Ref.set(scene.script.aroundRun, (tag, run) =>
        tag === BackupStepStates.STEPS.stop
          ? Effect.orDie(live.pauseContainer(container)).pipe(
              Effect.andThen(engine.failNext("pause container")),
              Effect.andThen(run),
            )
          : run,
      );
      const restore = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: false }));
      assert.strictEqual(restore.state, "failed", restore.error ?? "");
      const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
      assert.deepStrictEqual(locks, []);
      yield* expectValue(statesOf([reader, writer]), ["running", "running"]);
    }),
  );

  it.effect("protects a fresh volume without a safety copy until a restore succeeds", () =>
    onNode(function* (scene, backups, runner) {
      const record = yield* takeBackup(scene);
      const volumes = yield* Volumes.Volumes;
      const fresh = yield* volumes.create(scene.admin, scene.project.id, {
        name: "world-copy",
        capBytes: 64 * MiB,
        ownerUid: 1000,
        ownerGid: 1000,
      });
      yield* Ref.set(scene.script.restoreExit, AllocoWorker.EXIT_DISK_FULL);
      yield* Ref.set(scene.script.restoreResult, {
        status: "disk_full",
        detail: "no space left",
        mutated: true,
      });
      const into = (volumeId: Ids.VolumeId) =>
        ran(backups.restore(scene.admin, record.id, { keepStopped: true, volumeId }));
      const [once, over] = [yield* into(fresh.id), yield* into(scene.volume.id)];
      assert.notInclude(once.error ?? "", "Safety backup");
      assert.include(over.error ?? "", "Safety backup: ");
      const blocked = (yield* volumes.get(scene.admin, fresh.id)).value;
      assert.strictEqual(blocked.incomplete?.safety, null);
      const { wake } = yield* UnitReconciler;
      const accept = volumes.acceptFiles(scene.admin, fresh.id, blocked.revision, wake);
      const busy = yield* Effect.flip(accept);
      assert.strictEqual(busy._tag, "OperationBusy");
      yield* runner.recover(scene.admin, once.id, "abandon");
      const again = yield* into(fresh.id);
      const held = (yield* volumes.get(scene.admin, fresh.id)).value;
      assert.strictEqual(held.incomplete?.operation, once.id);
      assert.isTrue(held.incomplete?.held);
      assert.strictEqual(held.restoring, again.id, "the restore that waits now, not the first");
      yield* runner.recover(scene.admin, again.id, "abandon");
      yield* runner.recover(scene.admin, over.id, "abandon");
      yield* Ref.set(scene.script.restoreResult, {
        status: "disk_full",
        detail: "full",
        mutated: false,
      });
      const live = yield* (yield* EventBus).subscribe({});
      const refused = yield* into(fresh.id);
      assert.strictEqual(refused.state, "failed");
      const heard = Arr.filter(
        yield* Queue.takeAll(live),
        (signal) => signal._tag === "event" && signal.event.resourceId === fresh.id,
      );
      assert.strictEqual(heard.length, 3, "it took the volume, marked it and let go of it");
      const still = (yield* volumes.get(scene.admin, fresh.id)).value;
      assert.strictEqual(still.incomplete?.operation, once.id);
      assert.isFalse(still.incomplete?.held);
      assert.isNull(still.restoring);
      const stale = yield* Effect.flip(accept);
      assert.include(stale, { code: "stale_revision" });
      yield* Ref.set(scene.script.restoreExit, 0);
      yield* Ref.set(scene.script.restoreResult, { status: "ok" });
      const recovered = yield* into(fresh.id);
      assert.strictEqual(recovered.state, "done", recovered.error ?? "");
      const after = (yield* volumes.get(scene.admin, fresh.id)).value;
      assert.isUndefined(after.incomplete);
    }),
  );

  it.effect("refuses to restore under a server that still reads a volume it no longer mounts", () =>
    onNode(function* (scene, backups) {
      const writer = yield* server(scene, "paper", "game");
      const reader = yield* server(scene, "viewer", "app", { readOnly: true });
      yield* write(VolumeMounts.detachMount(reader, scene.volume.id));
      const record = yield* takeBackup(scene);
      const refused = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: false }));
      assert.strictEqual(refused.state, "failed", "it read the volume while it was replaced");
      assert.include(refused.error ?? "", "viewer still reads this volume");
      assert.include(refused.error ?? "", "Restart or stop it");
      yield* expectValue(Ref.get(scene.script.restores), 0);
      yield* expectValue(statesOf([writer, reader]), ["running", "running"]);
      const reconciler = yield* UnitReconciler;
      yield* reconciler.restart(scene.admin, reader);
      const restored = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: false }));
      assert.strictEqual(restored.state, "done", restored.error ?? "");
    }),
  );

  it.effect(
    "hands the restore the volume's room and the recorded digest, and says what it kept",
    () =>
      onNode(function* (scene, backups) {
        const made = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(made.state, "done");
        const record = yield* firstRecord(scene);
        const restored = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
        assert.strictEqual(restored.state, "done");
        const digests = yield* TestAccess.select`SELECT sha256 FROM backup WHERE id = ${record.id}`;
        yield* expectValue(Ref.get(scene.script.restoreJobs), [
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
          "does not fit the volume: the entries take at least 2867200 bytes in 4096-byte blocks, more than the 2093056 bytes there is room for\nNothing was changed.",
        );

        yield* Ref.set(scene.script.restoreExit, AllocoWorker.EXIT_DISK_FULL);
        yield* Ref.set(scene.script.restoreResult, {
          status: "disk_full",
          detail: "large: write /v/large: no space left on device",
          mutated: true,
        });
        const partial = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
        assert.strictEqual(partial.state, "needs_attention");
        assert.include(
          partial.error ?? "",
          "does not fit the volume: large: write /v/large: no space left on device",
        );
      }),
  );

  it.effect("runs a token's backup or restore within its grants, and refuses one beyond them", () =>
    onNode(function* (scene, backups) {
      const record = yield* takeBackup(scene);
      const scope = Access.orgScope(scene.org);

      const viewer = yield* TestAccess.agent(scene.admin, [
        { scope, roleId: Access.VIEWER_ROLE_ID },
      ]);
      const refused = [
        yield* TestAccess.refusal(backups.backup(viewer, scene.volume.id)),
        yield* TestAccess.refusal(backups.restore(viewer, record.id, { keepStopped: true })),
      ];
      assert.deepStrictEqual(refused, ["Forbidden", "Forbidden"]);

      const owner = yield* TestAccess.agent(scene.admin, [{ scope, roleId: Access.OWNER_ROLE_ID }]);
      const backedUp = yield* ran(backups.backup(owner, scene.volume.id));
      assert.strictEqual(backedUp.state, "done");
      const restored = yield* ran(backups.restore(owner, record.id, { keepStopped: true }));
      assert.strictEqual(restored.state, "done");
    }),
  );

  it.effect("deletes only a settled backup, retrying a failed removal", () =>
    onNode(function* (scene, backups) {
      const record = yield* takeBackup(scene);
      yield* write(
        WriteSql.use((sql) => sql`UPDATE backup SET state = 'running' WHERE id = ${record.id}`),
      );
      yield* expectValue(TestAccess.refusal(backups.delete(scene.admin, record.id)), "Conflict");
      yield* write(
        WriteSql.use((sql) => sql`UPDATE backup SET state = 'done' WHERE id = ${record.id}`),
      );

      const archived = `${scene.backupsDir}/${yield* keyOf(record.id)}`;
      yield* Effect.promise(() => NodeFSP.rm(archived));
      yield* Effect.promise(() => NodeFSP.mkdir(`${archived}/stuck`, { recursive: true }));
      yield* expectValue(
        TestAccess.refusal(backups.delete(scene.admin, record.id)),
        "BackupStoreError",
      );
      const kept = yield* recordsOf(scene);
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
      const gone = yield* recordsOf(scene);
      assert.strictEqual(gone.length, 0);
      yield* expectValue(TestAccess.refusal(backups.delete(scene.admin, record.id)), "NotFound");
    }).pipe(Effect.scoped),
  );

  it.effect("announces every backup a policy prunes", () =>
    onNode(function* (scene, backups) {
      yield* retainOne(scene);
      const doomed = yield* takeBackup(scene, "scheduled");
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
    }).pipe(Effect.scoped),
  );

  it.effect("brings back a mounter paused outside alloco around a restore", () =>
    onNode(function* (scene, backups) {
      const writer = yield* server(scene, "paper", "game");
      const reader = yield* server(scene, "viewer", "app", { readOnly: true });
      const record = yield* takeBackup(scene);
      yield* pause(reader);
      const restored = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: false }));
      assert.strictEqual(restored.state, "done");
      // Frozen by no operation: a server wanted running answers again.
      yield* TestLifecycle.recorded;
      yield* expectValue(statesOf([writer, reader]), ["running", "running"]);
    }),
  );

  it.effect("never tells a duplicate delete it succeeded while the archive stays", () =>
    onNode(function* (scene, backups) {
      const record = yield* takeBackup(scene);
      const archived = `${scene.backupsDir}/${yield* keyOf(record.id)}`;
      yield* Effect.promise(() => NodeFSP.rm(archived));
      yield* Effect.promise(() => NodeFSP.mkdir(`${archived}/stuck`, { recursive: true }));
      const attempt = TestAccess.refusal(backups.delete(scene.admin, record.id));
      yield* expectValue(Effect.all([attempt, attempt], { concurrency: "unbounded" }), [
        "BackupStoreError",
        "BackupStoreError",
      ]);
      const kept = yield* recordsOf(scene);
      assert.strictEqual(kept.length, 1);
      yield* Effect.promise(() => NodeFSP.rm(archived, { recursive: true }));
      yield* backups.delete(scene.admin, record.id);
      const gone = yield* recordsOf(scene);
      assert.strictEqual(gone.length, 0);
    }),
  );

  it.effect("restores a shared volume as root, with its owners and its share group", () =>
    onNode(function* (scene, backups, operationRunner) {
      const volumes = yield* Volumes.Volumes;
      const shared = yield* volumes.create(scene.admin, scene.project.id, {
        name: "shared-world",
        capBytes: 64 * MiB,
        ownerUid: 1000,
        ownerGid: 1000,
        shareGroupGid: 2000,
      });
      const prepared = yield* VolumeProvisioner.prepare(scene.admin, shared, {
        workerImage: WORKER,
      });
      yield* operationRunner.awaitOperation(prepared);
      yield* ran(backups.backup(scene.admin, shared.id));
      const record = yield* firstRecord(scene);
      const restored = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: false }));
      assert.strictEqual(restored.state, "done");
      const control = yield* FakeEngineControl;
      const created = yield* control.created;
      const restoreWorkers = Arr.filter(
        created,
        (item) => item.resolved.process.cmd?.[0] === "restore",
      );
      assert.isAbove(restoreWorkers.length, 0);
      const worker = restoreWorkers.at(-1);
      assert.deepStrictEqual(worker?.resolved.user, { uid: 0, gid: 0 });
      assert.deepStrictEqual(worker?.resolved.capabilities, ["CHOWN", "DAC_OVERRIDE"]);
      assert.notInclude(worker?.resolved.capabilities ?? [], "FOWNER");
      const jobs = yield* Ref.get(scene.script.restoreJobs);
      assert.deepInclude(jobs.at(-1), { shared: { ownerUid: 1000, shareGid: 2000 } });
      // Every copy, the safety backup's included, reads as root with only DAC_READ_SEARCH.
      const copies = Arr.filter(created, (item) => item.resolved.process.cmd?.[0] === "backup");
      assert.isAbove(copies.length, 1);
      for (const copy of copies) {
        assert.deepStrictEqual(copy.resolved.user, { uid: 0, gid: 0 });
        assert.deepStrictEqual(copy.resolved.capabilities, ["DAC_READ_SEARCH"]);
        // Every container's root is read-only, a helper's too: @alloco/runtime/engine/Hardening.test.ts.
        const volume = Arr.findFirst(copy.resolved.mounts, (m) => m.target === "/v");
        assert.isTrue(Option.isSome(volume) && volume.value.readOnly === true);
      }
    }),
  );

  it.effect.each(["restore", "accept"] as const)("wakes a waiting server after %s", (action) =>
    onNode(function* (scene, backups) {
      const unit = yield* server(scene, "paper", "game");
      const halted = yield* server(scene, "halted", "app");
      yield* TestLifecycle.stopNow(scene.admin, halted);
      const source = yield* takeBackup(scene);
      yield* TestLifecycle.stopNow(scene.admin, unit);
      const supervisor = yield* UnitReconciler;
      const volumes = yield* Volumes.Volumes;
      const id = scene.volume.id;
      yield* write(
        WriteSql.use(
          (sql) => sql`UPDATE volume SET interrupted_write = '{"operation":null}' WHERE id = ${id}`,
        ),
      );
      yield* write(
        WriteSql.use((sql) => sql`UPDATE unit SET wanted_state='running' WHERE id = ${unit}`),
      );
      yield* write(
        WriteSql.use(
          (sql) =>
            sql`UPDATE unit SET wanted_state='running', observed_state='halted' WHERE id = ${halted}`,
        ),
      );
      yield* (yield* EngineWatcher).start;
      yield* TestLifecycle.recorded;
      const { value } = yield* volumes.get(scene.admin, id, true);
      assert.deepStrictEqual(value.incomplete?.starts, ["paper"]);
      if (action === "accept") {
        yield* volumes.acceptFiles(scene.admin, id, value.revision, supervisor.wake);
        const history =
          yield* TestAccess.select`SELECT actor FROM history_entry WHERE verb='volume.acceptFiles'`;
        assert.match(String(history[0]?.[0]), /^person:/u);
      } else {
        const restored = yield* ran(
          backups.restore(scene.admin, source.id, { keepStopped: false }),
        );
        assert.strictEqual(restored.state, "done", restored.error ?? "");
      }
      yield* TestLifecycle.unitIs(unit, (view) => view.state === "running");
    }),
  );

  it.effect(
    "pins the copy from before a later failed restore once its server ran since an earlier one",
    () =>
      onNode(function* (scene, backups, operationRunner) {
        const supervisor = yield* UnitReconciler;
        const game = yield* server(scene, "paper", "game");
        const record = yield* takeBackup(scene);
        const safeties = Effect.map(recordsOf(scene), (found) =>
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
        const restart = supervisor.restart(scene.admin, game);
        yield* expectValue(TestAccess.refusal(restart), "OperationBusy");
        yield* operationRunner.recover(scene.admin, first.id, "abandon");
        const old = yield* safeties;
        assert.lengthOf(old, 1);
        yield* TestClock.adjust("1 hour");
        assert.include(yield* Effect.flip(restart), { code: "volume_incomplete" });
        yield* expectValue(wantedOf([game]), ["stopped"]);
        const blocked = yield* Effect.flip(supervisor.start(scene.admin, game));
        assert.include(blocked, { code: "volume_incomplete" });
        const volumes = yield* Volumes.Volumes;
        const { value } = yield* volumes.get(scene.admin, scene.volume.id);
        assert.isUndefined(value.incomplete?.files);
        const preview = (yield* volumes.get(scene.admin, value.id, true)).value.incomplete;
        assert.isNumber(preview?.safetyAt);
        assert.isNumber(preview?.files);
        yield* volumes.acceptFiles(scene.admin, value.id, value.revision, supervisor.wake);
        yield* supervisor.start(scene.admin, game);
        yield* TestLifecycle.started(game);
        yield* expectValue(statesOf([game]), ["running"]);

        // Episode two, any time later: another restore overwrites part of the volume and fails.
        // Its safety backup is the only copy of what the server wrote since.
        const second = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
        assert.include(second.error ?? "", "Some files may already be replaced.");
        const current = (yield* safeties).filter((id) => !old.includes(id));
        assert.lengthOf(current, 1);
        yield* operationRunner.recover(scene.admin, second.id, "abandon");
        for (let round = 0; round < Retention.SAFETY_BACKUPS_KEPT; round++) {
          const again = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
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
  );

  it.effect.each([
    { exit: "refused room to stage its archive" },
    { exit: "finds its archive gone" },
    { exit: "fetches an archive that is not what was recorded" },
    { exit: "has its check refuse the archive" },
    { exit: "has its worker refuse the archive" },
  ] as const)("puts a restore's servers back when it $exit, having changed nothing", ({ exit }) =>
    onNode(function* (scene, backups) {
      const host = yield* FakeHostControl;
      const game = yield* server(scene, "paper", "game");
      const record = yield* takeBackup(scene);
      const archive = `${scene.backupsDir}/${yield* keyOf(record.id)}`;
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
          ? BackupStepStates.STEPS.replace
          : BackupStepStates.STEPS.check;
      yield* host.setStorage(scene.volumesDir, free(100 * MiB));
      yield* Ref.set(scene.script.aroundRun, (tag, run) =>
        tag === at ? Effect.andThen(arrange, run) : run,
      );
      const before = yield* backupRows;
      const restore = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: false }));
      assert.strictEqual(restore.state, "failed", restore.error ?? "");
      assert.match(restore.error ?? "", /\nNothing was changed\.$/u);
      yield* expectValue(
        Ref.get(scene.script.restores),
        exit === "has its worker refuse the archive" ? 1 : 0,
      );
      yield* expectValue(
        statesOf([game]),
        ["running"],
        "the restore changed nothing and ended, yet its server stays stopped",
      );
      const pinned = yield* TestAccess.select`SELECT restore_safety_id FROM volume`;
      assert.deepStrictEqual(pinned, [[null]], "nothing changed, so nothing is pinned");
      const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
      assert.deepStrictEqual(locks, []);
      if (at === BackupStepStates.STEPS.check) {
        yield* expectValue(backupRows, before, "a refused archive does not create a safety backup");
        const stops = Arr.map(restore.steps, (step) => step.state);
        assert.deepStrictEqual(stops.slice(0, 2), ["failed", "cancelled"]);
      }
    }),
  );

  it.effect(
    "refuses a node-local archive the disk has no room for once it is stored, leaving nothing",
    () =>
      onNode(function* (scene, backups) {
        const host = yield* FakeHostControl;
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
          tag === BackupStepStates.STEPS.store
            ? Effect.andThen(host.setStorage(scene.backupsDir, free(0)), run)
            : run,
        );
        const made = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(made.state, "failed");
        assert.include(made.error ?? "", "Not enough disk space for this backup");
        const records = yield* recordsOf(scene);
        assert.deepStrictEqual(
          records.map((record) => record.state),
          ["failed"],
        );
        yield* expectValue(
          Effect.promise(() => NodeFSP.readdir(scene.backupsDir, { recursive: true })),
          [],
          "the refused archive left something behind",
        );
        const scratch = yield* Effect.flatMap(Host, (live) =>
          live.listDir(BackupScratch.scratchRootOf(scene.volumesDir), "", { limit: 100 }),
        );
        assert.deepStrictEqual(
          scratch._tag === "listed" ? scratch.entries : undefined,
          [],
          "the refused backup left its scratch copy",
        );
        const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
        assert.deepStrictEqual(locks, []);
      }),
  );

  it.effect(
    "refuses a restore whose archive the disk has no room to stage by the time it is fetched",
    () =>
      onNode(function* (scene, backups) {
        const host = yield* FakeHostControl;
        const record = yield* takeBackup(scene);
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
          tag === BackupStepStates.STEPS.check
            ? Effect.andThen(host.setStorage(scene.volumesDir, free(0)), run)
            : run,
        );
        const restore = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
        assert.include(restore.error ?? "", "Not enough disk space for this restore");
        yield* expectValue(Ref.get(scene.script.restores), 0, "nothing was restored");
        const pinned = yield* TestAccess.select`SELECT restore_safety_id FROM volume`;
        assert.deepStrictEqual(pinned, [[null]], "nothing changed, so nothing is pinned");
      }),
  );
});
