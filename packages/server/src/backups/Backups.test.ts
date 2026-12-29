/** Who may back up and restore, which backups are kept, and what is deleted when. */
import * as NodeFSP from "node:fs/promises";

import { Access, Ids, Retention } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import { archive, entry } from "@alloco/runtime/engine/TestTar.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { Memberships } from "#access/Memberships.ts";
import { Organisations } from "#access/Organisations.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { Roles } from "#access/Roles.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Integrations } from "#catalog/Integrations.ts";
import { Projects } from "#catalog/Projects.ts";
import { Units } from "#catalog/Units.ts";
import * as VolumeMounts from "#storage/VolumeMounts.ts";
import * as Volumes from "#storage/Volumes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import type { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { expectValue } from "#units/TestLifecycle.ts";

import { BackupPolicies } from "./BackupPolicies.ts";
import { Backups } from "./Backups.ts";
import { BackupStoreError } from "./store/BackupStoreErrors.ts";
import * as TestS3 from "./store/TestS3.ts";
import {
  addVolume,
  aroundStep,
  asWritten,
  backUp,
  ends,
  refuses,
  exists,
  holdStep,
  includeManagedFiles,
  keepIn,
  keyOf,
  leftOutBy,
  managedEula,
  MiB,
  onNode,
  present,
  ran,
  recordsOf,
  refusedByStore,
  restore,
  retainOne,
  type Scene,
  server,
  setFree,
  settle,
  statesOf,
  takeBackup,
  VOLUME_ARCHIVE,
  write,
} from "./TestBackups.ts";

const EMPTY_ARCHIVE = archive(entry({ name: "./", type: "directory" }));
const LOCAL = { kind: "local" } as const;

const idsOf = (scene: Scene) =>
  Effect.map(
    recordsOf(scene),
    Arr.map(({ id }) => id),
  );

const pathOf = (scene: Scene, backup: Ids.BackupId) =>
  Effect.map(keyOf(backup), (key) => `${scene.backupsDir}/${key}`);

const bytesOf = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Effect.map(Stream.runCollect(stream), (chunks) => Buffer.concat([...chunks]));

/** `count` manual backups on record, without archives. */
const manualBackups = (scene: Scene, count: number) => write`
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
  INSERT INTO backup (id, project_id, volume_id, volume_name, destination_json, kind,
    format, object_key, state, size_bytes, sha256, created_at, finished_at)
  SELECT 'bak_manual' || i, ${scene.project.id}, ${scene.volume.id}, 'world',
    '{"kind":"local"}', 'manual', 'tar.zst', 'manual' || i, 'done', 1, 'aa', 0, 0
  FROM n
`;

/** Every removal happens, but its answer never arrives. */
const loseReplies = ({ script }: Scene) =>
  Ref.set(script.aroundRemove, (key, remove) =>
    Effect.andThen(
      remove,
      BackupStoreError.make({ operation: "delete", key, detail: "reply lost" }),
    ),
  );

const hearReplies = ({ script }: Scene) => Ref.set(script.aroundRemove, (_key, remove) => remove);

layer(TestStore.platform, { buildPerTest: true })("Backups", (it) => {
  it.effect("asks for rights on the project, on every server it stops, and on its secrets", () =>
    onNode(function* (scene, backups) {
      const paper = yield* server(scene, "paper", "game");
      yield* managedEula(paper);
      const volumes = yield* Volumes.Volumes;
      const roles = yield* Roles;
      const memberships = yield* Memberships;
      const scope = Access.projectScope(scene.project.id);
      const archivist = yield* roles.create(scene.admin, scene.org, {
        name: "Archivist",
        permissions: ["files.write", "backups.manage", "volumes.delete", "settings.write"],
      });
      const pia = yield* TestAccess.join(scene.admin, "pia", scope, archivist.id);
      const include = (principal: Principal, includes: boolean) =>
        Effect.flatMap(volumes.get(scene.admin, scene.volume.id), ({ value }) =>
          volumes.setBackupPolicy(principal, value.id, {
            backupPolicyId: null,
            includeManagedFiles: includes,
            revision: value.revision,
          }),
        );
      const plain = yield* takeBackup(scene);
      // Editing backup settings turns managed files off, and never on: that reveals secrets.
      yield* expectValue(TestAccess.refusal(include(pia.principal, true)), "Forbidden");
      yield* include(scene.admin, true);
      const secret = yield* takeBackup(scene);
      yield* include(pia.principal, false);

      const elsewhere = yield* addVolume(scene, "copy");
      const outcome = <A, E extends { readonly _tag: string }, R>(call: Effect.Effect<A, E, R>) =>
        Effect.match(call, { onFailure: ({ _tag }) => _tag, onSuccess: () => "ok" });
      /** Taking a backup, then every route that hands over what `backup` holds. */
      const routes = (principal: Principal, backup: Ids.BackupId) =>
        Effect.all(
          [
            outcome(ran(backups.backup(principal, scene.volume.id))),
            outcome(backups.download(principal, backup)),
            outcome(ran(backups.restore(principal, backup, { keepStopped: false }))),
            outcome(
              ran(backups.restore(principal, backup, { keepStopped: false, volumeId: elsewhere })),
            ),
          ],
          { concurrency: 1 },
        );
      const no = "Forbidden";
      yield* expectValue(routes(pia.principal, plain.id), [no, "ok", no, "ok"], "no power");
      const invite = yield* memberships.createInvite(scene.admin, {
        scope: Access.unitScope(paper),
        role: Access.OPERATOR_ROLE_ID,
      });
      yield* memberships.acceptInvite(Redacted.make(invite.code), {
        kind: "existing",
        principal: pia.principal,
      });
      yield* expectValue(routes(pia.principal, plain.id), ["ok", "ok", "ok", "ok"]);
      yield* expectValue(routes(pia.principal, secret.id), ["ok", no, no, no]);

      const vera = yield* TestAccess.join(scene.admin, "vera", scope, Access.VIEWER_ROLE_ID);
      yield* expectValue(routes(vera.principal, plain.id), [no, "ok", no, no]);
      // A token holds only its grants, whatever its owner holds.
      const token = yield* TestAccess.agent(scene.admin, [{ scope, roleId: archivist.id }]);
      yield* expectValue(TestAccess.refusal(include(token, true)), no);
      yield* expectValue(routes(token, secret.id), [no, no, no, no]);
      const owner = yield* TestAccess.agent(scene.admin, [
        { scope: Access.orgScope(scene.org), roleId: Access.OWNER_ROLE_ID },
      ]);
      yield* expectValue(routes(owner, secret.id), ["ok", "ok", "ok", "ok"]);
    }),
  );

  it.effect("exports a copy without managed files, and keeps the latest until it expires", () =>
    onNode(function* (scene, backups) {
      const writer = yield* server(scene, "paper", "game");
      yield* managedEula(writer);
      yield* includeManagedFiles(scene, true);
      yield* manualBackups(scene, Retention.MANUAL_BACKUPS_MAX);
      yield* ends(backUp(scene, "export"), "done");
      yield* expectValue(statesOf([writer]), ["running"]);
      const [leftOut] = yield* leftOutBy("backup");
      assert.deepStrictEqual(leftOut?.exclude, ["eula.txt"]);
      const taken = yield* backups.backup(scene.admin, scene.volume.id, "export");
      yield* ends(ran(Effect.succeed(taken)), "done");
      const exported = yield* Effect.map(backups.get(scene.admin, taken.backupId), (r) => r.value);
      assert.deepInclude(exported, { kind: "export", includesManagedFiles: false });
      const now = yield* Clock.currentTimeMillis;
      const kept = Retention.EXPORT_KEPT_HOURS * 60 * 60 * 1000;
      assert.strictEqual(exported.expiresAt?.epochMilliseconds, now + kept);
      const download = yield* backups.download(scene.admin, taken.backupId);
      yield* expectValue(bytesOf(download.bytes), Buffer.from(VOLUME_ARCHIVE));
      yield* expectValue(
        TestAccess.select`SELECT DISTINCT verb FROM history_entry WHERE verb LIKE 'volume.%'`,
        [["volume.export"]],
      );
      const exportsOf = TestAccess.select`SELECT id FROM backup WHERE kind = 'export'`;
      yield* backups.settle;
      yield* expectValue(exportsOf, [[taken.backupId]], "the newer one replaces the older");
      yield* TestClock.adjust(`${Retention.EXPORT_KEPT_HOURS} hours`);
      yield* backups.settle;
      yield* expectValue(exportsOf, []);
    }),
  );

  it.effect(
    "refuses a backup of an unused volume, a manual one past the limit, and anyone without rights",
    () =>
      onNode(function* (scene, backups) {
        const fresh = yield* addVolume(scene, "fresh", { prepared: false });
        yield* refuses(backups.backup(scene.admin, fresh), {
          _tag: "Conflict",
          code: "backup_unavailable",
        });
        // Who may not back it up or restore it learns nothing of it.
        const scope = Access.projectScope(scene.project.id);
        const vera = yield* TestAccess.join(scene.admin, "vera", scope, Access.VIEWER_ROLE_ID);
        const unsized = { declaredBytes: undefined, body: Stream.empty };
        yield* refuses(backups.backup(vera.principal, fresh), { _tag: "Forbidden" });
        yield* refuses(backups.upload(vera.principal, fresh, unsized), { _tag: "Forbidden" });
        yield* manualBackups(scene, Retention.MANUAL_BACKUPS_MAX);
        yield* refuses(backups.backup(scene.admin, scene.volume.id), {
          _tag: "Conflict",
          code: "backup_limit",
        });
        yield* write`DELETE FROM backup WHERE id = 'bak_manual1'`;
        yield* ends(backUp(scene), "done");
      }),
  );

  it.effect("refuses for lack of disk before it submits anything, and only who may do it", () =>
    onNode(function* (scene, backups) {
      const host = yield* FakeHostControl;
      const { directory } = yield* present(scene.volume.allocation ?? undefined);
      const { id } = yield* takeBackup(scene);
      const fresh = yield* addVolume(scene, "fresh", { prepared: false });
      const scope = Access.orgScope(scene.org);
      const vera = yield* TestAccess.join(scene.admin, "vera", scope, Access.VIEWER_ROLE_ID);
      const submitted = TestAccess.select`SELECT count(*) FROM operation`;
      const before = yield* submitted;
      // The archive is small. The volume, which a restore backs up first, has grown since.
      yield* host.addFile(`${directory}/world.dat`, new Uint8Array(6 * MiB));
      yield* setFree(scene.volumesDir, 3 * MiB);
      const calls = (principal: Principal) =>
        [
          ["this backup", Effect.asVoid(backups.backup(principal, scene.volume.id))],
          ["this export", Effect.asVoid(backups.backup(principal, scene.volume.id, "export"))],
          ["this restore", Effect.asVoid(backups.restore(principal, id, { keepStopped: true }))],
        ] as const;
      for (const [what, call] of calls(scene.admin)) {
        const refused = yield* Effect.flip(call);
        assert.include(refused, { _tag: "Conflict", code: "node_disk_full" });
        assert.include(refused.message, what);
      }
      // A refusal for room would tell her the volume's size.
      for (const [, call] of calls(vera.principal)) {
        yield* expectValue(TestAccess.refusal(call), "Forbidden");
      }
      yield* expectValue(submitted, before);
      // A new volume needs no safety backup, so there is room for this one.
      yield* ends(restore(scene, id, { into: fresh }), "done");
    }),
  );

  it.effect("never deletes a backup a restore reads, nor restores one being deleted", () =>
    onNode(function* (scene, backups, runner) {
      yield* retainOne(scene);
      const volumes = yield* Volumes.Volumes;
      const source = yield* takeBackup(scene, "scheduled");
      yield* TestClock.adjust("1 hour");
      const into = yield* addVolume(scene, "world-copy", { prepared: false });
      const replacing = yield* holdStep(scene, "replace");
      const id = yield* backups.restore(scene.admin, source.id, {
        keepStopped: true,
        volumeId: into,
      });
      yield* replacing.reached;
      yield* ends(backUp(scene, "scheduled"), "done");
      const kept = yield* idsOf(scene);
      assert.include(kept, source.id, "its policy keeps one, and leaves it");
      const inUse = { _tag: "Conflict", code: "backup_in_use" };
      yield* refuses(backups.delete(scene.admin, source.id), inUse);
      const withVolume = volumes.delete(scene.admin, scene.volume.id, { deleteBackups: true });
      yield* refuses(withVolume, inUse);
      yield* refusedByStore(
        WriteSql.use((sql) => sql`UPDATE backup SET state = 'deleting' WHERE id = ${source.id}`),
        "a restore still reads this backup",
      );
      yield* replacing.release;
      yield* ends(runner.awaitOperation(id), "done");

      const removing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* Ref.set(scene.script.aroundRemove, (_key, remove) =>
        Deferred.succeed(removing, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(remove),
        ),
      );
      const deleting = yield* Effect.forkChild(backups.delete(scene.admin, source.id));
      yield* Deferred.await(removing);
      yield* refuses(backups.restore(scene.admin, source.id, { keepStopped: true }), {
        _tag: "Conflict",
        code: "restore_refused",
      });
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(deleting);
      const left = yield* idsOf(scene);
      assert.notInclude(left, source.id);
    }),
  );

  it.effect("runs one copy or restore of a volume at a time", () =>
    onNode(function* (scene, backups, runner) {
      const source = yield* takeBackup(scene);
      const again = backups.restore(scene.admin, source.id, { keepStopped: true });
      const copying = yield* holdStep(scene, "copy");
      const { operationId } = yield* backups.backup(scene.admin, scene.volume.id);
      yield* copying.reached;
      const busy = { _tag: "OperationBusy" };
      yield* refuses(backups.scheduled(scene.volume.id), busy);
      yield* refuses(again, busy);
      yield* copying.release;
      yield* ends(runner.awaitOperation(operationId), "done");
      const replacing = yield* holdStep(scene, "replace");
      const first = yield* again;
      yield* replacing.reached;
      yield* refuses(again, busy);
      yield* replacing.release;
      yield* ends(runner.awaitOperation(first), "done");
    }),
  );

  it.effect("deletes a settled backup only, and lists it until its archive is gone", () =>
    onNode(function* (scene, backups) {
      const { id } = yield* takeBackup(scene);
      const remove = TestAccess.refusal(backups.delete(scene.admin, id));
      yield* write`UPDATE backup SET state = 'running'`;
      yield* expectValue(remove, "Conflict");
      yield* write`UPDATE backup SET state = 'done'`;
      const path = yield* pathOf(scene, id);
      yield* Effect.promise(() => NodeFSP.rm(path));
      yield* Effect.promise(() => NodeFSP.mkdir(`${path}/stuck`, { recursive: true }));
      yield* expectValue(Effect.all([remove, remove], { concurrency: "unbounded" }), [
        "BackupStoreError",
        "BackupStoreError",
      ]);
      yield* expectValue(idsOf(scene), [id]);
      yield* Effect.promise(() => NodeFSP.rm(path, { recursive: true }));
      const live = yield* Effect.flatMap(EventBus, (bus) => bus.subscribe({}));
      yield* backups.delete(scene.admin, id);
      const signals = yield* Queue.clear(live);
      const heard = Arr.flatMap(signals, (signal) =>
        signal._tag === "event" && signal.event.type === "resource.deleted"
          ? [signal.event.resourceId]
          : [],
      );
      assert.deepStrictEqual(heard, [id]);
      yield* expectValue(idsOf(scene), []);
      yield* expectValue(remove, "NotFound");
    }).pipe(Effect.scoped),
  );

  it.effect("prunes as its policy says, and finishes a deletion whose reply was lost", () =>
    onNode(function* (scene, backups) {
      yield* retainOne(scene);
      yield* TestClock.setTime(60 * 60 * 1000);
      const first = yield* takeBackup(scene, "scheduled");
      const path = yield* pathOf(scene, first.id);
      // Newest is what was copied last, though the clock went back.
      yield* TestClock.setTime(30 * 60 * 1000);
      yield* loseReplies(scene);
      yield* Ref.set(scene.script.archive, EMPTY_ARCHIVE);
      yield* ends(backUp(scene, "scheduled"), "done");
      yield* expectValue(exists(path), false);
      const [second, pruned] = yield* recordsOf(scene);
      assert.include(pruned, { id: first.id, state: "deleting" });
      yield* hearReplies(scene);
      yield* expectValue(backups.settle, [first.id]);
      yield* expectValue(idsOf(scene), Arr.fromNullishOr(second?.id));
      yield* expectValue(backups.settle, []);
    }),
  );

  it.effect("keeps the newest copy when an older one's upload lands after it", () =>
    onNode(function* (scene, backups, runner) {
      yield* retainOne(scene);
      const uploading = yield* holdStep(scene, "store");
      const older = yield* backups.scheduled(scene.volume.id);
      yield* uploading.reached;
      yield* asWritten(scene);
      yield* TestClock.adjust("1 hour");
      const newer = yield* takeBackup(scene, "scheduled");
      yield* uploading.release;
      yield* ends(runner.awaitOperation(older), "done");
      yield* expectValue(idsOf(scene), [newer.id]);
    }),
  );

  it.effect("removes an old archive once when two prunes want it gone", () =>
    onNode(function* (scene, backups, runner) {
      yield* retainOne(scene);
      const old = yield* keyOf((yield* takeBackup(scene, "scheduled")).id);
      const removing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let attempts = 0;
      yield* Ref.set(scene.script.aroundRemove, (key, remove) => {
        if (key !== old) return remove;
        attempts += 1;
        return Deferred.succeed(removing, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(remove),
        );
      });
      const first = yield* backups.scheduled(scene.volume.id);
      yield* Deferred.await(removing);
      yield* TestClock.adjust("1 hour");
      const newest = yield* takeBackup(scene, "scheduled");
      yield* Deferred.succeed(release, undefined);
      yield* ends(runner.awaitOperation(first), "done");
      yield* expectValue(idsOf(scene), [newest.id]);
      assert.strictEqual(attempts, 1);
    }),
  );

  it.effect.each(["manual", "export", "scheduled", "restore"] as const)(
    "refuses a %s if a server mounts the volume, only to read, as it is submitted",
    (kind) =>
      onNode(function* (scene, backups) {
        // The work is filed on the volume's one server, until another mounts it.
        yield* server(scene, "paper", "game");
        const source = yield* takeBackup(scene);
        const late = yield* Effect.flatMap(Units, (units) =>
          units.create(scene.admin, scene.project.id, {
            name: "late",
            kind: "game",
            limits: { cpuMillis: 500, memoryMiB: 512, pidsLimit: 256 },
          }),
        );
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
          kind === "scheduled"
            ? Effect.asVoid(backups.scheduled(scene.volume.id))
            : kind === "restore"
              ? Effect.asVoid(backups.restore(scene.admin, source.id, { keepStopped: true }))
              : Effect.asVoid(backups.backup(scene.admin, scene.volume.id, kind)),
        );
        yield* settle;
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(mounting);
        yield* refuses(Fiber.join(submitting), { _tag: "Conflict", code: "volume_changed" });
      }),
  );

  it.effect("does not store a backup again that was deleted before its step ended", () =>
    onNode(function* (scene, backups) {
      const context = yield* Effect.context<Backups | ReadDb>();
      yield* aroundStep(scene, "store", (run) =>
        run.pipe(
          Effect.andThen(Effect.flatMap(idsOf(scene), ([id]) => present(id))),
          Effect.flatMap((id) => backups.delete(scene.admin, id)),
          Effect.orDie,
          Effect.provideContext(context),
          // The node ends before the step is recorded as done, and boots again.
          Effect.andThen(run),
        ),
      );
      yield* ends(backUp(scene), "done");
      yield* expectValue(idsOf(scene), []);
    }),
  );

  it.effect.each([
    { path: "safety retention", run: () => Effect.flatMap(Backups, (b) => b.settle) },
    {
      path: "failed-backup expiry",
      run: () => Effect.flatMap(Backups, (backups) => backups.expireFailed(1)),
    },
    { path: "scheduled pruning", run: (scene: Scene) => backUp(scene, "scheduled") },
  ])("$path never deletes the pinned, the newest good or the only backup", ({ path, run }) =>
    onNode(function* (scene) {
      yield* retainOne(scene);
      const policy = yield* TestAccess.select`SELECT id FROM backup_policy`;
      const volume = scene.volume.id;
      const lone = yield* Ids.make("vol");
      yield* write`
        INSERT INTO volume (id, project_id, name, cap_bytes, created_at, updated_at, deleted_at)
        VALUES (${lone}, ${scene.project.id}, 'deleted since', 0, 0, 0, 0)
      `;
      const insert = Effect.fn("insert")(function* (
        on: Ids.VolumeId,
        kind: string,
        state = "done",
      ) {
        const id = yield* Ids.make("bak");
        const good = state === "done";
        yield* write`
          INSERT INTO backup (id, project_id, backup_policy_id, volume_id, volume_name,
            destination_json, kind, format, object_key, state, size_bytes, sha256,
            created_at, finished_at)
          VALUES (${id}, ${scene.project.id}, ${kind === "scheduled" ? policy[0]?.[0] : null},
            ${on}, 'world', '{"kind":"local"}', ${kind}, 'tar.zst', ${`${on}/${id}.tar.zst`},
            ${state}, ${good ? 1 : null}, ${good ? "aa" : null}, 0, 0)
        `;
        return id;
      });
      const pinned = yield* insert(volume, "safety");
      const failed = yield* insert(volume, "scheduled", "failed");
      const older = yield* insert(volume, "scheduled");
      const safety = yield* insert(volume, "safety");
      for (let made = 0; made < Retention.SAFETY_BACKUPS_KEPT; made += 1) {
        yield* insert(volume, "safety");
      }
      const newest = yield* insert(volume, "scheduled");
      const only = yield* insert(lone, "safety");
      yield* write`UPDATE volume SET restore_safety_id = ${pinned} WHERE id = ${volume}`;
      const all = Effect.map(
        TestAccess.select`SELECT id FROM backup ORDER BY seq`,
        Arr.map(([id]) => String(id)),
      );
      const before = yield* all;
      yield* run(scene);
      const after = yield* all;
      assert.includeMembers(after, [pinned, only]);
      const made = after.filter((id) => !before.includes(id));
      // A scheduled backup is the newest good one itself, once it is stored.
      if (path === "scheduled pruning") assert.lengthOf(made, 1);
      else assert.include(after, newest);
      const gone = {
        "safety retention": safety,
        "failed-backup expiry": failed,
        "scheduled pruning": older,
      }[path];
      assert.notInclude(after, gone, "it did its own work");
    }),
  );

  it.effect("deletes a volume without its backups only when asked, and those with it", () =>
    onNode(function* (scene, backups) {
      const volumes = yield* Volumes.Volumes;
      const source = yield* takeBackup(scene);
      const path = yield* pathOf(scene, source.id);
      const remove = (deleteBackups: boolean) =>
        volumes.delete(scene.admin, scene.volume.id, { deleteBackups });
      yield* refuses(remove(false), { _tag: "VolumeHasBackups", backups: 1 });
      yield* refusedByStore(
        WriteSql.use((sql) => sql`UPDATE volume SET deleted_at = 1 WHERE id = ${scene.volume.id}`),
        "the volume still has backups",
      );
      yield* loseReplies(scene);
      yield* expectValue(remove(true), [source.id]);
      yield* expectValue(backups.finishDeletions([source.id]), []);
      const [left] = yield* recordsOf(scene);
      assert.strictEqual(left?.state, "deleting", "for the next sweep");
      yield* hearReplies(scene);
      yield* expectValue(backups.settle, [source.id]);
      yield* expectValue(idsOf(scene), []);
      yield* expectValue(exists(path), false);
    }),
  );

  it.effect("fails a download whose archive changed or went away", () =>
    onNode(function* (scene, backups) {
      const source = yield* takeBackup(scene);
      const path = yield* pathOf(scene, source.id);
      const whole = yield* backups.download(scene.admin, source.id);
      assert.strictEqual(whole.sha256, source.sha256);
      yield* expectValue(bytesOf(whole.bytes), Buffer.from(VOLUME_ARCHIVE));
      yield* Effect.promise(() => NodeFSP.writeFile(path, "x".repeat(VOLUME_ARCHIVE.length)));
      const changed = yield* backups.download(scene.admin, source.id);
      const corrupt = yield* Effect.flip(bytesOf(changed.bytes));
      assert.strictEqual(corrupt._tag, "BackupCorrupt");
      yield* Effect.promise(() => NodeFSP.unlink(path));
      yield* refuses(backups.download(scene.admin, source.id), {
        _tag: "Conflict",
        code: "backup_unavailable",
      });
    }),
  );

  it.effect("restores from S3, and says when an archive is gone from the bucket", () =>
    onNode(function* (scene, backups) {
      const stub = yield* TestS3.stubServer;
      yield* keepIn(scene, stub);
      const source = yield* takeBackup(scene, "scheduled");
      const key = `node-a/${yield* keyOf(source.id)}`;
      const stored = yield* present(stub.objects.get(key));
      const reads = () => Arr.filter(stub.requests, (line) => line === `GET ${key}`).length;
      assert.strictEqual(reads(), 0, "storing checked the object without downloading it");
      yield* ends(restore(scene, source.id), "done");
      stub.objects.set(key, new Uint8Array(stored.length));
      yield* ends(restore(scene, source.id), "failed", "no longer matches what was recorded");
      yield* expectValue(Ref.get(scene.script.restores), 1);

      yield* write`UPDATE backup SET kind = 'safety' WHERE id = ${source.id}`;
      yield* write`
        UPDATE volume SET interrupted_write = '{"operation":"op_3rjwbb"}',
          restore_safety_id = ${source.id} WHERE id = ${scene.volume.id}
      `;
      stub.objects.delete(key);
      const { missing } = yield* backups.checkArchives;
      assert.include(missing, source.id);
      const volumes = yield* Volumes.Volumes;
      const { value } = yield* volumes.get(scene.admin, scene.volume.id);
      assert.include(value.incomplete, { safety: source.id, available: false });
      yield* refuses(backups.restore(scene.admin, source.id, { keepStopped: true }), {
        _tag: "Conflict",
        code: "restore_refused",
      });
      stub.objects.set(key, stored);
      yield* expectValue(backups.checkArchives, { missing: [], found: [source.id] });
      const found = yield* backups.get(scene.admin, source.id);
      assert.strictEqual(found.value.state, "done");
    }),
  );

  it.effect("clears what a killed upload left in a bucket only a failed backup names", () =>
    onNode(function* (scene, backups) {
      const stub = yield* TestS3.stubServer;
      yield* keepIn(scene, stub);
      const { id } = yield* takeBackup(scene, "scheduled");
      yield* write`UPDATE backup SET state = 'failed' WHERE id = ${id}`;
      const ours = yield* keyOf(id);
      for (const key of [ours, "vol_x/notes.tar.zst", "holiday.mp4"]) {
        const initiated = "1969-12-25T22:00:00.000Z";
        stub.uploads.set(key, { key: `node-a/${key}`, initiated, parts: new Map() });
      }
      yield* backups.sweepUploads;
      assert.deepStrictEqual([...stub.uploads.keys()], ["vol_x/notes.tar.zst", "holiday.mp4"]);
    }),
  );

  it.effect("keeps an S3 integration while any backup can still reach it", () =>
    onNode(function* (scene, backups, runner) {
      const stub = yield* TestS3.stubServer;
      yield* keepIn(scene, stub);
      const integrations = yield* Integrations;
      const policies = yield* BackupPolicies;
      const listed = yield* integrations.list(scene.admin, scene.org);
      const bucket = yield* present(listed.value[0]);
      const use = Effect.fn("use")(function* (credential: Redacted.Redacted) {
        const { value } = yield* integrations.list(scene.admin, scene.org);
        const revision = value[0]?.revision ?? 0;
        yield* integrations.update(scene.admin, scene.org, bucket.id, { revision, credential });
      });
      const refused = (detail: string) =>
        Effect.map(Effect.flip(integrations.delete(scene.admin, scene.org, bucket.id)), (error) =>
          assert.include(error, { _tag: "Conflict", detail }),
        );
      const uploading = yield* holdStep(scene, "store");
      const pending = yield* backups.scheduled(scene.volume.id);
      yield* uploading.reached;
      const followed = yield* policies.list(scene.admin, scene.org);
      const { id: policy } = yield* present(followed.value[0]);
      yield* policies.delete(scene.admin, policy, null);
      yield* refused("Still in use: 1 backup is still being made for it.");
      yield* use(Redacted.make("not-the-secret"));
      yield* uploading.release;
      yield* ends(runner.awaitOperation(pending), "failed");
      yield* refused("Still in use: 1 backup is kept in it.");
      // What it wrote is removed through the integration, then the record goes with it.
      yield* use(TestS3.CREDENTIALS.secretAccessKey);
      const now = yield* Clock.currentTimeMillis;
      yield* expectValue(backups.expireFailed(now + 1), 1);
      yield* integrations.delete(scene.admin, scene.org, bucket.id);
    }),
  );

  it.effect("deletes a project only once its backups are gone and finished", () =>
    onNode(function* (scene, backups, runner) {
      const projects = yield* Projects;
      const uploading = yield* holdStep(scene, "store");
      const remove = projects.delete(scene.admin, scene.project.id);
      const { operationId } = yield* backups.backup(scene.admin, scene.volume.id);
      yield* uploading.reached;
      yield* Effect.flatMap(Volumes.Volumes, (volumes) =>
        volumes.delete(scene.admin, scene.volume.id, { deleteBackups: false }),
      );
      const running = yield* Effect.flip(remove);
      assert.include(running.message, "1 unfinished backup, restore or build operation");
      yield* uploading.release;
      yield* ends(runner.awaitOperation(operationId), "done");
      const kept = yield* Effect.flip(remove);
      assert.include(kept.message, "still has 1 backup.");
      const [id] = yield* idsOf(scene);
      yield* backups.delete(scene.admin, yield* present(id));
      yield* remove;
    }),
  );
});

layer(TestStore.platform, { buildPerTest: true })("Backup policies", (it) => {
  it.effect("lets an Owner, person or token, edit them, and nobody with less", () =>
    onNode(function* ({ admin, org, volume }) {
      const policies = yield* BackupPolicies;
      const scope = Access.orgScope(org);
      const as = (roleId: Ids.RoleId) => TestAccess.agent(admin, [{ scope, roleId }]);
      const owner = yield* as(Access.OWNER_ROLE_ID);
      const viewer = yield* as(Access.VIEWER_ROLE_ID);
      const daily = yield* policies.create(owner, org, {
        name: "daily",
        tiers: { daily: 7 },
        destination: LOCAL,
      });
      const operator = yield* TestAccess.join(admin, "omar", scope, Access.OPERATOR_ROLE_ID);
      for (const principal of [viewer, operator.principal]) {
        const input = { tiers: { daily: 1 } };
        for (const edit of [
          Effect.asVoid(policies.create(principal, org, { ...daily, ...input, name: "spare" })),
          Effect.asVoid(
            policies.update(principal, daily.id, { ...input, revision: daily.revision }),
          ),
          Effect.asVoid(policies.delete(principal, daily.id, null)),
        ]) {
          yield* expectValue(TestAccess.refusal(edit), "Forbidden");
        }
      }
      yield* expectValue(
        Effect.map(policies.list(owner, org), ({ value }) => value),
        [daily],
      );
      const weekly = yield* policies.update(owner, daily.id, {
        name: "weekly",
        tiers: { weekly: 4 },
        revision: daily.revision,
      });
      assert.deepInclude(weekly, { name: "weekly", tiers: { weekly: 4 } });
      const other = yield* policies.create(owner, org, { ...weekly, name: "other" });
      const taken = policies.create(owner, org, { ...weekly, name: "other" });
      yield* expectValue(TestAccess.refusal(taken), "Conflict");
      yield* write`UPDATE volume SET backup_policy_id = ${weekly.id}`;
      yield* expectValue(policies.delete(owner, weekly.id, other.id), { reassigned: [volume.id] });
      yield* expectValue(policies.delete(owner, other.id, null), { reassigned: [volume.id] });
      yield* expectValue(TestAccess.select`SELECT backup_policy_id FROM volume`, [[null]]);
    }),
  );

  it.effect("reaches no policy or bucket of another organisation", () =>
    onNode(function* ({ admin, org }) {
      const policies = yield* BackupPolicies;
      const organisations = yield* Organisations;
      const integrations = yield* Integrations;
      const { id: other } = yield* organisations.create(admin, {
        name: "neighbours",
        budget: TestAccess.BUDGET,
      });
      const bucket = yield* integrations.create(admin, other, {
        name: "bucket",
        kind: "s3",
        address: "https://s3.example.com",
        accessKeyId: TestS3.CREDENTIALS.accessKeyId,
        credential: TestS3.CREDENTIALS.secretAccessKey,
      });
      const input = { name: "daily", tiers: { daily: 7 }, destination: LOCAL };
      const ours = yield* policies.create(admin, org, input);
      const theirs = yield* policies.create(admin, other, input);
      yield* refuses(policies.delete(admin, ours.id, theirs.id), { _tag: "NotFound" });
      const destination = {
        kind: "s3" as const,
        integrationId: bucket.id,
        bucket: "backups",
        region: "us-east-1",
        prefix: "",
      };
      yield* refuses(policies.create(admin, org, { ...input, name: "offsite", destination }), {
        _tag: "Invalid",
      });
      const { revision } = ours;
      yield* refuses(policies.update(admin, ours.id, { destination, revision }), {
        _tag: "Invalid",
      });
      const owner = yield* TestAccess.agent(admin, [
        { scope: Access.orgScope(org), roleId: Access.OWNER_ROLE_ID },
      ]);
      yield* expectValue(TestAccess.refusal(policies.delete(owner, theirs.id, null)), "NotFound");
    }),
  );

  it.effect("refuses a bucket prefix that overlaps another policy's on the node", () =>
    onNode(function* ({ admin, org }) {
      const policies = yield* BackupPolicies;
      const organisations = yield* Organisations;
      const integrations = yield* Integrations;
      const { id: other } = yield* organisations.create(admin, {
        name: "neighbours",
        budget: TestAccess.BUDGET,
      });
      const bucketOf = (owner: Ids.OrgId) =>
        integrations.create(admin, owner, {
          name: "bucket",
          kind: "s3",
          address: "https://s3.example.com",
          accessKeyId: TestS3.CREDENTIALS.accessKeyId,
          credential: TestS3.CREDENTIALS.secretAccessKey,
        });
      const ours = yield* bucketOf(org);
      const theirs = yield* bucketOf(other);
      const at = (name: string, prefix: string, { id } = ours, bucket = "backups") => ({
        name,
        tiers: { daily: 1 },
        destination: { kind: "s3" as const, integrationId: id, bucket, region: "eu", prefix },
      });
      const clash = (who: string) => ({
        code: "invalid_backup_policy",
        detail: `${who} already uses this bucket at an overlapping prefix. Use a separate, non-nested prefix for each policy and node.`,
      });
      const first = yield* policies.create(admin, org, at("first", "node-a"));
      for (const prefix of ["node-a/", "node-a/offsite", ""]) {
        const nested = policies.create(admin, org, at("nested", prefix));
        yield* refuses(nested, clash('Backup policy "first"'));
      }
      const foreign = policies.create(admin, other, at("foreign", "node-a/x", theirs));
      yield* refuses(foreign, clash("Another backup policy"));
      yield* policies.create(admin, org, at("elsewhere", "", ours, "archives"));
      const second = yield* policies.create(admin, org, at("second", "node-ab"));
      const { destination } = at("second", "node-a/b");
      const { revision } = second;
      const move = policies.update(admin, second.id, { destination, revision });
      yield* refuses(move, clash('Backup policy "first"'));
      yield* policies.update(admin, first.id, {
        destination: at("first", "node-a/b").destination,
        revision: first.revision,
      });

      // As two policies saved while overlaps were accepted.
      yield* write`
        UPDATE backup_policy SET destination_json = json_set(destination_json, '$.prefix', 'node-a/b')
        WHERE id = ${second.id}
      `;
      const kept = yield* policies.update(admin, second.id, {
        name: "renamed",
        destination,
        revision,
      });
      assert.strictEqual(kept.name, "renamed");
    }),
  );

  it.effect("refuses tiers that never schedule a backup", () =>
    onNode(function* ({ admin, org }) {
      const policies = yield* BackupPolicies;
      const input = { name: "nightly", destination: LOCAL };
      const nightly = yield* policies.create(admin, org, { ...input, tiers: { daily: 7 } });
      for (const tiers of [{ last: 7 }, {}, { daily: 0 }, { last: 3, weekly: 0 }]) {
        const { revision } = nightly;
        yield* expectValue(
          TestAccess.refusal(policies.create(admin, org, { ...input, tiers })),
          "Invalid",
        );
        const updated = policies.update(admin, nightly.id, { tiers, revision });
        yield* expectValue(TestAccess.refusal(updated), "Invalid");
      }
    }),
  );
});
