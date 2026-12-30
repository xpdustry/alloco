/** Copies of `alloco.db` on a real SQLite file: whole, private, pruned, and never lost to a failure. */
import * as NodeFS from "node:fs";

import { Ids } from "@alloco/contract";
import * as Logger from "@alloco/core/observability/Logger.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { BackupStore } from "#backups/store/BackupStore.ts";
import { BackupStoreError } from "#backups/store/BackupStoreErrors.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as OfflineStore from "#store/OfflineStore.ts";
import { ReadSql } from "#store/ReadSql.ts";
import { Secrets } from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteDb } from "#store/WriteDb.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import * as NodeHealth from "./NodeHealth.ts";
import { SystemBackups } from "./SystemBackups.ts";
import * as TestSystem from "./TestSystem.ts";
import { sha256Of } from "./UpdateParts.ts";

const PAGE = 4096;
const decodeRootPage = Schema.decodeUnknownEffect(Schema.Tuple([Schema.Tuple([Schema.Int])]));

/** Zeroes, in the live file, the root page of a table that nothing reads on the way to Node Health. */
const damageLiveStore = Effect.gen(function* () {
  const { sql, filename } = yield* WriteDb;
  yield* sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)");
  const [[rootPage]] = yield* sql
    .unsafe("SELECT rootpage FROM sqlite_schema WHERE name = 'key_patch'")
    .values.pipe(Effect.flatMap(decodeRootPage));
  const file = NodeFS.openSync(filename, "r+");
  NodeFS.writeSync(file, Buffer.alloc(PAGE, 0), 0, PAGE, PAGE * (rootPage - 1));
  NodeFS.closeSync(file);
});

const idsOf = Arr.map(({ id }: { readonly id: string }) => id);

layer(TestStore.platform, { buildPerTest: true })("system backups", (it) => {
  /** A node that keeps `keep` scheduled backups in a directory of its own. */
  const onNode = <A, E, R>(
    test: (context: {
      readonly world: TestLifecycle.World;
      readonly dir: string;
      /** The kind of each backup taken, in order. */
      readonly taken: Queue.Queue<unknown>;
      readonly files: Effect.Effect<ReadonlyArray<string>>;
    }) => Effect.Effect<A, E, R>,
    options: TestSystem.Options & {
      readonly keep?: number;
      readonly held?: Effect.Effect<boolean>;
    } = {},
  ) =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const { keep = 2, held, ...system } = options;
        const fs = yield* FileSystem.FileSystem;
        const dir = `${yield* TestStore.dataDir}/system`;
        const taken = yield* Queue.unbounded<unknown>();
        const logger = Logger.Logger.of({
          emit: (event, { kind }) =>
            event === "system.backup" ? Queue.offer(taken, kind) : Effect.void,
        });
        yield* TestSystem.keepBackups(keep);
        const files = Effect.orDie(fs.readDirectory(dir));
        return yield* test({ world, dir, taken, files }).pipe(
          Effect.provide(
            TestSystem.layer({ ...system, backups: { dir, held } }).pipe(
              Layer.provide(Layer.succeed(Logger.Logger, logger)),
            ),
          ),
        );
      }),
    );

  it.effect("copies alloco.db whole and private, its secrets sealed, for the node admin only", () =>
    onNode(({ world, dir, files }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const backups = yield* SystemBackups;
        const secrets = yield* Secrets;
        const commits = yield* CommitCoordinator;
        const { filename } = yield* WriteDb;
        const before = yield* backups.list(world.admin);
        assert.isEmpty(before);
        const plaintext = "alloco-system-backup-secret";
        yield* commits.commit(
          secrets
            .createVersion({
              scope: `org:${world.org}`,
              keyName: "MARKER",
              plaintext: Redacted.make(plaintext),
            })
            .pipe(Effect.map((result) => ({ result }))),
        );

        const outsider = yield* TestAccess.agent(world.admin, []);
        const unknown = yield* Ids.random("sbk");
        for (const refused of [
          Effect.asVoid(backups.list(outsider)),
          Effect.asVoid(backups.create(outsider)),
          backups.remove(outsider, unknown),
        ]) {
          const error = yield* Effect.flip(refused);
          assert.strictEqual(error._tag, "Forbidden");
        }

        const backup = yield* backups.create(world.admin);
        const copy = `${dir}/${backup.id}.db`;
        // The key ring is not among them.
        const kept = yield* files;
        assert.sameMembers([...kept], [`${backup.id}.db`, `${backup.id}.json`]);
        const bytes = yield* fs.readFile(copy);
        assert.notInclude(new TextDecoder().decode(bytes), plaintext);
        assert.strictEqual(backup.sizeBytes, bytes.length);
        const sha256 = yield* sha256Of(copy);
        assert.strictEqual(backup.sha256, sha256);
        const { mode } = yield* fs.stat(copy);
        assert.strictEqual(mode & 0o777, 0o600);
        const people = yield* OfflineStore.transact(
          copy,
          ReadSql.use((sql) => sql`SELECT username FROM person`),
        );
        assert.deepStrictEqual(people, [{ username: TestAccess.ADMIN.username }]);
        const beside = yield* fs.readDirectory(filename.replace(/\/[^/]+$/u, ""));
        assert.isFalse(beside.some((name) => name.startsWith(".system-backup-")));

        yield* backups.remove(world.admin, backup.id);
        const left = yield* files;
        assert.isEmpty(left);
        const gone = yield* Effect.flip(backups.remove(world.admin, backup.id));
        assert.strictEqual(gone._tag, "NotFound");
        const history =
          yield* TestAccess.select`SELECT verb FROM history_entry WHERE verb LIKE 'system.%'`;
        assert.deepStrictEqual(history, [["system.backup.created"], ["system.backup.deleted"]]);
      }),
    ),
  );

  it.effect("takes one at boot and one a day, pruning only scheduled ones past the count", () =>
    onNode(({ world, taken }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const backups = yield* SystemBackups;
          const manual = yield* backups.create(world.admin);
          yield* Queue.take(taken);
          yield* TestClock.adjust("1 second");
          yield* backups.schedule;
          yield* Queue.take(taken);
          yield* TestClock.adjust("23 hours");
          const early = yield* Queue.size(taken);
          assert.strictEqual(early, 0);
          yield* TestClock.adjust("1 hour");
          const kind = yield* Queue.take(taken);
          assert.strictEqual(kind, "scheduled");

          const later = [];
          for (let n = 0; n < 2; n++) {
            yield* TestClock.adjust("1 second");
            const next = yield* backups.runScheduled;
            later.unshift(next);
          }
          const listed = yield* backups.list(world.admin);
          assert.deepStrictEqual(idsOf(listed), idsOf([...later, manual]));
          const latest = yield* backups.latest;
          assert.deepStrictEqual(latest, Option.fromUndefinedOr(later[0]));
        }),
      ),
    ),
  );

  it.effect("tries again an hour after one failed", () => {
    let isBroken = true;
    const failed = Deferred.makeUnsafe<void>();
    return onNode(
      ({ taken }) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* (yield* SystemBackups).schedule;
            yield* Deferred.await(failed);
            // The hour starts only once the loop sleeps, which it does after the failure.
            yield* TestClock.testClockWith((clock) =>
              Effect.yieldNow.pipe(
                Effect.repeat({
                  until: () => clock.stateUnsafe().sleeps.some(([at]) => at === 3_600_000),
                }),
              ),
            );
            yield* TestClock.adjust("59 minutes");
            isBroken = false;
            yield* TestClock.adjust("1 minute");
            const kind = yield* Queue.take(taken);
            assert.strictEqual(kind, "scheduled");
          }),
        ),
      {
        held: Effect.suspend(() =>
          isBroken
            ? Effect.andThen(Deferred.succeed(failed, undefined), Effect.die("the disk"))
            : Effect.succeed(false),
        ),
      },
    );
  });

  it.effect("takes and prunes nothing scheduled while an update settles, then catches up", () => {
    let settling = true;
    return onNode(
      ({ world, taken }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const backups = yield* SystemBackups;
            const before = yield* backups.runScheduled;
            yield* Queue.take(taken);
            yield* backups.schedule;
            yield* TestClock.adjust("25 hours");
            const kept = yield* backups.list(world.admin);
            assert.deepStrictEqual(idsOf(kept), [before.id]);
            settling = false;
            yield* TestClock.adjust("1 minute");
            yield* Queue.take(taken);
          }),
        ),
      { keep: 1, held: Effect.sync(() => settling) },
    );
  });

  it.effect(
    "keeps no half of a backup it could not write, and lists one it could not remove",
    () => {
      let refused = "";
      const faulty = Layer.effect(
        BackupStore,
        Effect.map(BackupStore, (real) => {
          const failing = (operation: string, key: string) =>
            BackupStoreError.make({ operation, key, detail: "injected" });
          return BackupStore.of({
            ...real,
            put: (destination, key, body, expected) =>
              refused === `put ${key.split(".")[1]}`
                ? failing("put", key)
                : real.put(destination, key, body, expected),
            remove: (destination, key) =>
              refused === `remove ${key.split(".")[1]}`
                ? failing("remove", key)
                : real.remove(destination, key),
          });
        }),
      ).pipe(Layer.provide(TestSystem.store));
      return onNode(
        ({ world, files }) =>
          Effect.gen(function* () {
            const backups = yield* SystemBackups;
            refused = "put json";
            const unwritten = yield* Effect.flip(backups.create(world.admin));
            assert.strictEqual(unwritten._tag, "SystemBackupFailed");
            const none = yield* files;
            assert.isEmpty(none);

            refused = "remove db";
            const backup = yield* backups.create(world.admin);
            const unremoved = yield* Effect.flip(backups.remove(world.admin, backup.id));
            assert.strictEqual(unremoved._tag, "SystemBackupFailed");
            const listed = yield* backups.list(world.admin);
            assert.deepStrictEqual(listed, [backup]);
            refused = "";
            yield* backups.remove(world.admin, backup.id);
          }),
        { store: faulty },
      );
    },
  );

  it.effect("lists no backup whose copy is gone", () =>
    onNode(({ world, dir }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const backups = yield* SystemBackups;
        const gone = yield* backups.create(world.admin);
        const kept = yield* backups.create(world.admin);
        yield* fs.remove(`${dir}/${gone.id}.db`);
        const listed = yield* backups.list(world.admin);
        assert.deepStrictEqual(listed, [kept]);
      }),
    ),
  );

  it.effect("keeps the sound backups and says so when the live database is damaged", () =>
    onNode(
      ({ world, files }) =>
        Effect.gen(function* () {
          const backups = yield* SystemBackups;
          const writeDb = yield* WriteDb;
          const sound = yield* backups.runScheduled;
          const passed = yield* writeDb.integrity;
          assert.deepInclude(passed, { sound: true, depth: "full" });

          yield* damageLiveStore;
          yield* TestClock.adjust("1 second");
          const refused = yield* Effect.flip(backups.runScheduled);
          assert.include(refused.message, "The live database is damaged");
          // One scheduled backup is kept, and it is still the sound one.
          const kept = yield* files;
          assert.sameMembers([...kept], [`${sound.id}.db`, `${sound.id}.json`]);

          const { value } = yield* NodeHealth.read(world.admin);
          const [first] = value.checks;
          assert.deepInclude(first, { id: "store-integrity", status: "degraded" });
          assert.deepInclude(first?.fix ?? [], { command: "alloco recover restore-db" });
        }),
      { keep: 1 },
    ),
  );

  it.effect("does not blame the live database for a copy it cannot read", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const db = yield* WriteDb;
        const backups = yield* SystemBackups;
        const before = yield* db.integrity;
        const refused = yield* Effect.flip(backups.create(world.admin));
        assert.strictEqual(refused._tag, "SystemBackupFailed");
        const after = yield* db.integrity;
        assert.deepStrictEqual(after, before);
      }).pipe(
        Effect.provide(TestSystem.layer()),
        Effect.updateService(WriteDb, (db) => ({
          ...db,
          backup: (file) =>
            db.backup(file).pipe(Effect.tap(() => Effect.sync(() => NodeFS.unlinkSync(file)))),
        })),
      ),
    ),
  );

  it.effect("writes nothing without room for both copies, or on a disk it cannot size", () =>
    onNode(({ world, dir, files }) =>
      Effect.gen(function* () {
        const host = yield* FakeHostControl;
        const backups = yield* SystemBackups;
        const { filename } = yield* WriteDb;
        yield* TestSystem.leaveRoom(NodeFS.statSync(filename).size + 1);
        const refused = yield* Effect.flip(backups.create(world.admin));
        assert.deepInclude(refused, { _tag: "Conflict", code: "node_disk_full" });
        yield* TestSystem.leaveRoom(100 * 1024 * 1024);
        yield* host.setStorage(`/${dir.split("/")[1]}`, Option.none());
        const unsized = yield* Effect.flip(backups.create(world.admin));
        assert.strictEqual(unsized._tag, "SystemBackupFailed");
        const kept = yield* Effect.exit(files);
        assert.strictEqual(kept._tag, "Failure", "the backup directory was never made");
      }),
    ),
  );
});
