import * as NodeFSP from "node:fs/promises";

import { Access, Ids, Retention } from "@alloco/contract";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { archive, entry } from "@alloco/runtime/engine/TestTar.ts";
import { isPrepared } from "@alloco/runtime/engine/VolumePresence.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import { zstdBound } from "@alloco/worker/Codecs.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { Organisations } from "#access/OrganisationService.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Integrations } from "#catalog/IntegrationService.ts";
import { Projects } from "#catalog/ProjectService.ts";
import { Units } from "#catalog/UnitService.ts";
import { DiskRoom, reserveOf } from "#storage/DiskRoom.ts";
import * as VolumeMounts from "#storage/VolumeMounts.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import * as Volumes from "#storage/VolumeService.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { expectValue } from "#units/TestLifecycle.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import { BackupPolicies } from "./BackupPolicies.ts";
import { pinBeforeRestore } from "./BackupRecords.ts";
import * as BackupScratch from "./BackupScratch.ts";
import { Backups } from "./BackupService.ts";
import * as BackupStepStates from "./BackupStepStates.ts";
import { BackupStoreError } from "./store/BackupStoreErrors.ts";
import * as TestS3 from "./store/TestS3.ts";
import {
  encodeDestination,
  heldUpload,
  excludedBy,
  exists,
  firstRecord,
  takeBackup,
  includeManagedFiles,
  keyOf,
  managedEula,
  MiB,
  onNode,
  present,
  ran,
  recordsOf,
  refusedByStore,
  retainOne,
  type Scene,
  server,
  statesOf,
  VOLUME_ARCHIVE,
  workerJobs,
  write,
  keepIn,
} from "./TestBackups.ts";

layer(TestStore.platform, { buildPerTest: true })("Backups", (it) => {
  it.effect("exports a copy for download, quiescing writers and leaving managed files out", () =>
    onNode(function* (scene, backups) {
      const writer = yield* server(scene, "paper", "game");
      yield* managedEula(writer);
      // Even a volume whose backups keep managed files exports without them.
      yield* includeManagedFiles(scene, true);
      const taken = yield* backups.backup(scene.admin, scene.volume.id, "export");
      const exported = yield* ran(Effect.succeed(taken));
      assert.strictEqual(exported.state, "done", exported.error ?? "");
      yield* expectValue(statesOf([writer]), ["running"]);
      yield* expectValue(excludedBy("backup"), [["eula.txt"]]);
      const [record] = yield* recordsOf(scene);
      const now = yield* Clock.currentTimeMillis;
      assert.deepInclude(record, {
        id: taken.backupId,
        kind: "export",
        state: "done",
        format: "tar.zst",
        includesManagedFiles: false,
        saveUnconfirmed: false,
      });
      assert.strictEqual(
        record?.expiresAt?.epochMilliseconds,
        now + Retention.EXPORT_KEPT_HOURS * 60 * 60 * 1000,
      );
      const download = yield* backups.download(scene.admin, taken.backupId);
      assert.strictEqual(download.format, "tar.zst");
      const chunks = yield* Stream.runCollect(download.bytes);
      assert.deepStrictEqual(Buffer.concat(chunks), Buffer.from(VOLUME_ARCHIVE));
      const history =
        yield* TestAccess.select`SELECT verb FROM history_entry WHERE verb LIKE 'volume.%'`;
      assert.deepStrictEqual(history, [["volume.export"]]);
    }),
  );

  it.effect("keeps a volume's latest export, past the manual limit, until it expires", () =>
    onNode(function* (scene, backups) {
      yield* write(
        Effect.flatMap(
          WriteSql,
          (sql) =>
            sql`
                WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${Retention.MANUAL_BACKUPS_MAX})
                INSERT INTO backup (id, project_id, volume_id, volume_name, destination_json, kind,
                  format, object_key, state, size_bytes, sha256, created_at, finished_at)
                SELECT 'bak_manual' || i, ${scene.project.id}, ${scene.volume.id}, 'world',
                  '{"kind":"local"}', 'manual', 'tar.zst', 'manual' || i, 'done', 1, 'aa', 0, 0
                FROM n
              `,
        ),
      );
      const first = yield* backups.backup(scene.admin, scene.volume.id, "export");
      const earlier = yield* ran(Effect.succeed(first));
      assert.strictEqual(earlier.state, "done", earlier.error ?? "");
      const second = yield* backups.backup(scene.admin, scene.volume.id, "export");
      const latest = yield* ran(Effect.succeed(second));
      assert.strictEqual(latest.state, "done");
      const exportsOf = TestAccess.select`SELECT id FROM backup WHERE kind = 'export' ORDER BY id`;
      yield* backups.settle;
      yield* expectValue(exportsOf, [[second.backupId]], "the newer one replaces it");
      yield* TestClock.adjust(`${Retention.EXPORT_KEPT_HOURS} hours`);
      yield* backups.settle;
      yield* expectValue(exportsOf, [], "it expires");
    }),
  );

  it.effect("refuses a backup or export of a volume no server has used", () =>
    onNode(function* (scene, backups) {
      const volumes = yield* Volumes.Volumes;
      const fresh = yield* volumes.create(scene.admin, scene.project.id, {
        name: "fresh",
        capBytes: 64 * MiB,
        ownerUid: 1000,
        ownerGid: 1000,
      });
      for (const kind of ["manual", "export"] as const) {
        const refused = yield* Effect.flip(backups.backup(scene.admin, fresh.id, kind));
        assert.deepInclude(refused, { _tag: "Conflict", code: "backup_unavailable" });
      }
    }),
  );

  it.effect("never deletes a restore's source from under it, whichever comes first", () =>
    onNode(function* (scene, backups, operationRunner) {
      yield* retainOne(scene);

      const source = yield* takeBackup(scene, "scheduled");
      yield* TestClock.adjust("1 hour");

      // A restore admitted first pins its source: neither a prune of the source volume nor a
      // person deletes it. It restores into another volume, so the source's schedule runs on.
      const volumes = yield* Volumes.Volumes;
      const copy = yield* volumes.create(scene.admin, scene.project.id, {
        name: "world-copy",
        capBytes: 64 * MiB,
        ownerUid: 1000,
        ownerGid: 1000,
      });
      const replacing = yield* Deferred.make<void>();
      const letReplace = yield* Deferred.make<void>();
      yield* Ref.set(scene.script.aroundRun, (tag, run) =>
        tag === BackupStepStates.STEPS.replace
          ? Deferred.succeed(replacing, undefined).pipe(
              Effect.andThen(Deferred.await(letReplace)),
              Effect.andThen(run),
            )
          : run,
      );
      const restoration = yield* backups.restore(scene.admin, source.id, {
        keepStopped: true,
        volumeId: copy.id,
      });
      yield* Deferred.await(replacing);
      assert.strictEqual((yield* ran(backups.scheduled(scene.volume.id))).state, "done");
      const refused = yield* Effect.flip(backups.delete(scene.admin, source.id));
      assert.include(refused, { _tag: "Conflict", code: "backup_in_use" });
      // Below every check made before it, the store refuses the source a state change too.
      yield* refusedByStore(
        WriteSql.use((sql) => sql`UPDATE backup SET state = 'deleting' WHERE id = ${source.id}`),
        "a restore still reads this backup",
      );
      yield* Deferred.succeed(letReplace, undefined);
      const restored = yield* operationRunner.awaitOperation(restoration);
      assert.strictEqual(restored.state, "done", restored.error ?? "");
      const kept = yield* recordsOf(scene);
      assert.isTrue(kept.some((record) => record.id === source.id && record.state === "done"));

      // A deletion claimed first refuses the restore before it stops anything.
      yield* Ref.set(scene.script.aroundRun, (_tag, run) => run);
      const removing = yield* Deferred.make<void>();
      const letRemove = yield* Deferred.make<void>();
      yield* Ref.set(scene.script.aroundRemove, (_key, remove) =>
        Deferred.succeed(removing, undefined).pipe(
          Effect.andThen(Deferred.await(letRemove)),
          Effect.andThen(remove),
        ),
      );
      const deleting = yield* Effect.forkChild(backups.delete(scene.admin, source.id));
      yield* Deferred.await(removing);
      const late = yield* Effect.flip(
        backups.restore(scene.admin, source.id, { keepStopped: true }),
      );
      assert.include(late, { _tag: "Conflict", code: "restore_refused" });
      // And no restore reading it is written, however it was let through.
      yield* refusedByStore(
        WriteSql.use(
          (sql) => sql`
              INSERT INTO operation
                (id, kind, actor, state, scope, volume_id, source_backup_id, input_json,
                  created_at)
              SELECT 'op_0000000000000000000000late', kind, actor, 'running', scope, volume_id,
                source_backup_id, input_json, created_at
              FROM operation WHERE id = ${restoration}
            `,
        ),
        "only a finished backup is restored",
      );
      yield* Deferred.succeed(letRemove, undefined);
      yield* Fiber.join(deleting);
      const left = yield* recordsOf(scene);
      assert.isFalse(left.some((record) => record.id === source.id));
    }),
  );

  it.effect(
    "reports a run by its own backup and lets a sweep finish a deletion whose reply was lost",
    () =>
      onNode(function* (scene, backups) {
        yield* retainOne(scene);
        const source = yield* takeBackup(scene, "scheduled");
        const archive = `${scene.backupsDir}/${yield* keyOf(source.id)}`;
        yield* TestClock.adjust("1 hour");
        yield* Ref.set(scene.script.aroundRemove, (key, remove) =>
          remove.pipe(
            Effect.andThen(
              BackupStoreError.make({
                operation: "delete",
                key,
                detail: "reply lost after delete",
              }),
            ),
          ),
        );
        const pruned = yield* ran(backups.scheduled(scene.volume.id));
        assert.strictEqual(pruned.state, "done", "its own backup is done");
        yield* expectValue(exists(archive), false);
        const records = yield* recordsOf(scene);
        assert.isFalse(
          records.some((record) => record.id === source.id && record.state === "done"),
        );
        assert.isTrue(records.some((record) => record.id === source.id));
        yield* Ref.set(scene.script.aroundRemove, (_key, remove) => remove);
        yield* expectValue(backups.settle, [source.id]);
        const settled = yield* recordsOf(scene);
        assert.isFalse(settled.some((record) => record.id === source.id));
        yield* expectValue(backups.settle, []);
      }),
  );

  it.effect("keeps the most recently captured backup after the wall clock moves backwards", () =>
    onNode(function* (scene, backups) {
      yield* retainOne(scene);
      yield* TestClock.setTime(60 * 60 * 1000);
      const first = yield* takeBackup(scene, "scheduled");
      yield* TestClock.setTime(30 * 60 * 1000);
      yield* Ref.set(scene.script.archive, archive(entry({ name: "./", type: "directory" })));
      assert.strictEqual((yield* ran(backups.scheduled(scene.volume.id))).state, "done");
      const [kept] = yield* recordsOf(scene);
      assert.isDefined(kept);
      assert.notStrictEqual(kept?.sha256, first.sha256);
    }),
  );

  it.effect("keeps the latest capture when two prunes remove the same old object", () =>
    onNode(function* (scene, backups, operationRunner) {
      yield* retainOne(scene);

      const old = yield* takeBackup(scene, "scheduled");
      const oldKey = yield* keyOf(old.id);
      yield* TestClock.adjust("1 hour");
      const firstRemoving = yield* Deferred.make<void>();
      const letRemove = yield* Deferred.make<void>();
      const attempts = yield* Ref.make(0);
      yield* Ref.set(scene.script.aroundRemove, (key, remove) =>
        key.endsWith(oldKey)
          ? Effect.flatMap(
              Ref.getAndUpdate(attempts, (n) => n + 1),
              (n) =>
                n === 0
                  ? Deferred.succeed(firstRemoving, undefined).pipe(
                      Effect.andThen(Deferred.await(letRemove)),
                      Effect.andThen(remove),
                    )
                  : remove,
            )
          : remove,
      );
      const first = yield* backups.scheduled(scene.volume.id);
      yield* Deferred.await(firstRemoving);
      yield* TestClock.adjust("1 hour");
      yield* Ref.set(scene.script.archive, archive(entry({ name: "./", type: "directory" })));
      assert.strictEqual((yield* ran(backups.scheduled(scene.volume.id))).state, "done");
      yield* Deferred.succeed(letRemove, undefined);
      assert.strictEqual((yield* operationRunner.awaitOperation(first)).state, "done");
      const records = yield* recordsOf(scene);
      assert.lengthOf(records, 1);
      assert.notStrictEqual(records[0]?.sha256, old.sha256);
      // The first prune's claim keeps the second from removing the same object again.
      yield* expectValue(Ref.get(attempts), 1);
    }),
  );

  it.effect("keeps the newest capture when an older copy's upload lands after it", () =>
    onNode(function* (scene, backups, operationRunner) {
      yield* retainOne(scene);

      const uploading = yield* Deferred.make<void>();
      const upload = yield* Deferred.make<void>();
      const held = yield* Ref.make(false);
      // Only the first backup's upload waits: the second runs whole meanwhile.
      yield* Ref.set(scene.script.aroundRun, (tag, run) =>
        tag === BackupStepStates.STEPS.store
          ? Effect.flatMap(Ref.getAndSet(held, true), (again) =>
              again
                ? run
                : Deferred.succeed(uploading, undefined).pipe(
                    Effect.andThen(Deferred.await(upload)),
                    Effect.andThen(run),
                  ),
            )
          : run,
      );
      const older = yield* backups.scheduled(scene.volume.id);
      yield* Deferred.await(uploading);
      yield* TestClock.adjust("1 hour");
      yield* Ref.set(scene.script.archive, archive(entry({ name: "./", type: "directory" })));
      const newer = yield* takeBackup(scene, "scheduled");
      yield* TestClock.adjust("1 hour");
      yield* Deferred.succeed(upload, undefined);
      assert.strictEqual((yield* operationRunner.awaitOperation(older)).state, "done");
      const records = yield* recordsOf(scene);
      assert.deepStrictEqual(
        Arr.map(records, (record) => record.id),
        [newer.id],
        "the older copy, uploaded last, is the one its policy lets go",
      );
    }),
  );

  it.effect("copies two volumes at once at most, and no upload waits for a copy", () =>
    onNode(function* (scene, backups, operationRunner) {
      const volumes = yield* Volumes.Volumes;
      const others = yield* Effect.forEach(
        ["nether", "end"],
        Effect.fnUntraced(function* (name) {
          const made = yield* volumes.create(scene.admin, scene.project.id, {
            name,
            capBytes: 64 * MiB,
            ownerUid: 1000,
            ownerGid: 1000,
          });
          yield* TestLifecycle.prepare(scene.admin, made.id);
          return made.id;
        }),
        { concurrency: 1 },
      );
      const copying = yield* Queue.unbounded<Deferred.Deferred<void>>();
      yield* Ref.set(scene.script.duringCopy, () =>
        Effect.flatMap(Deferred.make<void>(), (end) =>
          Effect.andThen(Queue.offer(copying, end), Deferred.await(end)),
        ),
      );
      const taken = yield* Effect.forEach(
        [scene.volume.id, ...others],
        (volume) => backups.backup(scene.admin, volume),
        { concurrency: 1 },
      );
      const first = yield* Queue.take(copying);
      const second = yield* Queue.take(copying);
      yield* Effect.replicateEffect(Effect.yieldNow, 200);
      assert.strictEqual(yield* Queue.size(copying), 0, "the third waits for its turn");
      yield* Deferred.succeed(first, undefined);
      const third = yield* Queue.take(copying);
      const stored = yield* Effect.raceAll(
        Arr.map(taken, ({ operationId }) => operationRunner.awaitOperation(operationId)),
      );
      assert.strictEqual(stored.state, "done", "one is stored while two others still copy");
      yield* Deferred.succeed(second, undefined);
      yield* Deferred.succeed(third, undefined);
      for (const { operationId } of taken) {
        assert.strictEqual((yield* operationRunner.awaitOperation(operationId)).state, "done");
      }
    }),
  );

  it.effect("copies a volume while others wait for their servers to save", () =>
    onNode(function* (scene, backups, operationRunner) {
      const volumes = yield* Volumes.Volumes;
      const recipeRevision = yield* TestLifecycle.recipeRevision();
      const made = yield* Effect.forEach(
        ["nether", "end", "quiet"],
        (name) =>
          volumes.create(scene.admin, scene.project.id, {
            name,
            capBytes: 64 * MiB,
            ownerUid: 1000,
            ownerGid: 1000,
          }),
        { concurrency: 1 },
      );
      const [nether, end, quiet] = made;
      if (nether === undefined || end === undefined || quiet === undefined) return;
      yield* TestLifecycle.prepare(scene.admin, quiet.id);
      const saving = yield* Effect.forEach(
        [nether, end],
        Effect.fnUntraced(function* ({ id, name }) {
          yield* TestLifecycle.prepare(scene.admin, id);
          const game = yield* server(scene, name, "game", { recipeRevision, volume: id });
          const container = yield* TestLifecycle.started(game);
          yield* TestLifecycle.consoleAttached(game);
          const { operationId } = yield* backups.backup(scene.admin, id);
          yield* TestLifecycle.toldOnStdin(container, "save alloco\n");
          return operationId;
        }),
        { concurrency: 1 },
      );
      const copied = yield* ran(backups.backup(scene.admin, quiet.id));
      assert.strictEqual(copied.state, "done", copied.error ?? "");
      yield* Effect.replicateEffect(Effect.yieldNow, 100);
      yield* TestClock.adjust("5 seconds");
      for (const operation of saving) {
        assert.strictEqual((yield* operationRunner.awaitOperation(operation)).state, "done");
      }
    }),
  );

  it.effect("serializes backup copies and restore replacement on one volume", () =>
    onNode(function* (scene, backups, operationRunner) {
      const source = yield* takeBackup(scene);
      const copying = yield* Deferred.make<void>();
      const letCopy = yield* Deferred.make<void>();
      yield* Ref.set(scene.script.aroundRun, (tag, run) =>
        tag === BackupStepStates.STEPS.copy
          ? Deferred.succeed(copying, undefined).pipe(
              Effect.andThen(Deferred.await(letCopy)),
              Effect.andThen(run),
            )
          : run,
      );
      const { operationId: manual } = yield* backups.backup(scene.admin, scene.volume.id);
      yield* Deferred.await(copying);
      const scheduled = yield* Effect.flip(backups.scheduled(scene.volume.id));
      yield* Deferred.succeed(letCopy, undefined);
      assert.strictEqual((yield* operationRunner.awaitOperation(manual)).state, "done");
      assert.strictEqual(scheduled._tag, "OperationBusy");

      const replacing = yield* Deferred.make<void>();
      const letReplace = yield* Deferred.make<void>();
      yield* Ref.set(scene.script.aroundRun, (tag, run) =>
        tag === BackupStepStates.STEPS.replace
          ? Deferred.succeed(replacing, undefined).pipe(
              Effect.andThen(Deferred.await(letReplace)),
              Effect.andThen(run),
            )
          : run,
      );
      const restore = backups.restore(scene.admin, source.id, { keepStopped: true });
      const first = yield* restore;
      yield* Deferred.await(replacing);
      const second = yield* Effect.flip(restore);
      yield* Deferred.succeed(letReplace, undefined);
      assert.strictEqual((yield* operationRunner.awaitOperation(first)).state, "done");
      assert.strictEqual(second._tag, "OperationBusy");
    }),
  );

  it.effect(
    "keeps a backup usable: no volume delete strands it, it restores elsewhere and downloads",
    () =>
      onNode(function* (scene, backups) {
        const source = yield* takeBackup(scene);
        const volumes = yield* Volumes.Volumes;
        const refused = yield* Effect.flip(
          volumes.delete(scene.admin, scene.volume.id, { deleteBackups: false }),
        );
        assert.include(refused, { _tag: "VolumeHasBackups", backups: 1 });
        assert.strictEqual(
          (yield* volumes.get(scene.admin, scene.volume.id)).value.id,
          scene.volume.id,
        );

        // Into a volume of the same project no server mounted yet: prepared, then restored.
        const fresh = yield* volumes.create(scene.admin, scene.project.id, {
          name: "world-copy",
          capBytes: 64 * MiB,
          ownerUid: 1000,
          ownerGid: 1000,
        });
        const restored = yield* ran(
          backups.restore(scene.admin, source.id, { keepStopped: true, volumeId: fresh.id }),
        );
        assert.strictEqual(restored.state, "done", restored.error ?? "");
        yield* expectValue(Ref.get(scene.script.restores), 1);
        const readDb = yield* ReadDb;
        const target = yield* readDb.read(VolumeRows.fetchVolume(fresh.id));
        assert.isTrue(target.allocation !== null && isPrepared(target.allocation.preparation));
        const replaced = yield* readDb.read(
          ReadSql.use(
            (sql) =>
              sql`
              SELECT json_extract(checkpoint_json, '$.input.volumeId') AS volume
              FROM operation_step WHERE operation_id = ${restored.id}
                AND tag = ${BackupStepStates.STEPS.replace}
            `.values,
          ),
        );
        assert.deepStrictEqual(replaced, [[fresh.id]]);
        // Nothing was there to keep: no safety backup of the fresh volume.
        const records = yield* recordsOf(scene);
        assert.deepStrictEqual(
          Arr.map(records, (record) => record.kind),
          ["manual"],
        );

        // Never into another project's volume, nor one with no owner to restore as.
        const unowned = yield* volumes.create(scene.admin, scene.project.id, {
          name: "unowned",
          capBytes: 64 * MiB,
        });
        const noOwner = yield* Effect.flip(
          backups.restore(scene.admin, source.id, { keepStopped: true, volumeId: unowned.id }),
        );
        assert.include(noOwner, { _tag: "Conflict", code: "restore_refused" });
        const projects = yield* Projects;
        const other = yield* projects.create(scene.admin, scene.org, { name: "elsewhere" });
        const foreign = yield* volumes.create(scene.admin, other.id, {
          name: "world",
          capBytes: 64 * MiB,
          ownerUid: 1000,
          ownerGid: 1000,
        });
        const crossed = yield* Effect.flip(
          backups.restore(scene.admin, source.id, { keepStopped: true, volumeId: foreign.id }),
        );
        assert.include(crossed, { _tag: "Conflict", code: "restore_refused" });

        // The archive downloads whole, checked against what was recorded.
        const archived = yield* backups.download(scene.admin, source.id);
        assert.strictEqual(archived.sha256, source.sha256);
        const chunks = yield* Stream.runCollect(archived.bytes);
        const bytes = Buffer.concat(
          Arr.map(Arr.fromIterable(chunks), (chunk) => Buffer.from(chunk)),
        );
        assert.strictEqual(bytes.length, source.sizeBytes);
        const archive = `${scene.backupsDir}/${yield* keyOf(source.id)}`;
        const stored = yield* Effect.promise(() => NodeFSP.readFile(archive));
        assert.isTrue(bytes.equals(stored));
      }),
  );

  it.effect("refuses a manual backup past the volume's limit, and takes one again once freed", () =>
    onNode(function* (scene, backups) {
      const first = yield* takeBackup(scene);
      // The rest of the limit, as copies of the first: what is counted is the records.
      yield* write(
        WriteSql.use(
          (sql) => sql`
              WITH RECURSIVE n (i) AS (
                SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${Retention.MANUAL_BACKUPS_MAX - 1}
              )
              INSERT INTO backup (id, project_id, volume_id, volume_name, destination_json, kind,
                format, object_key, state, size_bytes, sha256, created_at)
              SELECT 'bak_copy' || i, project_id, volume_id, volume_name, destination_json, kind,
                format, object_key || i, state, size_bytes, sha256, created_at
              FROM backup, n WHERE id = ${first.id}
            `,
        ),
      );
      const refused = yield* Effect.flip(backups.backup(scene.admin, scene.volume.id));
      assert.include(refused, { _tag: "Conflict", code: "backup_limit" });
      yield* write(WriteSql.use((sql) => sql`DELETE FROM backup WHERE id = 'bak_copy1'`));
      assert.strictEqual((yield* ran(backups.backup(scene.admin, scene.volume.id))).state, "done");
    }),
  );

  it.effect("deletes a volume's backups with it when asked, never one a restore reads", () =>
    onNode(function* (scene, backups, operationRunner) {
      const volumes = yield* Volumes.Volumes;
      const source = yield* takeBackup(scene);
      const archive = `${scene.backupsDir}/${yield* keyOf(source.id)}`;
      const copy = yield* volumes.create(scene.admin, scene.project.id, {
        name: "world-copy",
        capBytes: 64 * MiB,
        ownerUid: 1000,
        ownerGid: 1000,
      });
      const replacing = yield* Deferred.make<void>();
      const letReplace = yield* Deferred.make<void>();
      yield* Ref.set(scene.script.aroundRun, (tag, run) =>
        tag === BackupStepStates.STEPS.replace
          ? Deferred.succeed(replacing, undefined).pipe(
              Effect.andThen(Deferred.await(letReplace)),
              Effect.andThen(run),
            )
          : run,
      );
      const restoring = yield* backups.restore(scene.admin, source.id, {
        keepStopped: true,
        volumeId: copy.id,
      });
      yield* Deferred.await(replacing);
      const pinned = yield* Effect.flip(
        volumes.delete(scene.admin, scene.volume.id, { deleteBackups: true }),
      );
      assert.include(pinned, { _tag: "Conflict", code: "backup_in_use" });
      yield* Deferred.succeed(letReplace, undefined);
      assert.strictEqual((yield* operationRunner.awaitOperation(restoring)).state, "done");
      // Below the service, the store keeps a volume whose backups were not claimed with it.
      yield* refusedByStore(
        WriteSql.use((sql) => sql`UPDATE volume SET deleted_at = 1 WHERE id = ${scene.volume.id}`),
        "the volume still has backups",
      );

      // The volume goes with its backup claimed; a removal whose reply is lost leaves the
      // claim, listed as `deleting`, for the next sweep.
      yield* Ref.set(scene.script.aroundRemove, (key, remove) =>
        remove.pipe(
          Effect.andThen(BackupStoreError.make({ operation: "delete", key, detail: "reply lost" })),
        ),
      );
      const claimed = yield* volumes.delete(scene.admin, scene.volume.id, {
        deleteBackups: true,
      });
      assert.deepStrictEqual(claimed, [source.id]);
      yield* expectValue(backups.finishDeletions(claimed), []);
      assert.strictEqual((yield* backups.get(scene.admin, source.id)).value.state, "deleting");
      yield* Ref.set(scene.script.aroundRemove, (_key, remove) => remove);
      yield* expectValue(backups.settle, [source.id]);
      const left = yield* recordsOf(scene);
      assert.isFalse(left.some((record) => record.id === source.id));
      yield* expectValue(exists(archive), false);
    }),
  );

  it.effect("fails a download whose archive no longer matches what was recorded", () =>
    onNode(function* (scene, backups) {
      const source = yield* takeBackup(scene);
      const path = `${scene.backupsDir}/${yield* keyOf(source.id)}`;
      const stored = yield* Effect.promise(() => NodeFSP.readFile(path));
      stored[0] = (stored[0] ?? 0) ^ 0xff;
      yield* Effect.promise(() => NodeFSP.writeFile(path, stored));
      const archived = yield* backups.download(scene.admin, source.id);
      const failed = yield* archived.bytes.pipe(Stream.runDrain, Effect.flip);
      assert.strictEqual(failed._tag, "BackupCorrupt");
      yield* Effect.promise(() => NodeFSP.unlink(path));
      const gone = yield* Effect.flip(backups.download(scene.admin, source.id));
      assert.include(gone, { _tag: "Conflict", code: "backup_unavailable" });
    }),
  );

  it.effect(
    "refuses a backup or restore the node's disk has no room for, before or as it runs",
    () =>
      onNode(function* (scene, backups) {
        const host = yield* FakeHostControl;
        const directory = scene.volume.allocation?.directory ?? "";
        const total = 200 * 1024 * MiB;
        const free = (bytes: number) =>
          Option.some({
            availableBytes: bytes + reserveOf(total),
            totalBytes: total,
            blockBytes: 4096,
            availableFiles: 10_000,
            totalFiles: 13_000_000,
          });
        const made = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(made.state, "done", made.error ?? "");
        const source = yield* firstRecord(scene);
        const before = yield* workerJobs;
        // 2 MiB a server wrote since the last walk of its volume; the disk its scratch and
        // every other volume share has 1 MiB left.
        yield* Effect.flatMap(Volumes.Volumes, (volumes) => volumes.measureUsage(scene.volume.id));
        yield* host.addFile(`${directory}/world.dat`, new Uint8Array(2 * MiB));
        yield* host.setStorage(scene.volumesDir, free(1 * MiB));
        const backup = yield* Effect.flip(backups.backup(scene.admin, scene.volume.id));
        assert.include(backup, { _tag: "Conflict", code: "node_disk_full" });
        assert.include(backup.message, "Not enough disk space for this backup: it needs 2");
        const restore = yield* Effect.flip(
          backups.restore(scene.admin, source.id, { keepStopped: true }),
        );
        assert.include(restore.message, "Not enough disk space for this restore");
        yield* expectValue(workerJobs, before, "a refused copy still ran");

        // Room when submitted, none left by the time the copy runs: it refuses, copying nothing.
        yield* host.setStorage(scene.volumesDir, free(100 * MiB));
        yield* Ref.set(scene.script.aroundRun, (tag, run) =>
          tag === BackupStepStates.STEPS.copy
            ? Effect.andThen(host.setStorage(scene.volumesDir, free(1 * MiB)), run)
            : run,
        );
        const late = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(late.state, "failed");
        assert.include(late.error ?? "", "Not enough disk space for this backup");
        yield* expectValue(workerJobs, before, "a refused copy still ran");
      }),
  );

  it.effect("decides rights before it measures a volume against the node's free disk", () =>
    onNode(function* (scene, backups) {
      const host = yield* FakeHostControl;
      const record = yield* takeBackup(scene);
      const total = 200 * 1024 * MiB;
      yield* host.setStorage(
        scene.volumesDir,
        Option.some({
          availableBytes: reserveOf(total),
          totalBytes: total,
          blockBytes: 4096,
          availableFiles: 10_000,
          totalFiles: 13_000_000,
        }),
      );
      const viewer = yield* TestAccess.join(
        scene.admin,
        "vera",
        Access.orgScope(scene.org),
        Access.VIEWER_ROLE_ID,
      );
      // A refusal for room would tell her the volume's size and the node's free space.
      const refusals = yield* Effect.all(
        [
          TestAccess.refusal(backups.backup(viewer.principal, scene.volume.id)),
          TestAccess.refusal(backups.restore(viewer.principal, record.id, { keepStopped: true })),
        ],
        { concurrency: 1 },
      );
      assert.deepStrictEqual(refusals, ["Forbidden", "Forbidden"]);
      const full = yield* Effect.flip(backups.backup(scene.admin, scene.volume.id));
      assert.include(full, { _tag: "Conflict", code: "node_disk_full" });
      assert.include(full.message, "reserved for the host");
      // Her organisation's owner may back it up, but the host's disk is Node Health's to tell.
      const owner = yield* TestAccess.join(
        scene.admin,
        "lena",
        Access.orgScope(scene.org),
        Access.OWNER_ROLE_ID,
      );
      const told = yield* Effect.flip(backups.backup(owner.principal, scene.volume.id));
      assert.include(told, { _tag: "Conflict", code: "node_disk_full" });
      assert.match(told.message, /more than the node has room for now\. Free up space/u);
      assert.notInclude(told.message, "reserved");
    }),
  );

  it.effect("refuses a volume its walk cannot measure whole, before anything is copied", () =>
    onNode(function* (scene, backups) {
      const host = yield* FakeHostControl;
      const directory = scene.volume.allocation?.directory ?? "";
      const before = yield* workerJobs;
      const stopped = {
        bytesUsed: 4096,
        inodesUsed: 2_000_000,
        unmeasured: { reason: "entries", path: "world" },
      } as const;
      yield* host.setUsage(directory, stopped);
      const refused = yield* Effect.flip(backups.backup(scene.admin, scene.volume.id));
      assert.include(refused, { _tag: "Conflict", code: "volume_unmeasurable" });
      assert.include(
        refused.message,
        "more than 2,000,000 files and folders. Remove some and try again.",
      );

      // Whole when submitted, past the walk's bounds by the time the copy runs: refused there.
      yield* host.setUsage(directory, { bytesUsed: 4096, inodesUsed: 2 });
      yield* Ref.set(scene.script.aroundRun, (tag, run) =>
        tag === BackupStepStates.STEPS.copy
          ? Effect.andThen(host.setUsage(directory, stopped), run)
          : run,
      );
      const late = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(late.state, "failed");
      assert.include(
        late.error ?? "",
        "more than 2,000,000 files and folders. Remove some and try again.",
      );
      yield* expectValue(workerJobs, before, "an unmeasured volume was copied");
    }),
  );

  it.effect("holds a copy to what it reserved, so a second cannot take the same free space", () =>
    onNode(function* (scene, backups) {
      const host = yield* FakeHostControl;
      const room = yield* DiskRoom;
      const directory = scene.volume.allocation?.directory ?? "";
      const total = 200 * 1024 * MiB;
      yield* host.addFile(`${directory}/world.dat`, new Uint8Array(6 * MiB));
      yield* host.setStorage(
        scene.volumesDir,
        Option.some({
          availableBytes: 10 * MiB + reserveOf(total),
          totalBytes: total,
          blockBytes: 4096,
          availableFiles: 10_000,
          totalFiles: 13_000_000,
        }),
      );
      const tar = yield* Effect.flatMap(Volumes.Volumes, (volumes) =>
        volumes.measureArchive(scene.volume.id),
      );
      // The volume's root, the file's header and contents, and the archive's end.
      assert.strictEqual(tar, 512 + 512 + 6 * MiB + 1024);
      // What zstd can grow that tar to, incompressible, and half the room left for what servers add.
      const bound = zstdBound(tar);
      assert.strictEqual(bound, tar + Math.floor(tar / 256));
      const claimed = yield* Ref.make(0);
      const scratch = BackupScratch.scratchRootOf(scene.volumesDir);
      const second = yield* Ref.make<unknown>(undefined);
      yield* Ref.set(scene.script.duringCopy, (job) =>
        Effect.gen(function* () {
          const claim = Predicate.hasProperty(job, "maxBytes") ? Number(job.maxBytes) : 0;
          yield* Ref.set(claimed, claim);
          assert.isAbove(claim, bound + MiB);
          assert.isBelow(claim, 9 * MiB);
          const refused = yield* Effect.flip(
            room.check("another backup", [{ path: scratch, bytes: 6 * MiB }]),
          );
          yield* Ref.set(second, refused);
        }).pipe(Effect.orDie),
      );
      const made = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(made.state, "done", made.error ?? "");
      const refused = yield* Ref.get(second);
      assert.include(refused, {
        _tag: "NoDiskRoom",
        neededBytes: 6 * MiB,
        freeBytes: 10 * MiB - (yield* Ref.get(claimed)),
      });
    }),
  );

  it.effect(
    "snapshots a volume only where it spares writers a wait and scratch fits it until packed",
    () =>
      onNode(function* (scene, backups) {
        const host = yield* FakeHostControl;
        const directory = scene.volume.allocation?.directory ?? "";
        const total = 200 * 1024 * MiB;
        yield* host.addFile(`${directory}/world.dat`, new Uint8Array(6 * MiB));
        const free = (bytes: number) =>
          host.setStorage(
            scene.volumesDir,
            Option.some({
              availableBytes: bytes + reserveOf(total),
              totalBytes: total,
              blockBytes: 4096,
              availableFiles: 10_000,
              totalFiles: 13_000_000,
            }),
          );
        const snapshots = yield* Ref.make<ReadonlyArray<unknown>>([]);
        yield* Ref.set(scene.script.duringCopy, (job) =>
          Ref.update(snapshots, (seen) => [
            ...seen,
            Predicate.hasProperty(job, "snapshot") ? job.snapshot : undefined,
          ]),
        );
        // The archive fits, but not the snapshot beside it as well: the copy writes the archive.
        yield* free(10 * MiB);
        const archived = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(archived.state, "done", archived.error ?? "");
        yield* free(20 * MiB);
        yield* Ref.set(scene.script.copyResult, { status: "ok", snapshotted: true });
        const snapshotted = yield* ran(backups.backup(scene.admin, scene.volume.id));
        // The room the volume may grow by leaves enough to archive the snapshot.
        assert.strictEqual(snapshotted.state, "done", snapshotted.error ?? "");
        yield* Ref.set(scene.script.copyResult, undefined);
        // A restore's safety copy keeps its mounters stopped anyway, so it never snapshots.
        const record = yield* firstRecord(scene);
        const restored = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
        assert.strictEqual(restored.state, "done", restored.error ?? "");
        // Small files fill whole blocks: a snapshot can come to hold more than the tar's size.
        yield* Effect.forEach(
          Arr.range(1, 2000),
          (index) => host.addFile(`${directory}/small/${index}`, new Uint8Array(1)),
          { concurrency: 1 },
        );
        // The volume's quota counts a 4 KiB block for each.
        yield* host.setUsage(directory, { bytesUsed: 6 * MiB + 2000 * 4096, inodesUsed: 2003 });
        yield* free(19 * MiB);
        const small = yield* ran(backups.backup(scene.admin, scene.volume.id));
        assert.strictEqual(small.state, "done", small.error ?? "");
        yield* expectValue(Ref.get(snapshots), [null, "/out/snapshot", null, null]);
      }),
  );

  it.effect(
    "keeps the copy from before a restore that overwrote part of the volume, whatever the retries",
    () =>
      onNode(function* (scene, backups, operationRunner) {
        const record = yield* takeBackup(scene);
        yield* Ref.set(scene.script.restoreExit, AllocoWorker.EXIT_DISK_FULL);
        yield* Ref.set(scene.script.restoreResult, {
          status: "disk_full",
          detail: "large: write /v/large: no space left on device",
          mutated: true,
        });
        const first = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
        assert.include(first.error ?? "", "Restore the retained safety backup");
        const safety = (yield* recordsOf(scene)).filter((found) => found.kind === "safety");
        assert.lengthOf(safety, 1);
        const pristine = safety[0]?.id;
        yield* operationRunner.recover(scene.admin, first.id, "abandon");
        // Each retry backs up the half-overwritten volume first: those never push it out.
        for (let round = 0; round < Retention.SAFETY_BACKUPS_KEPT + 1; round++) {
          const again = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
          assert.strictEqual(again.state, "needs_attention");
          yield* operationRunner.recover(scene.admin, again.id, "abandon");
          yield* backups.settle;
        }
        const ids = (yield* recordsOf(scene)).map((found) => found.id);
        assert.include(ids, pristine, "the copy from before the first restore was pruned");

        // Once a restore of the volume succeeds, it is an ordinary safety backup again.
        yield* Ref.set(scene.script.restoreExit, 0);
        yield* Ref.set(scene.script.restoreResult, undefined);
        const restored = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
        assert.strictEqual(restored.state, "done", restored.error ?? "");
        yield* backups.settle;
        const after = (yield* recordsOf(scene)).map((found) => found.id);
        assert.notInclude(after, pristine);
      }),
  );

  it.effect.each([
    {
      path: "safety retention",
      makesNewer: false,
      run: () => Effect.flatMap(Backups, (b) => b.settle),
    },
    {
      path: "failed-backup expiry",
      makesNewer: false,
      run: () =>
        Effect.flatMap(Backups, (b) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) => b.expireFailed(now + 1)),
        ),
    },
    {
      path: "scheduled pruning",
      // Its own new backup is the newest good one then, and the one it keeps.
      makesNewer: true,
      run: (scene: Scene) => Effect.flatMap(Backups, (b) => ran(b.scheduled(scene.volume.id))),
    },
  ])(
    "$path never deletes the pinned, the newest good or the only backup",
    ({ path, makesNewer, run }) =>
      onNode(function* (scene) {
        const policies = yield* BackupPolicies;
        const policy = yield* policies.create(scene.admin, scene.org, {
          name: "latest",
          tiers: { last: 1, hourly: 1 },
          destination: { kind: "local" },
        });
        const volume = scene.volume.id;
        // A volume deleted since, its one backup left.
        const lone = yield* Ids.make("vol");
        yield* write(
          WriteSql.use(
            (sql) => sql`
              INSERT INTO volume (id, project_id, name, cap_bytes, created_at, updated_at,
                deleted_at)
              VALUES (${lone}, ${scene.project.id}, 'lone', 0, 0, 0, 0)
            `,
          ),
        );
        const insert = Effect.fn("insert")(function* (
          on: Ids.VolumeId,
          kind: string,
          state: string,
          scheduled: boolean = false,
        ) {
          const id = yield* Ids.make("bak");
          const policyId = scheduled ? policy.id : null;
          yield* write(
            WriteSql.use(
              (sql) => sql`
                INSERT INTO backup (id, project_id, backup_policy_id, volume_id, volume_name,
                  destination_json, kind, format, object_key, state, size_bytes, sha256,
                  created_at, finished_at)
                VALUES (${id}, ${scene.project.id}, ${policyId}, ${on}, 'world',
                  '{"kind":"local"}', ${kind}, 'tar.zst', ${`${on}/${id}.tar.zst`}, ${state},
                  ${state === "failed" ? null : 1}, ${state === "failed" ? null : "aa"}, 0, 0)
              `,
            ),
          );
          return id;
        });
        const pinned = yield* insert(volume, "safety", "done");
        const failed = yield* insert(volume, "scheduled", "failed", true);
        const older = yield* insert(volume, "scheduled", "done", true);
        const safeties = yield* Effect.forEach(
          [1, 2, 3, 4],
          () => insert(volume, "safety", "done"),
          {
            concurrency: 1,
          },
        );
        yield* insert(volume, "manual", "done");
        const newest = yield* insert(volume, "scheduled", "done", true);
        const only = yield* insert(lone, "safety", "done");
        yield* write(
          WriteSql.use(
            (sql) => sql`
              UPDATE volume SET restore_safety_id = ${pinned}, backup_policy_id = ${policy.id}
              WHERE id = ${volume}
            `,
          ),
        );
        const idsIn = (rows: ReturnType<typeof TestAccess.select>) =>
          Effect.map(rows, (found) => found.map((row) => String(row[0])));
        const before = yield* idsIn(TestAccess.select`SELECT id FROM backup`);
        yield* run(scene);
        const ids = yield* idsIn(
          TestAccess.select`SELECT id FROM backup WHERE state IN ('done', 'missing')`,
        );
        assert.include(ids, pinned, `${path} deleted the copy from before a failed restore`);
        assert.include(ids, only, `${path} deleted a volume's only backup`);
        const all = yield* idsIn(TestAccess.select`SELECT id FROM backup`);
        const made = all.filter((id) => !before.includes(id));
        assert.lengthOf(made, makesNewer ? 1 : 0);
        const newestGood = made[0] ?? newest;
        assert.include(ids, newestGood, `${path} deleted the newest good backup`);
        // And it did its own work.
        const gone = { "safety retention": safeties[0], "failed-backup expiry": failed }[path];
        assert.notInclude(all, gone ?? older, `${path} deleted nothing`);
      }),
  );

  it.effect.each([
    { ran: "no server since the pinned copy", started: 50, mounts: true, pins: "pinned" },
    { ran: "a server mounting the volume since", started: 150, mounts: true, pins: "latest" },
    { ran: "a server elsewhere since", started: 150, mounts: false, pins: "pinned" },
  ] as const)(
    "after a failed restore and $ran, the next failed restore pins the $pins copy",
    ({ started, mounts, pins }) =>
      onNode(function* (scene) {
        const game = yield* server(scene, mounts ? "game" : "elsewhere", "game");
        if (!mounts) {
          yield* write(WriteSql.use((sql) => sql`DELETE FROM mount WHERE unit_id = ${game}`));
        }
        const insert = Effect.fn("insert")(function* (createdAt: number) {
          const id = yield* Ids.make("bak");
          yield* write(
            WriteSql.use(
              (sql) => sql`
                INSERT INTO backup (id, project_id, volume_id, volume_name, destination_json,
                  kind, format, object_key, state, size_bytes, sha256, created_at, finished_at)
                VALUES (${id}, ${scene.project.id}, ${scene.volume.id}, 'world', '{"kind":"local"}',
                  'safety', 'tar.zst',
                  ${`${scene.volume.id}/${id}.tar.zst`}, 'done', 1, 'aa', ${createdAt}, ${createdAt})
              `,
            ),
          );
          return id;
        });
        // The copy from before the first failed restore, pinned; three more; the latest
        // restore's own, taken once whatever ran had stopped again.
        const pinned = yield* insert(100);
        const others = yield* Effect.forEach([110, 120, 130], insert, { concurrency: 1 });
        const latest = yield* insert(200);
        const run = yield* Ids.make("run");
        yield* write(
          WriteSql.use(
            (sql) => sql`
              INSERT INTO run (id, unit_id, container_id, generation, started_at,
                engine_started_at, exited_at)
              VALUES (${run}, ${game}, 'c0ffee', 1, ${started}, ${String(started)}, 180)
            `,
          ),
        );
        yield* write(pinBeforeRestore(scene.volume.id, pinned));
        const before = yield* TestAccess.select`SELECT id FROM backup ORDER BY seq`;
        assert.deepStrictEqual(
          before.map((row) => String(row[0])),
          [pinned, ...others, latest],
        );
        yield* write(pinBeforeRestore(scene.volume.id, latest));
        yield* Effect.flatMap(Backups, (backups) => backups.settle);
        const kept = (yield* TestAccess.select`SELECT id FROM backup ORDER BY seq`).map((row) =>
          String(row[0]),
        );
        const [pin] = yield* TestAccess.select`SELECT restore_safety_id FROM volume`;
        // Retention keeps the pinned copy and the newest three others, by the ids before it ran.
        const expected: { readonly pin: string; readonly kept: ReadonlyArray<unknown> } =
          pins === "pinned"
            ? { pin: pinned, kept: [pinned, others[1], others[2], latest] }
            : { pin: latest, kept: [...others, latest] };
        assert.deepStrictEqual({ pin: String(pin?.[0]), kept }, expected);
      }),
  );

  it.effect.each(["backup", "restore"] as const)(
    "a %s refuses a server mounted between its read and its commit",
    (submitted) =>
      onNode(function* (scene, backups) {
        const source = yield* takeBackup(scene);
        const units = yield* Units;
        const late = yield* units.create(scene.admin, scene.project.id, {
          name: "late",
          kind: "game",
          limits: { cpuMillis: 500, memoryMiB: 512, pidsLimit: 256 },
        });
        // A mount commits while the submission waits for the writer: it read none.
        const commits = yield* CommitCoordinator;
        const holding = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const mounting = yield* Effect.forkChild(
          commits.commit(
            Effect.gen(function* () {
              yield* Deferred.succeed(holding, undefined);
              yield* Deferred.await(release);
              yield* VolumeMounts.attachMount({
                unitId: late.id,
                volumeId: scene.volume.id,
                target: "/data",
                readOnly: false,
                user: { uid: 1000, gid: 1000 },
                shareGroupGid: null,
              });
              return { result: undefined };
            }),
          ),
        );
        yield* Deferred.await(holding);
        const submitting = yield* Effect.forkChild(
          submitted === "backup"
            ? backups.backup(scene.admin, scene.volume.id)
            : backups.restore(scene.admin, source.id, { keepStopped: true }),
        );
        yield* Effect.repeat(Effect.yieldNow, { times: 200 });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(mounting);
        const refused = yield* Fiber.join(submitting).pipe(Effect.flip);
        assert.include(refused, { _tag: "Conflict", code: "volume_in_use" });
        assert.strictEqual(refused.message, "The servers using this volume changed. Try again.");
      }),
  );

  it.effect.each(["backup", "export", "scheduled", "restore"] as const)(
    "a %s refuses a server mounting its volume read-only between its read and its commit",
    (submitted) =>
      onNode(function* (scene, backups) {
        // One server writes to the volume: its work is filed on that server, until another mounts it.
        yield* server(scene, "paper", "game");
        const source = yield* takeBackup(scene);
        const units = yield* Units;
        const late = yield* units.create(scene.admin, scene.project.id, {
          name: "late",
          kind: "game",
          limits: { cpuMillis: 500, memoryMiB: 512, pidsLimit: 256 },
        });
        const commits = yield* CommitCoordinator;
        const holding = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const mounting = yield* Effect.forkChild(
          commits.commit(
            Effect.gen(function* () {
              yield* Deferred.succeed(holding, undefined);
              yield* Deferred.await(release);
              yield* VolumeMounts.attachMount({
                unitId: late.id,
                volumeId: scene.volume.id,
                target: "/data",
                readOnly: true,
                user: { uid: 1000, gid: 1000 },
                shareGroupGid: null,
              });
              return { result: undefined };
            }),
          ),
        );
        yield* Deferred.await(holding);
        const submitting = yield* Effect.forkChild(
          submitted === "scheduled"
            ? backups.scheduled(scene.volume.id)
            : submitted === "restore"
              ? backups.restore(scene.admin, source.id, { keepStopped: true })
              : Effect.map(
                  backups.backup(
                    scene.admin,
                    scene.volume.id,
                    submitted === "export" ? "export" : "manual",
                  ),
                  (taken) => taken.operationId,
                ),
        );
        yield* Effect.repeat(Effect.yieldNow, { times: 200 });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(mounting);
        const refused = yield* Fiber.join(submitting).pipe(Effect.flip);
        assert.include(refused, { _tag: "Conflict", code: "volume_in_use" });
        assert.strictEqual(refused.message, "The servers using this volume changed. Try again.");
      }),
  );

  it.effect("refuses a policy whose bucket prefix overlaps another policy's", () =>
    onNode(function* (scene) {
      const integrations = yield* Integrations;
      const policies = yield* BackupPolicies;
      const bucket = yield* integrations.create(scene.admin, scene.org, {
        name: "bucket",
        kind: "s3",
        address: "https://s3.example.com",
        accessKeyId: TestS3.CREDENTIALS.accessKeyId,
        credential: TestS3.CREDENTIALS.secretAccessKey,
      });
      const at = (name: string, prefix: string, other = "backups") => ({
        name,
        tiers: { last: 3, hourly: 1 },
        destination: {
          kind: "s3" as const,
          integrationId: bucket.id,
          bucket: other,
          region: "us-east-1",
          prefix,
        },
      });
      const nodeA = yield* policies.create(scene.admin, scene.org, at("a", "node-a"));
      for (const prefix of ["node-a/", "node-a/offsite", ""]) {
        const clash = yield* Effect.flip(
          policies.create(scene.admin, scene.org, at("clash", prefix)),
        );
        assert.include(clash, { _tag: "Invalid", code: "invalid_backup_policy" }, prefix);
        assert.strictEqual(
          clash.message,
          'Backup policy "a" already uses this bucket at prefix "node-a", which overlaps this prefix. Use a separate, non-nested prefix for each policy and node.',
        );
      }
      const nodeB = yield* policies.create(scene.admin, scene.org, at("b", "node-ab"));
      yield* policies.create(scene.admin, scene.org, at("c", "", "elsewhere"));
      const moved = yield* Effect.flip(
        policies.update(scene.admin, nodeB.id, {
          destination: at("b", "node-a/b").destination,
          revision: nodeB.revision,
        }),
      );
      assert.include(moved, { _tag: "Invalid" });
      const same = yield* policies.update(scene.admin, nodeA.id, {
        destination: at("a", "node-a/").destination,
        revision: nodeA.revision,
      });
      assert.strictEqual(same.revision, nodeA.revision + 1);

      // The owner of another organisation, on the same bucket, learns nothing of this one.
      const organisations = yield* Organisations;
      const other = yield* organisations.create(scene.admin, {
        name: "neighbours",
        budget: TestAccess.BUDGET,
      });
      const owner = yield* TestAccess.join(
        scene.admin,
        "nell",
        Access.orgScope(other.id),
        Access.OWNER_ROLE_ID,
      );
      const theirs = yield* integrations.create(owner.principal, other.id, {
        name: "bucket",
        kind: "s3",
        address: "https://s3.example.com",
        accessKeyId: TestS3.CREDENTIALS.accessKeyId,
        credential: TestS3.CREDENTIALS.secretAccessKey,
      });
      const hidden = yield* Effect.flip(
        policies.create(owner.principal, other.id, {
          ...at("mine", "node-a/mine"),
          destination: { ...at("mine", "node-a/mine").destination, integrationId: theirs.id },
        }),
      );
      assert.strictEqual(
        hidden.message,
        "Another backup policy already uses this bucket at an overlapping prefix. Use a separate, non-nested prefix for each policy and node.",
      );
      // The node's admin reads every organisation, so is told which.
      const told = yield* Effect.flip(
        policies.create(scene.admin, other.id, {
          ...at("mine", "node-a/admin"),
          destination: { ...at("mine", "node-a/admin").destination, integrationId: theirs.id },
        }),
      );
      assert.include(
        told.message,
        'Backup policy "a" already uses this bucket at prefix "node-a/"',
      );
    }),
  );

  it.effect(
    "keeps backing up with policies that overlapped before the rule, and lets them be edited",
    () =>
      onNode(function* (scene, backups) {
        const stub = yield* TestS3.stubServer;
        const integrations = yield* Integrations;
        const policies = yield* BackupPolicies;
        const bucket = yield* integrations.create(scene.admin, scene.org, {
          name: "bucket",
          kind: "s3",
          address: stub.endpoint,
          accessKeyId: TestS3.CREDENTIALS.accessKeyId,
          credential: TestS3.CREDENTIALS.secretAccessKey,
        });
        const at = (name: string, prefix: string) => ({
          name,
          tiers: { last: 3, hourly: 1 },
          destination: {
            kind: "s3" as const,
            integrationId: bucket.id,
            bucket: "backups",
            region: "us-east-1",
            prefix,
          },
        });
        yield* policies.create(scene.admin, scene.org, at("outer", "node-a"));
        const inner = yield* policies.create(scene.admin, scene.org, at("inner", "node-b"));
        // Written before overlapping prefixes were refused.
        const overlapping = yield* Effect.orDie(
          encodeDestination(at("inner", "node-a/inner").destination),
        );
        yield* write(
          WriteSql.use((sql) =>
            Effect.andThen(
              sql`UPDATE backup_policy SET destination_json = ${overlapping} WHERE id = ${inner.id}`,
              sql`UPDATE volume SET backup_policy_id = ${inner.id} WHERE id = ${scene.volume.id}`,
            ),
          ),
        );
        const taken = yield* ran(backups.scheduled(scene.volume.id));
        assert.strictEqual(taken.state, "done", taken.error ?? "");
        yield* backups.checkArchives;
        const renamed = yield* policies.update(scene.admin, inner.id, {
          name: "renamed",
          destination: at("inner", "node-a/inner").destination,
          revision: inner.revision,
        });
        assert.strictEqual(renamed.name, "renamed");
        const moved = yield* Effect.flip(
          policies.update(scene.admin, inner.id, {
            destination: at("x", "node-a/other").destination,
            revision: renamed.revision,
          }),
        );
        assert.include(moved, { _tag: "Invalid", code: "invalid_backup_policy" });
        yield* policies.update(scene.admin, inner.id, {
          destination: at("x", "node-b").destination,
          revision: renamed.revision,
        });
      }),
  );

  it.effect("restores from S3 what it read back, and marks an archive gone from the bucket", () =>
    onNode(function* (scene, backups) {
      const stub = yield* TestS3.stubServer;
      yield* keepIn(scene, stub);
      const source = yield* takeBackup(scene, "scheduled");
      const key = `node-a/${yield* keyOf(source.id)}`;
      assert.isTrue(stub.objects.has(key));
      const reads = () => Arr.filter(stub.requests, (line) => line === `GET ${key}`).length;
      assert.strictEqual(reads(), 0, "storing checked the object without downloading it");
      assert.include(stub.requests, `HEAD ${key}`);

      const restored = yield* ran(backups.restore(scene.admin, source.id, { keepStopped: true }));
      assert.strictEqual(restored.state, "done", restored.error ?? "");
      assert.strictEqual(reads(), 1, "read from the bucket for the restore");
      const restores = yield* Ref.get(scene.script.restores);
      assert.strictEqual(restores, 1);

      // What the bucket hands back is checked before anything is replaced.
      const stored = stub.objects.get(key) ?? new Uint8Array();
      stub.objects.set(key, new Uint8Array([(stored[0] ?? 0) ^ 0xff, ...stored.subarray(1)]));
      const corrupt = yield* ran(backups.restore(scene.admin, source.id, { keepStopped: true }));
      assert.strictEqual(corrupt.state, "failed");
      assert.include(
        corrupt.error ?? "",
        "no longer matches what was recorded; nothing was changed",
      );
      yield* expectValue(Ref.get(scene.script.restores), 1);
      stub.objects.set(key, stored);

      stub.objects.delete(key);
      const checked = yield* backups.checkArchives;
      assert.deepStrictEqual(checked.missing, [source.id]);
      const missing = yield* backups.get(scene.admin, source.id);
      assert.strictEqual(missing.value.state, "missing");
      const refused = yield* Effect.flip(
        backups.restore(scene.admin, source.id, { keepStopped: true }),
      );
      assert.include(refused, { _tag: "Conflict", code: "restore_refused" });
      stub.objects.set(key, stored);
      assert.deepStrictEqual((yield* backups.checkArchives).found, [source.id]);
      assert.strictEqual((yield* backups.get(scene.admin, source.id)).value.state, "done");

      // The check sweeps only uploads of this node's own records that no upload could still be
      // running: not another node's on the same prefix, not a fresh one of its own.
      const now = yield* Clock.currentTimeMillis;
      const old = now - 3 * 24 * 60 * 60 * 1000;
      const stray = `node-a/${scene.volume.id}/bak_${"7".repeat(26)}.tar.zst`;
      stub.uploads.set("ours", { key, initiated: old, parts: new Map() });
      stub.uploads.set("fresh", { key, initiated: now, parts: new Map() });
      stub.uploads.set("theirs", { key: stray, initiated: old, parts: new Map() });
      yield* backups.checkArchives;
      assert.deepStrictEqual([...stub.uploads.keys()].toSorted(), ["fresh", "theirs"]);
    }),
  );

  it.effect("keeps one look at most into a backup folder that does not answer", () =>
    onNode(function* (scene, backups) {
      yield* takeBackup(scene, "scheduled");
      const looks = yield* Ref.make(0);
      const answers = yield* Deferred.make<void>();
      yield* Ref.set(
        scene.script.intoBackupsDir,
        Effect.andThen(
          Ref.update(looks, (n) => n + 1),
          // Opening a folder cannot be interrupted.
          Effect.uninterruptible(Deferred.await(answers)),
        ),
      );
      // The scheduler gives each part of its pass five minutes.
      const check = backups.checkArchives.pipe(Effect.timeoutOption("5 minutes"), Effect.forkChild);
      const hung = yield* check;
      yield* TestClock.adjust("5 minutes");
      assert.isTrue(Option.isNone(yield* Fiber.join(hung)), "the check gave up on time");
      const nothing = Option.some({ missing: [], found: [] });
      assert.deepStrictEqual(yield* Fiber.join(yield* check), nothing, "the next one skips it");
      assert.strictEqual(yield* Ref.get(looks), 1, "one file thread at most");

      yield* Deferred.succeed(answers, undefined);
      // A slow folder is looked into again once its first answer is in.
      yield* Effect.flatMap(check, Fiber.join).pipe(
        Effect.andThen(Ref.get(looks)),
        Effect.repeat({ until: (n) => n >= 3 }),
      );
    }),
  );

  it.effect("keeps the newest safety backups of each volume, and failed ones for their days", () =>
    onNode(function* (scene, backups) {
      const source = yield* takeBackup(scene);
      for (let round = 0; round < Retention.SAFETY_BACKUPS_KEPT + 2; round++) {
        const restored = yield* ran(backups.restore(scene.admin, source.id, { keepStopped: true }));
        assert.strictEqual(restored.state, "done", restored.error ?? "");
      }
      // A destination that refuses every write, for root too: a file where the volume's
      // directory was. Each upload fails and its record says so.
      const volumeDir = `${scene.backupsDir}/${scene.volume.id}`;
      yield* Effect.acquireUseRelease(
        Effect.promise(() => NodeFSP.rename(volumeDir, `${volumeDir}.aside`)).pipe(
          Effect.andThen(Effect.promise(() => NodeFSP.writeFile(volumeDir, ""))),
        ),
        () =>
          Effect.forEach(
            Arr.range(1, 3),
            () =>
              Effect.map(ran(backups.scheduled(scene.volume.id)), (operation) =>
                assert.strictEqual(operation.state, "failed"),
              ),
            { concurrency: 1, discard: true },
          ),
        () =>
          Effect.promise(() => NodeFSP.rm(volumeDir)).pipe(
            Effect.andThen(Effect.promise(() => NodeFSP.rename(`${volumeDir}.aside`, volumeDir))),
          ),
      );
      const before = yield* recordsOf(scene);
      const safety = Arr.filter(before, (record) => record.kind === "safety");
      const failed = Arr.filter(before, (record) => record.state === "failed");
      assert.lengthOf(safety, Retention.SAFETY_BACKUPS_KEPT + 2);
      assert.lengthOf(failed, 3);
      const dropped = Arr.drop(safety, Retention.SAFETY_BACKUPS_KEPT);
      const archives = yield* Effect.forEach(
        dropped,
        (record) => Effect.map(keyOf(record.id), (key) => `${scene.backupsDir}/${key}`),
        { concurrency: 1 },
      );
      const deleted = yield* backups.settle;
      // Newest first: the oldest safety backups go; failures stay as evidence for their days.
      assert.sameMembers(
        [...deleted],
        Arr.map(dropped, (record) => record.id),
      );
      const DAY = 24 * 60 * 60 * 1000;
      const now = yield* Clock.currentTimeMillis;
      yield* expectValue(backups.expireFailed(now - Retention.FAILED_BACKUP_DAYS * DAY), 0);
      // Retention's pass once their days are up: each goes, with whatever it wrote.
      yield* expectValue(backups.expireFailed(now + 1), failed.length);
      const after = yield* recordsOf(scene);
      assert.deepStrictEqual(
        Arr.map(after, (record) => record.kind),
        [...Arr.replicate("safety", Retention.SAFETY_BACKUPS_KEPT), "manual"],
      );
      for (const archive of archives) yield* expectValue(exists(archive), false);
      yield* expectValue(backups.settle, []);
    }),
  );

  it.effect("fails a backup whose store fails, discarding its scratch, with no retry", () =>
    onNode(function* (scene, backups, operationRunner) {
      yield* Ref.set(scene.script.archive, undefined);
      const failed = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(failed.state, "failed");
      assert.deepStrictEqual(
        Arr.map(failed.steps, (step) => step.state),
        ["done", "failed"],
      );
      const retry = yield* Effect.flip(operationRunner.recover(scene.admin, failed.id, "retry"));
      assert.strictEqual(retry._tag, "OperationNotRecoverable");
      const scratch = `${scene.volumesDir}/.scratch`;
      const host = yield* Host;
      const after = yield* host.listDir(scratch, "", { limit: 100 });
      assert.strictEqual(after._tag, "listed");
      if (after._tag !== "listed") return;
      assert.deepStrictEqual(after.entries, []);
      const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
      assert.deepStrictEqual(locks, []);
      const alerts = TestAccess.select`
          SELECT kind, scope, subject, occurrences, resolved_at IS NOT NULL, summary FROM alert
        `;
      const raised = ["backup_failed", `project:${scene.project.id}`, `volume:${scene.volume.id}`];
      const summary = "The backup of world failed.";
      yield* expectValue(alerts, [[...raised, 1, 0, summary]]);
      // Failing again is the same alert; the volume's next stored backup ends it.
      yield* ran(backups.backup(scene.admin, scene.volume.id));
      yield* expectValue(alerts, [[...raised, 2, 0, summary]]);
      yield* Ref.set(scene.script.archive, VOLUME_ARCHIVE);
      const useful = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(useful.state, "done");
      yield* expectValue(alerts, [[...raised, 2, 1, summary]]);
    }),
  );

  it.effect("alerts once for a backup whose copy runs out of disk, and not for a restore's", () =>
    onNode(function* (scene, backups) {
      const alerts = TestAccess.select`
          SELECT kind, scope, subject, occurrences, resolved_at IS NOT NULL, summary, detail_json
          FROM alert
        `;
      const record = yield* takeBackup(scene);
      yield* Ref.set(scene.script.copyExit, AllocoWorker.EXIT_DISK_FULL);
      yield* Ref.set(scene.script.copyResult, {
        status: "disk_full",
        detail: "/out/archive.tar.zst: write /out/archive.tar.zst: no space left on device",
      });
      // A restore's safety copy failing is the restore's own failure, told by its operation.
      const restore = yield* ran(backups.restore(scene.admin, record.id, { keepStopped: true }));
      assert.strictEqual(restore.state, "failed");
      yield* expectValue(alerts, []);

      const failed = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(failed.state, "failed");
      const raised = ["backup_failed", `project:${scene.project.id}`, `volume:${scene.volume.id}`];
      const summary = "The backup of world failed.";
      const detail = `{"volume":"world","kind":"manual","operation":"${failed.id}"}`;
      yield* expectValue(alerts, [[...raised, 1, 0, summary, detail]]);
      yield* Ref.set(scene.script.copyExit, 0);
      yield* Ref.set(scene.script.copyResult, undefined);
      const stored = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(stored.state, "done", stored.error ?? "");
      yield* expectValue(alerts, [[...raised, 1, 1, summary, detail]]);
    }),
  );

  it.effect("records a backup whose step died as failed, so it can be deleted", () =>
    onNode(function* (scene, backups) {
      yield* Ref.set(scene.script.beforePut, Effect.die("a bug"));
      const died = yield* ran(backups.backup(scene.admin, scene.volume.id));
      assert.strictEqual(died.state, "failed");
      assert.include(died.error ?? "", "a bug");
      const record = yield* firstRecord(scene);
      assert.strictEqual(record.state, "failed");
      yield* backups.delete(scene.admin, record.id);
      yield* expectValue(TestAccess.select`SELECT id FROM backup`, []);
    }),
  );

  it.effect("keeps a refused restore's archive while an abandon cannot stop its worker", () =>
    onNode(function* (scene, backups, operationRunner) {
      const control = yield* FakeEngineControl;
      const host = yield* Host;
      const record = yield* takeBackup(scene);
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* Ref.set(scene.script.aroundCleanup, (context, cleanup) =>
        context.tag === BackupStepStates.STEPS.replace && !Deferred.isDoneUnsafe(entered)
          ? Effect.andThen(
              Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release)),
              cleanup(context),
            )
          : cleanup(context),
      );
      yield* Ref.set(scene.script.restoreExit, 1);
      const id = yield* backups.restore(scene.admin, record.id, { keepStopped: true });
      yield* Deferred.await(entered);
      yield* control.disconnect;
      const abandoning = yield* operationRunner
        .recover(scene.admin, id, "abandon")
        .pipe(Effect.forkChild);
      yield* TestAccess.select`
            SELECT 1 FROM history_entry
            WHERE operation_id = ${id} AND verb = 'operation.recovered'
          `.pipe(
        Effect.tap(() => Effect.yieldNow),
        Effect.repeat({ until: (found) => found.length > 0, times: 200 }),
      );
      yield* Deferred.succeed(release, undefined);
      const refused = yield* Fiber.join(abandoning);
      assert.strictEqual(refused.state, "needs_attention");
      assert.include(refused.error ?? "", "abandon could not stop worker");
      const scratch = `${scene.volumesDir}/.scratch/${id}`;
      const kept = yield* host.statPath(scratch, "restore.archive");
      assert.isTrue(Option.isSome(kept), "the fetched archive outlives a refused abandon");
      yield* control.reconnect;
      const abandoned = yield* operationRunner.recover(scene.admin, id, "abandon");
      assert.strictEqual(abandoned.state, "cancelled");
      const gone = yield* host.statRoot(scratch);
      assert.isTrue(Option.isNone(gone));
    }),
  );

  it.effect("keeps policies per organisation and moves volumes off a deleted one", () =>
    onNode(function* ({ admin, org, volume }) {
      const policies = yield* BackupPolicies;
      const daily = yield* policies.create(admin, org, {
        name: "daily",
        tiers: { daily: 7 },
        destination: { kind: "local" },
      });
      const weekly = yield* policies.create(admin, org, {
        name: "weekly",
        tiers: { weekly: 4 },
        destination: { kind: "local" },
      });
      const taken = yield* TestAccess.refusal(
        policies.create(admin, org, {
          name: "daily",
          tiers: { daily: 1 },
          destination: { kind: "local" },
        }),
      );
      const badTiers = yield* TestAccess.refusal(
        policies.create(admin, org, {
          name: "odd",
          tiers: { daily: -1 },
          destination: { kind: "local" },
        }),
      );
      assert.deepStrictEqual([taken, badTiers], ["Conflict", "Invalid"]);
      const renamed = yield* policies.update(admin, daily.id, {
        name: "nightly",
        revision: daily.revision,
      });
      assert.strictEqual(renamed.name, "nightly");
      yield* write(
        WriteSql.use(
          (sql) => sql`UPDATE volume SET backup_policy_id = ${daily.id} WHERE id = ${volume.id}`,
        ),
      );
      const moved = yield* policies.delete(admin, daily.id, weekly.id);
      assert.deepStrictEqual(moved.reassigned, [volume.id]);
      const unassigned = yield* policies.delete(admin, weekly.id, null);
      assert.deepStrictEqual(unassigned.reassigned, [volume.id]);
      const follows =
        yield* TestAccess.select`SELECT backup_policy_id FROM volume WHERE id = ${volume.id}`;
      assert.deepStrictEqual(follows, [[null]]);
      const listed = yield* policies.list(admin, org);
      assert.deepStrictEqual(listed.value, []);
    }),
  );

  it.effect(
    "keeps an S3 integration while any backup can still reach it, failed ones included",
    () =>
      onNode(function* (scene, backups, operationRunner) {
        const stub = yield* TestS3.stubServer;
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
          tiers: { last: 3, hourly: 1 },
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
            (sql) =>
              sql`UPDATE volume SET backup_policy_id = ${policy.id} WHERE id = ${scene.volume.id}`,
          ),
        );
        const { uploading, upload } = yield* heldUpload(scene);
        const revisionOf = Effect.map(
          integrations.list(scene.admin, scene.org),
          (seen) => seen.value.find((found) => found.id === bucket.id)?.revision ?? 0,
        );
        const refusesDelete = (detail: string) =>
          Effect.flip(integrations.delete(scene.admin, scene.org, bucket.id)).pipe(
            Effect.map((error) => assert.include(error, { _tag: "Conflict", detail })),
          );

        const pending = yield* backups.scheduled(scene.volume.id);
        yield* Deferred.await(uploading);
        // Its policy is gone, but the copy on its way still lands in the bucket through it.
        yield* policies.delete(scene.admin, policy.id, null);
        yield* refusesDelete("Still in use: 1 backup is still being made for it.");
        // A secret the bucket refuses: the upload fails, and its record keeps the integration.
        yield* integrations.update(scene.admin, scene.org, bucket.id, {
          revision: yield* revisionOf,
          credential: Redacted.make("not-the-secret"),
        });
        yield* Deferred.succeed(upload, undefined);
        assert.strictEqual((yield* operationRunner.awaitOperation(pending)).state, "failed");
        const [failed] = yield* recordsOf(scene);
        assert.strictEqual(failed?.state, "failed");
        yield* refusesDelete("Still in use: 1 backup is kept in it.");
        // Its partial archive is removed through the integration, then the record goes with it.
        yield* integrations.update(scene.admin, scene.org, bucket.id, {
          revision: yield* revisionOf,
          credential: TestS3.CREDENTIALS.secretAccessKey,
        });
        const now = yield* Clock.currentTimeMillis;
        yield* expectValue(backups.expireFailed(now + 1), 1);
        yield* integrations.delete(scene.admin, scene.org, bucket.id);
      }),
  );

  it.effect(
    "deletes a project once its backups are gone and finished, letting its build images go",
    () =>
      onNode(function* (scene, backups, operationRunner) {
        const projects = yield* Projects;
        const { uploading, upload } = yield* heldUpload(scene);
        const build = yield* Ids.make("bld");
        const buildOperation = yield* Ids.make("op");
        yield* write(
          WriteSql.use(
            (sql) => sql`
              INSERT INTO build (id, project_id, repository, ref, operation_id, actor, commit_sha,
                image_id, image_bytes, outcome, created_at, finished_at)
              VALUES (${build}, ${scene.project.id}, 'https://git.example/game.git', 'main',
                ${buildOperation}, 'system', ${"a".repeat(40)}, ${`sha256:${"b".repeat(64)}`}, 1,
                'succeeded', 0, 0)
            `,
          ),
        );
        const refuses = (because: string) =>
          Effect.flip(projects.delete(scene.admin, scene.project.id)).pipe(
            Effect.map((error) => {
              assert.strictEqual(error._tag, "Conflict");
              assert.include(error.message, because);
            }),
          );

        const { operationId: pending } = yield* backups.backup(scene.admin, scene.volume.id);
        yield* Deferred.await(uploading);
        // Backups outlive their volume: this one lands after the volume is gone.
        const volumes = yield* Volumes.Volumes;
        yield* volumes.delete(scene.admin, scene.volume.id, { deleteBackups: false });
        yield* refuses("1 unfinished backup, restore or build operation");
        yield* Deferred.succeed(upload, undefined);
        assert.strictEqual((yield* operationRunner.awaitOperation(pending)).state, "done");
        yield* refuses("still has 1 backup.");
        const [kept] = yield* recordsOf(scene);
        yield* backups.delete(scene.admin, (yield* present(kept)).id);
        yield* projects.delete(scene.admin, scene.project.id);
        const released =
          yield* TestAccess.select`SELECT image_removed_at IS NOT NULL FROM build WHERE id = ${build}`;
        assert.deepStrictEqual(released, [[1]]);
      }),
  );
});
