/** What a backup copies, how long it keeps servers paused for it, and what one that fails leaves. */
import * as NodeFSP from "node:fs/promises";

import { Ids, Ownership } from "@alloco/contract";
import { sha256Hex } from "@alloco/core/crypto/Crypto.ts";
import { VolumeStartLocks } from "@alloco/core/locks/VolumeStartLocks.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import { zstdBound } from "@alloco/worker/Codecs.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { DiskRoom } from "#storage/DiskRoom.ts";
import * as Volumes from "#storage/Volumes.ts";
import { FailpointsControl } from "#store/FailpointsControl.ts";
import * as TestStore from "#store/TestStore.ts";
import { EngineWatcher } from "#units/EngineWatcher.ts";
import { expectValue } from "#units/TestLifecycle.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";
import * as VolumeMounters from "#units/VolumeMounters.ts";

import * as BackupScheduler from "./BackupScheduler.ts";
import { scratchRootOf } from "./BackupScratch.ts";
import {
  addVolume,
  aroundStep,
  backUp,
  backupRows,
  dyingAt,
  ends,
  refuses,
  firstRecord,
  holdStep,
  IMAGE,
  keyOf,
  MiB,
  nothingHeld,
  onNode,
  present,
  ran,
  recordsOf,
  restore,
  retainOne,
  type Scene,
  savingGame,
  server,
  setFree,
  settle,
  statesOf,
  takeBackup,
  VOLUME_ARCHIVE,
  workersOf,
  write,
} from "./TestBackups.ts";

/** What each copy of `scene` was asked to do, in order. */
const copyJobs = Effect.fn("copyJobs")(function* (scene: Scene) {
  const jobs = yield* Ref.make<ReadonlyArray<unknown>>([]);
  yield* Ref.set(scene.script.duringCopy, (job) => Ref.update(jobs, (all) => [...all, job]));
  return jobs;
});

/** Keeps each copy running until `end` is done. */
const holdCopy = Effect.fn("holdCopy")(function* (
  scene: Scene,
  end: Effect.Effect<void> = Effect.never,
) {
  const copying = yield* Deferred.make<void>();
  yield* Ref.set(scene.script.duringCopy, () =>
    Effect.andThen(Deferred.succeed(copying, undefined), end),
  );
  return copying;
});

/**
 * Waits for `backing` while time goes on, so that a save that never comes times out. Time stands
 * still from the copy on: it does real work, which its limit would otherwise outrun.
 */
const passing = Effect.fn("passing")(function* <A, E>(
  { script }: Scene,
  backing: Fiber.Fiber<A, E>,
) {
  const copying = yield* Deferred.make<void>();
  yield* Ref.set(script.duringCopy, () => Effect.asVoid(Deferred.succeed(copying, undefined)));
  while (backing.pollUnsafe() === undefined && !(yield* Deferred.isDone(copying))) {
    yield* settle;
    yield* TestClock.adjust("1 second");
  }
  return yield* Fiber.join(backing);
});

const NO_SPACE: AllocoWorker.Result = {
  status: "disk_full",
  detail: "/out/archive.tar.zst: no space left on device",
};

layer(TestStore.platform, { buildPerTest: true })("Backup copies", (it) => {
  it.effect("pauses every writer for the copy alone, then stores and records the archive", () =>
    onNode(function* (scene) {
      const servers = [yield* server(scene, "paper", "game"), yield* server(scene, "web", "app")];
      yield* Ref.set(scene.script.watched, servers);
      const jobs = yield* copyJobs(scene);
      const control = yield* FakeEngineControl;
      const before = yield* control.calls;
      yield* ends(backUp(scene), "done");
      yield* expectValue(Ref.get(scene.script.seen), ["paused", "paused"]);
      yield* expectValue(statesOf(servers), ["running", "running"]);
      const all = yield* control.calls;
      const calls = Arr.drop(all, before.length);
      assert.isBelow(calls.indexOf("create container"), calls.indexOf("pause container"));
      const [job] = yield* Ref.get(jobs);
      assert.include(job, { maxReadBytes: 256 * MiB }, "a pause bounds what is read");

      const record = yield* firstRecord(scene);
      const sha256 = sha256Hex(VOLUME_ARCHIVE);
      const sizeBytes = VOLUME_ARCHIVE.length;
      assert.deepInclude(record, { kind: "manual", state: "done", sizeBytes, sha256 });
      const key = yield* keyOf(record.id);
      // A random part: a rolled-back node, or another on the bucket, never reuses the key.
      const named = `^${scene.volume.id}/${record.id}\\.[0-9a-z]{8}\\.tar\\.zst$`;
      assert.match(key, new RegExp(named, "u"));
      const stored = yield* Effect.promise(() => NodeFSP.readFile(`${scene.backupsDir}/${key}`));
      assert.strictEqual(sha256Hex(stored), sha256);
      yield* nothingHeld(scene);
    }),
  );

  it.effect("resumes writers after a snapshot, and archives that while they run", () =>
    onNode(function* (scene) {
      const game = yield* server(scene, "paper", "game");
      yield* Ref.set(scene.script.watched, [game]);
      const jobs = yield* copyJobs(scene);
      yield* Ref.set(scene.script.copyResult, { status: "ok", snapshotted: true });
      yield* ends(backUp(scene), "done");
      const [copy] = yield* Ref.get(jobs);
      assert.include(copy, { snapshot: "/out/snapshot" });
      yield* expectValue(Ref.get(scene.script.seen), ["paused"]);
      const [pack] = yield* Ref.get(scene.script.packs);
      assert.deepInclude(pack, { mounts: ["/out"], seen: ["running"] });
      // Held to what the copy measured, as an archive the copy wrote would be.
      const maxBytes = Predicate.hasProperty(copy, "maxBytes") ? Number(copy.maxBytes) : 0;
      assert.isAbove(maxBytes, 0);
      assert.include(pack?.job, { snapshot: "/out/snapshot", maxBytes });
      const record = yield* firstRecord(scene);
      assert.strictEqual(record.sha256, sha256Hex(VOLUME_ARCHIVE));
      yield* nothingHeld(scene);
    }),
  );

  it.effect.each([
    {
      how: "the copy fails",
      exit: 2,
      result: undefined,
      says: "the volume's backup failed",
      records: [],
    },
    {
      how: "the copy refuses the volume",
      exit: AllocoWorker.EXIT_REFUSED,
      result: { status: "refused", detail: "caf\\xE9.dat: the name is not UTF-8" },
      says: "the volume's backup was refused: caf\\xE9.dat: the name is not UTF-8",
      records: [],
    },
    {
      how: "the copy fills the disk",
      exit: AllocoWorker.EXIT_DISK_FULL,
      result: NO_SPACE,
      says: "the volume's backup ran out of scratch space: /out/archive.tar.zst",
      records: [],
    },
    {
      how: "archiving the snapshot fills the disk",
      pack: true,
      exit: AllocoWorker.EXIT_DISK_FULL,
      result: NO_SPACE,
      says: "the volume's backup ran out of scratch space",
      records: [["manual", "failed", 0]],
    },
    {
      how: "the archive is gone",
      exit: 0,
      result: undefined,
      archive: null,
      says: " is missing from storage.",
      records: [["manual", "failed", 0]],
    },
    {
      how: "the store has a bug",
      exit: 0,
      result: undefined,
      put: Effect.die("a bug"),
      says: "a bug",
      records: [["manual", "failed", 0]],
    },
  ] satisfies ReadonlyArray<{
    how: string;
    pack?: boolean;
    exit: number;
    result: AllocoWorker.Result | undefined;
    archive?: null;
    put?: Effect.Effect<never>;
    says: string;
    records: ReadonlyArray<ReadonlyArray<unknown>>;
  }>)("ends failed where $how: servers run, nothing is held, one alert", (failure) =>
    onNode(function* (scene, _backups, runner) {
      const { script } = scene;
      const game = yield* server(scene, "paper", "game");
      if ("pack" in failure) {
        yield* Ref.set(script.copyResult, { status: "ok", snapshotted: true });
        yield* Ref.set(script.packExit, failure.exit);
        yield* Ref.set(script.packResult, failure.result);
      } else {
        yield* Ref.set(script.copyExit, failure.exit);
        yield* Ref.set(script.copyResult, failure.result);
      }
      if ("archive" in failure) yield* Ref.set(script.archive, undefined);
      if ("put" in failure) yield* Ref.set(script.beforePut, failure.put);
      const failed = yield* ends(backUp(scene), "failed", failure.says);
      yield* expectValue(statesOf([game]), ["running"]);
      yield* expectValue(backupRows, failure.records);
      yield* nothingHeld(scene);
      const retry = yield* Effect.flip(runner.recover(scene.admin, failed.id, "retry"));
      assert.strictEqual(retry._tag, "OperationNotRecoverable");

      // Failing again is the same alert, and the next stored backup ends it.
      const alerts = TestAccess.select`
        SELECT kind, subject, occurrences, resolved_at IS NOT NULL, detail_json ->> '$.operation'
        FROM alert
      `;
      const raised = ["backup_failed", `volume:${scene.volume.id}`];
      yield* expectValue(alerts, [[...raised, 1, 0, failed.id]]);
      const again = yield* backUp(scene, "scheduled");
      yield* expectValue(alerts, [[...raised, 2, 0, again.id]]);
      yield* Ref.set(script.copyExit, 0);
      yield* Ref.set(script.copyResult, undefined);
      yield* Ref.set(script.archive, VOLUME_ARCHIVE);
      yield* Ref.set(script.beforePut, Effect.void);
      yield* ends(backUp(scene), "done");
      yield* expectValue(alerts, [[...raised, 2, 1, again.id]]);
    }),
  );

  it.effect("copies nothing where the disk or the volume's walk has no room for it", () =>
    onNode(function* (scene) {
      const host = yield* FakeHostControl;
      const { directory } = yield* present(scene.volume.allocation ?? undefined);
      yield* setFree(scene.volumesDir, 0);
      yield* ends(backUp(scene, "scheduled"), "failed", "Not enough disk space for this backup");
      yield* setFree(scene.volumesDir, 100 * MiB);
      yield* host.setUsage(directory, {
        bytesUsed: 4096,
        inodesUsed: 2_000_000,
        unmeasured: { reason: "entries", path: "world" },
      });
      yield* ends(
        backUp(scene, "scheduled"),
        "failed",
        "more than 2,000,000 files and folders. Remove some",
      );
      const copies = yield* workersOf("backup");
      assert.lengthOf(copies, 0);

      // The node's backups on a disk of their own, which filled while the copy ran.
      yield* host.setUsage(directory, { bytesUsed: 4096, inodesUsed: 2 });
      yield* setFree(scene.backupsDir, 100 * MiB);
      yield* aroundStep(scene, "store", (run) =>
        Effect.andThen(
          setFree(scene.backupsDir, 0).pipe(Effect.provideService(FakeHostControl, host)),
          run,
        ),
      );
      yield* ends(backUp(scene), "failed", "Not enough disk space for this backup");
      const stored = yield* Effect.promise(() =>
        NodeFSP.readdir(scene.backupsDir, { recursive: true }),
      );
      assert.deepStrictEqual(stored, []);
      yield* nothingHeld(scene);
    }),
  );

  it.effect("holds a copy to the room it reserved, which no other operation can take", () =>
    onNode(function* (scene) {
      const host = yield* FakeHostControl;
      const room = yield* DiskRoom;
      const { directory } = yield* present(scene.volume.allocation ?? undefined);
      yield* host.addFile(`${directory}/world.dat`, new Uint8Array(6 * MiB));
      yield* setFree(scene.volumesDir, 10 * MiB);
      const other = [{ path: scratchRootOf(scene.volumesDir), bytes: 6 * MiB }];
      const seen = yield* Ref.make<ReadonlyArray<unknown>>([]);
      yield* Ref.set(scene.script.duringCopy, (job) =>
        Effect.all(
          [Effect.succeed(job), Effect.flip(room.check("another backup", other)), room.room],
          {
            concurrency: 1,
          },
        ).pipe(
          Effect.flatMap((all) => Ref.set(seen, all)),
          Effect.orDie,
        ),
      );
      yield* ends(backUp(scene), "done");
      const [job, refused, left] = yield* Ref.get(seen);
      const claimed = Predicate.hasProperty(job, "maxBytes") ? Number(job.maxBytes) : 0;
      // What zstd can grow the tar to, and part of the room left for what servers add.
      assert.isAbove(claimed, zstdBound(6 * MiB) + MiB);
      assert.include(refused, { _tag: "NoDiskRoom", heldBytes: claimed });
      assert.strictEqual(left, 10 * MiB - claimed);
    }),
  );

  it.effect.each([
    { where: "it fits beside the archive", free: 20, snapshots: true },
    { where: "only the archive fits", free: 10, snapshots: false },
  ])("takes a snapshot first ($snapshots) where $where", ({ free, snapshots }) =>
    onNode(function* (scene) {
      const host = yield* FakeHostControl;
      const { directory } = yield* present(scene.volume.allocation ?? undefined);
      yield* host.addFile(`${directory}/world.dat`, new Uint8Array(6 * MiB));
      yield* setFree(scene.volumesDir, free * MiB);
      const jobs = yield* copyJobs(scene);
      yield* ends(backUp(scene), "done");
      const [job] = yield* Ref.get(jobs);
      assert.include(job, { snapshot: snapshots ? "/out/snapshot" : null });
    }),
  );

  it.effect.each([
    { disk: "cannot clone files", clones: false, freeMiB: 1024, says: "The server would freeze" },
    { disk: "has no room for a snapshot", clones: true, freeMiB: 400, says: "Free up space" },
  ])("pauses no server for a large copy where the disk $disk", ({ clones, freeMiB, says }) =>
    onNode(function* (scene) {
      const host = yield* FakeHostControl;
      const control = yield* FakeEngineControl;
      const game = yield* server(scene, "paper", "game");
      const { directory } = yield* present(scene.volume.allocation ?? undefined);
      yield* host.setClones(scene.volumesDir, clones);
      yield* setFree(scene.volumesDir, freeMiB * MiB);
      yield* host.addFile(`${directory}/world.dat`, new Uint8Array(300 * MiB));
      yield* ends(backUp(scene), "failed", says);
      const calls = yield* control.calls;
      assert.notInclude(calls, "pause container");
      // With no server paused for it, a copy may take as long as it needs.
      yield* TestLifecycle.stopNow(scene.admin, game);
      yield* Ref.set(scene.script.duringCopy, () => TestClock.adjust("10 minutes"));
      yield* ends(backUp(scene), "done");
    }),
  );

  it.effect("works on no engine volume that was lost, and never makes it again", () =>
    onNode(function* (scene) {
      const record = yield* takeBackup(scene);
      const engine = yield* Engine;
      const [found] = yield* engine.listVolumes({ [Label.volume]: scene.volume.id });
      const { name } = yield* present(found);
      yield* engine.removeVolume(name);
      const lost = "is lost; it is never recreated empty";
      for (const attempt of [
        backUp(scene),
        backUp(scene, "scheduled"),
        restore(scene, record.id, { keepStopped: false }),
      ]) {
        yield* ends(attempt, "failed", lost);
      }
      const started = yield* Effect.flip(server(scene, "paper", "game"));
      assert.include(started.message, lost);
      const copies = yield* workersOf("backup");
      assert.lengthOf(copies, 1, "only the one before");
      yield* refuses(engine.inspectVolume(name), { _tag: "EngineNotFound" });
    }),
  );

  it.effect("copies and restores beside no container that is not the server's own", () =>
    onNode(function* (scene) {
      const unit = yield* server(scene, "paper", "game");
      const record = yield* takeBackup(scene);
      const engine = yield* Engine;
      const control = yield* FakeEngineControl;
      const { directory } = yield* present(scene.volume.allocation ?? undefined);
      const own = yield* TestLifecycle.containerOf(unit);
      // Under the server's own labels, and the name alloco gives it.
      const name = objectName(engine.installation, unit);
      const duplicate = yield* engine.createContainer({
        name,
        kind: "server",
        image: IMAGE,
        labels: { [Label.unit]: unit },
        resources: { cpuMillis: 100, memoryBytes: 64 * MiB },
        user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
        network: { mode: "none" },
        mounts: [{ type: "folder", source: directory, target: "/data" }],
      });
      yield* engine.startContainer(duplicate);
      const before = yield* workersOf("backup");
      for (const attempt of [backUp(scene), restore(scene, record.id)]) {
        yield* ends(attempt, "failed", name);
      }
      const after = yield* workersOf("backup");
      assert.lengthOf(after, before.length);
      const still = yield* engine.inspectContainer(duplicate);
      assert.isTrue(still.state.running, "alloco never stops what it does not own");
      yield* expectValue(TestLifecycle.containerOf(unit), own);

      // One that starts to write while the copy reads, under no label of alloco's.
      yield* engine.removeContainer(duplicate, { force: true });
      yield* Ref.set(scene.script.duringCopy, () =>
        control
          .plantForeignContainer(
            "intruder",
            {},
            { mounts: [{ type: "folder", source: directory, target: "/data" }] },
          )
          .pipe(Effect.asVoid),
      );
      yield* ends(backUp(scene), "failed", "intruder");
    }),
  );

  it.effect("keeps a writer paused through every pass of the node during the copy (B17)", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const watcher = yield* EngineWatcher;
      const app = yield* server(scene, "web", "app");
      const context = yield* Effect.context<FakeEngineControl | Engine>();
      const seen = yield* Ref.make<ReadonlyArray<string>>([]);
      const look = Effect.flatMap(statesOf([app]), (states) =>
        Ref.update(seen, (all) => [...all, ...states]),
      ).pipe(Effect.provideContext(context));
      const passes = [
        supervisor.reconcile(app),
        Effect.orDie(supervisor.boot),
        supervisor.wake(app),
        Effect.andThen(TestClock.adjust("15 seconds"), watcher.reconcile),
      ];
      yield* Ref.set(scene.script.duringCopy, () =>
        Effect.forEach(passes, (pass) => Effect.andThen(pass, look), {
          concurrency: 1,
          discard: true,
        }),
      );
      yield* ends(backUp(scene), "done");
      yield* expectValue(Ref.get(seen), Arr.replicate("paused", passes.length));
      yield* expectValue(statesOf([app]), ["running"]);
    }),
  );

  it.effect("never ends a backup done while a writer it paused stays paused", () =>
    onNode(function* (scene) {
      const app = yield* server(scene, "web", "app");
      const control = yield* FakeEngineControl;
      yield* control.failNext("unpause container", 2);
      const failed = yield* ends(backUp(scene), "failed");
      // The step's cleanup put it back, and has nothing left to put back.
      yield* expectValue(statesOf([app]), ["running"]);
      yield* expectValue(
        TestAccess.select`SELECT writer_states_json FROM operation_step WHERE operation_id = ${failed.id}`,
        [["[]"], ["[]"]],
      );
    }),
  );

  it.effect("lets go of the volume and its servers once copied, whatever becomes of them", () =>
    onNode(function* (scene, backups, runner) {
      const game = yield* server(scene, "paper", "game");
      const control = yield* FakeEngineControl;
      const supervisor = yield* UnitReconciler;
      const uploading = yield* holdStep(scene, "store");
      const logs = yield* control.pauseNext("logs");
      const { operationId } = yield* backups.backup(scene.admin, scene.volume.id);
      yield* Deferred.await(logs.reached);
      yield* expectValue(statesOf([game]), ["running"], "it runs before the copy's log is read");
      const stop = supervisor.stop(scene.admin, game);
      yield* expectValue(TestAccess.refusal(stop), "OperationBusy");
      yield* Deferred.succeed(logs.release, undefined);
      yield* uploading.reached;
      const locks = TestAccess.select`SELECT resource_key FROM operation_lock`;
      yield* expectValue(locks, []);
      yield* stop;
      yield* expectValue(statesOf([game]), ["exited"]);
      const volume = yield* addVolume(scene, "gone");
      const other = yield* backups.backup(scene.admin, volume);
      yield* locks.pipe(
        Effect.tap(() => Effect.yieldNow),
        Effect.repeat({ until: Arr.isReadonlyArrayEmpty }),
      );
      yield* Effect.flatMap(Volumes.Volumes, (volumes) =>
        volumes.delete(scene.admin, volume, { deleteBackups: false }),
      );
      yield* uploading.release;
      yield* ends(runner.awaitOperation(operationId), "done");
      yield* ends(runner.awaitOperation(other.operationId), "done");
      const [record] = yield* recordsOf(scene);
      assert.deepInclude(record, {
        volume: { id: volume, name: "gone" },
        state: "done",
      });
    }),
  );

  it.effect("has a game save before a backup pauses it, and before a restore stops it", () =>
    onNode(function* (scene) {
      const { game, container } = yield* savingGame(scene);
      yield* Ref.set(scene.script.watched, [game]);
      const obeying = Effect.andThen(
        TestLifecycle.consoleAttached(game),
        TestLifecycle.obeys(container, { saves: true, exits: true }),
      );
      const answering = yield* obeying;
      const record = yield* takeBackup(scene);
      assert.isFalse(record.saveUnconfirmed);
      yield* expectValue(TestLifecycle.stdinOf(container), "save alloco\n");
      yield* expectValue(Ref.get(scene.script.seen), ["paused"]);
      yield* Fiber.interrupt(answering);
      yield* obeying;
      yield* ends(restore(scene, record.id, { keepStopped: false }), "done");
      yield* expectValue(TestLifecycle.stdinOf(container), "save alloco\nsave alloco\nexit\n");
      const control = yield* FakeEngineControl;
      const calls = yield* control.calls;
      assert.notInclude(calls, "stop container", "it exited by itself");
      yield* expectValue(statesOf([game]), ["running"]);
    }),
  );

  it.effect.each([
    { why: "it never confirms", yaml: undefined, says: "paper did not confirm that it saved" },
    {
      why: "it is still starting",
      yaml: TestLifecycle.GRACEFUL_RECIPE.replace(
        "volumes:\n",
        'readiness: { type: console, doneLine: "Done (" }\nvolumes:\n',
      ),
      says: "paper was still starting",
    },
    {
      why: "its recipe can no longer be read",
      yaml: "no longer: a recipe",
      says: "recipe of paper",
    },
  ])("copies what is on disk, and says the save is unconfirmed, where $why", ({ yaml, says }) =>
    onNode(function* (scene) {
      const recipeRevision = yield* TestLifecycle.recipeRevision(yaml);
      const game = yield* server(scene, "paper", "game", { recipeRevision });
      yield* TestLifecycle.started(game);
      if (yaml !== "no longer: a recipe") yield* TestLifecycle.consoleAttached(game);
      const backing = yield* Effect.forkChild(backUp(scene));
      const operation = yield* ends(passing(scene, backing), "done");
      assert.include(operation.steps[0]?.checkpoint.note, says);
      const record = yield* firstRecord(scene);
      assert.isTrue(record.saveUnconfirmed);
      yield* expectValue(statesOf([game]), ["running"]);
    }),
  );

  it.effect("fails when it cannot tell how a server saves, and pauses nothing", () =>
    onNode(function* (scene) {
      yield* savingGame(scene);
      const control = yield* FakeEngineControl;
      yield* write`UPDATE unit SET applied_spec_id = NULL`;
      yield* ends(backUp(scene), "failed", "Could not read how the server saves");
      const calls = yield* control.calls;
      assert.notInclude(calls, "pause container");
    }),
  );

  it.effect("leaves a server paused that someone else paused, its save unconfirmed", () =>
    onNode(function* (scene) {
      const { game, container } = yield* savingGame(scene);
      const engine = yield* Engine;
      const context = yield* Effect.context<FakeEngineControl | Engine>();
      const after = yield* Ref.make<ReadonlyArray<string>>([]);
      // Outside an operation, the reconciler would resume it at once.
      yield* aroundStep(scene, "copy", (run) =>
        Effect.orDie(engine.pauseContainer(container)).pipe(
          Effect.andThen(run),
          Effect.andThen(Effect.flatMap(statesOf([game]), (states) => Ref.set(after, states))),
          Effect.provideContext(context),
        ),
      );
      const record = yield* takeBackup(scene);
      assert.isTrue(record.saveUnconfirmed);
      yield* expectValue(Ref.get(after), ["paused"]);
    }),
  );

  it.effect.each(["during the copy", "during the save"] as const)(
    "copies again after a host reboot %s, and does not call that save confirmed",
    (when) =>
      onNode(function* (scene) {
        const { container } = yield* savingGame(scene);
        const engine = yield* Engine;
        const control = yield* FakeEngineControl;
        const copying = yield* holdCopy(scene, Effect.void);
        const saving = TestLifecycle.toldOnStdin(container, "save alloco\n").pipe(
          Effect.provideService(FakeEngineControl, control),
        );
        yield* dyingAt(
          scene,
          when === "during the copy" ? Deferred.await(copying) : saving,
          Effect.orDie(engine.killContainer(container)),
        );
        const backing = yield* Effect.forkChild(backUp(scene));
        const operation = yield* ends(passing(scene, backing), "done");
        assert.include(operation.steps[0]?.checkpoint.note, "paper");
        const record = yield* firstRecord(scene);
        assert.isTrue(record.saveUnconfirmed);
      }),
  );

  it.effect("never prunes the last backup a server confirmed its save for", () =>
    onNode(function* (scene) {
      yield* retainOne(scene);
      const { container } = yield* savingGame(scene);
      const scheduled = Effect.fn("scheduled")(function* (saves: boolean, trusted: boolean) {
        yield* TestClock.adjust("1 hour");
        const { length: from } = yield* TestLifecycle.stdinOf(container);
        const backing = yield* Effect.forkChild(backUp(scene, "scheduled"));
        yield* TestLifecycle.toldOnStdin(container, "save alloco\n", from);
        // The console's files are written in real time: only a save that never comes may time out.
        if (saves) yield* TestLifecycle.print(container, "Saved to world\n");
        yield* ends(saves ? Fiber.join(backing) : passing(scene, backing), "done");
        const records = yield* recordsOf(scene);
        assert.strictEqual(records[0]?.saveUnconfirmed, !trusted);
        return Arr.map(records, ({ id }) => id);
      });
      const [confirmed] = yield* scheduled(true, true);
      yield* scheduled(false, false);
      const kept = yield* scheduled(false, false);
      assert.lengthOf(kept, 2, "the policy keeps one: saves that never succeed add one more");
      assert.include(kept, confirmed);
      const unsure = yield* scheduled(true, false);
      assert.include(unsure, confirmed, "the answer may be for the save that hung before it");
      const after = yield* scheduled(true, true);
      assert.lengthOf(after, 1, "a newer confirmed one takes its place");
    }),
  );

  it.effect("resumes a server as its copy's 20 seconds end, not once the worker is gone", () =>
    onNode(function* (scene) {
      const game = yield* server(scene, "paper", "game");
      const control = yield* FakeEngineControl;
      const copying = yield* holdCopy(scene);
      const backing = yield* Effect.forkChild(backUp(scene));
      yield* Deferred.await(copying);
      const created = yield* control.created;
      const worker = yield* present(created.at(-1));
      yield* control.ignoreStopSignal(worker.id);
      yield* settle;
      yield* TestClock.adjust("19 seconds");
      yield* expectValue(statesOf([game]), ["paused"]);
      yield* TestClock.adjust("1 second");
      yield* settle;
      yield* expectValue(statesOf([game]), ["running"]);
      yield* TestClock.adjust("10 seconds");
      yield* ends(Fiber.join(backing), "failed", "took too long");
    }),
  );

  it.effect.each([
    { how: "as its copy's time ends", resumes: TestClock.adjust("20 seconds") },
    { how: "as alloco starts again", resumes: VolumeMounters.thawInterrupted },
  ])("resumes a server $how while the engine is offline", ({ resumes }) =>
    onNode(function* (scene) {
      const game = yield* server(scene, "paper", "game");
      const control = yield* FakeEngineControl;
      const copying = yield* holdCopy(scene);
      yield* Effect.forkChild(backUp(scene));
      yield* Deferred.await(copying);
      yield* settle;
      yield* expectValue(statesOf([game]), ["paused"]);
      yield* control.disconnect;
      yield* resumes;
      yield* settle;
      yield* control.reconnect;
      yield* expectValue(statesOf([game]), ["running"]);
    }),
  );

  it.effect("resumes a server left paused past its copy's time as alloco starts again", () =>
    onNode(function* (scene) {
      const engine = yield* Engine;
      const control = yield* FakeEngineControl;
      const failpoints = yield* FailpointsControl;
      const web = yield* server(scene, "web", "app");
      const servers = [yield* server(scene, "paper", "game"), web];
      const late = yield* TestLifecycle.containerOf(web);
      yield* control.freezeLate(late);
      yield* Effect.forkChild(backUp(scene));
      yield* settle;
      yield* failpoints.arm("sqliteFull", Number.POSITIVE_INFINITY);
      yield* TestClock.adjust("20 seconds");
      yield* settle;
      const freezer = yield* engine.freezerOf(late);
      const freezing = yield* Effect.forkChild(engine.freeze(freezer));
      yield* settle;
      yield* Fiber.interrupt(freezing);
      yield* TestClock.adjust("10 minutes");
      yield* expectValue(statesOf(servers), ["running", "paused"]);
      yield* VolumeMounters.thawInterrupted;
      yield* expectValue(statesOf(servers), ["running", "running"]);
    }),
  );

  it.effect("copies two volumes at once at most, counting a server not yet resumed", () =>
    onNode(function* (scene, backups, runner) {
      const control = yield* FakeEngineControl;
      const volumes = [
        scene.volume.id,
        yield* addVolume(scene, "nether"),
        yield* addVolume(scene, "end"),
      ];
      const games = yield* Effect.forEach(
        volumes,
        (volume, index) => server(scene, `game${index}`, "game", { volume }),
        { concurrency: 1 },
      );
      const resuming = yield* control.pauseNext("unpause container");
      const end = yield* Deferred.make<void>();
      const copies = yield* Ref.make(0);
      yield* Ref.set(scene.script.duringCopy, () =>
        Effect.flatMap(
          Ref.updateAndGet(copies, (count) => count + 1),
          (copy) => (copy === 1 ? Effect.void : Deferred.await(end)),
        ),
      );
      const taken = yield* Effect.forEach(
        volumes,
        (volume) => backups.backup(scene.admin, volume),
        { concurrency: 1 },
      );
      yield* Deferred.await(resuming.reached);
      yield* settle;
      const states = yield* statesOf(games);
      const paused = Arr.filter(states, (state) => state === "paused");
      assert.lengthOf(paused, 2, "one still paused after its copy, one copying");
      yield* Deferred.succeed(resuming.release, undefined);
      yield* ends(
        Effect.raceAll(Arr.map(taken, ({ operationId }) => runner.awaitOperation(operationId))),
        "done",
      );
      yield* Deferred.succeed(end, undefined);
      for (const { operationId } of taken) {
        yield* ends(runner.awaitOperation(operationId), "done");
      }
      yield* expectValue(statesOf(games), ["running", "running", "running"]);
    }),
  );

  it.effect("copies a volume while others wait for their servers to save", () =>
    onNode(function* (scene) {
      const quiet = yield* addVolume(scene, "quiet");
      const saving = yield* Effect.forEach(
        ["nether", "end"],
        Effect.fnUntraced(function* (name) {
          const volume = yield* addVolume(scene, name);
          const { container } = yield* savingGame(scene, { name, volume });
          const backing = yield* Effect.forkChild(backUp(scene, "manual", volume));
          yield* TestLifecycle.toldOnStdin(container, "save alloco\n");
          return backing;
        }),
        { concurrency: 1 },
      );
      yield* ends(backUp(scene, "manual", quiet), "done");
      for (const backing of saving) yield* ends(passing(scene, backing), "done");
    }),
  );

  it.effect("locks the servers of two volumes at most, however many are due", () =>
    onNode(function* (scene, _backups, runner) {
      yield* retainOne(scene);
      const others = yield* Effect.forEach(
        ["two", "three", "four"],
        (name) => addVolume(scene, name),
        { concurrency: 1 },
      );
      const volumes = [scene.volume.id, ...others];
      yield* write`UPDATE volume SET backup_policy_id = (SELECT id FROM backup_policy)`;
      for (const volume of volumes) yield* server(scene, volume, "game", { volume });
      const { tickOnce } = yield* Effect.provide(
        Effect.service(BackupScheduler.BackupScheduler),
        BackupScheduler.layer(),
      );
      const locked = TestAccess.select`
        SELECT count(*) FROM operation_lock WHERE resource_key LIKE 'unit:%'
      `;
      const running = TestAccess.select`SELECT id FROM operation WHERE state = 'running'`;
      const submitted: Array<string> = [];
      for (let pass = 0; pass < 2; pass += 1) {
        const end = yield* Deferred.make<void>();
        yield* Ref.set(scene.script.duringCopy, () => Deferred.await(end));
        const due = yield* tickOnce;
        submitted.push(...due);
        yield* settle;
        yield* expectValue(tickOnce, []);
        yield* expectValue(locked, [[2]]);
        const operations = yield* running;
        yield* Deferred.succeed(end, undefined);
        for (const [id] of operations) {
          yield* ends(runner.awaitOperation(Ids.OperationId.make(String(id))), "done");
        }
      }
      assert.sameMembers(submitted, volumes);
      yield* expectValue(tickOnce, []);
    }),
  );

  it.effect("submits no scheduled backup of a volume whose server starts", () =>
    onNode(function* (scene, backups) {
      const locks = yield* VolumeStartLocks;
      const started = yield* Deferred.make<void>();
      const starting = yield* Effect.forkChild(
        locks.withVolumes([scene.volume.id], Deferred.await(started)),
      );
      yield* settle;
      const submitting = yield* Effect.forkChild(Effect.flip(backups.scheduled(scene.volume.id)));
      yield* settle;
      const ended = submitting.pollUnsafe();
      yield* Deferred.succeed(started, undefined);
      yield* Fiber.join(starting);
      assert.isDefined(ended, "it answered while the start held the volume");
      const busy = yield* Fiber.join(submitting);
      assert.strictEqual(busy._tag, "OperationBusy");

      yield* server(scene, "paper", "game");
      yield* write`UPDATE run SET ready_at = NULL, ready_by = 1000000000000000`;
      const refused = yield* Effect.flip(backups.scheduled(scene.volume.id));
      assert.include(refused.message, "still starting");
      yield* ends(backUp(scene), "done");
      yield* write`UPDATE run SET ready_at = 1`;
      yield* ends(ran(backups.scheduled(scene.volume.id)), "done");
    }),
  );
});
