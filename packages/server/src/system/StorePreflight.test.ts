/**
 * Boot and `alloco recover restore-db` judge a damaged database alike, and both settle a restore
 * that a crash stopped.
 */
import * as BunSqlite from "bun:sqlite";
import * as NodeFS from "node:fs";

import * as HostLayer from "@alloco/runtime/host/Host.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as Preflight from "#store/Preflight.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import { LATEST_MIGRATION, UPGRADE_FLOOR } from "#store/Schema.ts";
import * as TestStore from "#store/TestStore.ts";

import * as BootGuard from "./BootGuard.ts";
import * as Recovery from "./Recovery.ts";
import { seeded, USERNAME } from "./TestRecovery.ts";
import { sha256Of } from "./UpdateParts.ts";

const platform = Layer.mergeAll(HostLayer.layer(), TestStore.platform);
const PAGE = 4096;

const overwrite = (file: string, offset: number, bytes: Buffer) => {
  const fd = NodeFS.openSync(file, "r+");
  NodeFS.writeSync(fd, bytes, 0, bytes.length, offset);
  NodeFS.closeSync(fd);
};

const shorten = (file: string, bytes: number) =>
  NodeFS.truncateSync(file, NodeFS.statSync(file).size - bytes);

/** Runs `statement`, and gives back the log it was in before the last close folded it in. */
const walOf = (file: string, statement: string) => {
  const db = new BunSqlite.Database(file);
  db.exec("PRAGMA wal_autocheckpoint = 0");
  db.exec(statement);
  const wal = NodeFS.readFileSync(`${file}-wal`);
  db.close();
  return wal;
};

/** Leaves what `statement` commits in the log alone. */
const leaveWal = (file: string, statement: string) => {
  const main = NodeFS.readFileSync(file);
  const wal = walOf(file, statement);
  NodeFS.writeFileSync(file, main);
  NodeFS.writeFileSync(`${file}-wal`, wal, { mode: 0o600 });
};

const usernameIn = (dataDir: string) =>
  TestStore.boot(TestStore.layer(dataDir))(
    ReadDb.use((db) => db.read(ReadSql.use((sql) => sql`SELECT username FROM person`))),
  );

const codesOf = (problems: ReadonlyArray<{ readonly code: string }>) =>
  problems.map((problem) => problem.code);

type Damage = readonly [
  name: string,
  damage: (file: string) => unknown,
  code: Preflight.ProblemCode,
];

const { schema } = UPGRADE_FLOOR;

describe("store preflight", () => {
  it.effect.each<Damage>([
    [
      "with a zeroed page",
      (file) => overwrite(file, PAGE * 5, Buffer.alloc(PAGE)),
      "database-corrupt",
    ],
    ["cut short", (file) => shorten(file, PAGE), "database-corrupt"],
    ["cut inside its last page", (file) => shorten(file, 1), "database-corrupt"],
    [
      "without its header",
      (file) => overwrite(file, 0, Buffer.alloc(100, 1)),
      "database-not-sqlite",
    ],
    ["with nothing past its magic", (file) => NodeFS.truncateSync(file, 50), "database-corrupt"],
    [
      "whose header miscounts its free pages",
      (file) => overwrite(file, 36, Buffer.from([0, 0, 0, 99])),
      "database-corrupt",
    ],
    [
      "that a newer alloco migrated",
      (file) =>
        walOf(
          file,
          `INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${LATEST_MIGRATION + 1}, 'future')`,
        ),
      "schema-newer",
    ],
    [
      "too old for this alloco to upgrade",
      (file) => walOf(file, `DELETE FROM effect_sql_migrations WHERE migration_id >= ${schema}`),
      "schema-older",
    ],
    [
      "of another program",
      (file) => walOf(file, "DELETE FROM installation"),
      "database-not-alloco",
    ],
  ])("boot and restore-db refuse a database %s, naming why and the fix", ([, damage, code]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir } = yield* seeded;
      const live = TestStore.databaseFile(dataDir);
      const damaged = `${dataDir}/damaged.db`;
      yield* fs.copyFile(live, damaged);
      damage(damaged);
      const { problems } = yield* Preflight.vet({
        file: damaged,
        depth: "full",
        keyFile: TestStore.keyFile(dataDir),
      });
      assert.deepStrictEqual(codesOf(problems), [code]);

      const before = yield* sha256Of(live);
      const restore = yield* Effect.flip(
        Recovery.restoreDatabase({ dataDir, backupsDir, volumesDir: dataDir, backup: damaged }),
      );
      assert.strictEqual(restore._tag, "OfflineFailed");
      assert.include(restore.message, "fix: ");
      const after = yield* sha256Of(live);
      assert.strictEqual(after, before);

      yield* fs.rename(damaged, live);
      const refused = yield* Effect.flip(usernameIn(dataDir));
      assert.strictEqual(refused._tag, "StoreUnusable");
      assert.deepStrictEqual("problems" in refused ? codesOf(refused.problems) : [], [code]);
      assert.include(refused.message, "fix: ");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("advises no restore for a log that cannot be read: it says nothing of the file", () =>
    Effect.gen(function* () {
      const { dataDir } = yield* seeded;
      NodeFS.mkdirSync(`${TestStore.databaseFile(dataDir)}-wal`);
      const { problems } = yield* Preflight.check({ dataDir, depth: "quick" });
      assert.deepStrictEqual(codesOf(problems), ["database-unreadable"]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect.each([0, 100])("boots with a checkpoint interrupted %i bytes into a page", (bytes) =>
    Effect.gen(function* () {
      const { dataDir } = yield* seeded;
      const file = TestStore.databaseFile(dataDir);
      const before = NodeFS.statSync(file).size;
      const wal = walOf(file, "UPDATE person SET username = printf('%.65536c', 'x')");
      // The last close folded every page in. The new header stays, the tail is only in the log.
      NodeFS.truncateSync(file, before + bytes);
      NodeFS.writeFileSync(`${file}-wal`, wal, { mode: 0o600 });
      const [row] = yield* usernameIn(dataDir);
      assert.lengthOf(String(row?.["username"]), 65536);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("boot refuses a data directory of another mode than 0700", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir } = yield* seeded;
      yield* fs.chmod(dataDir, 0o755);
      const refused = yield* Effect.flip(usernameIn(dataDir));
      assert.include(refused.message, `chmod 0700 ${dataDir}`);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect(
    "names a database another user owns",
    () =>
      Effect.gen(function* () {
        const { dataDir } = yield* seeded;
        NodeFS.chownSync(TestStore.databaseFile(dataDir), 1003, 1003);
        const { problems } = yield* Preflight.check({ dataDir, depth: "quick" });
        assert.deepStrictEqual(codesOf(problems), ["database-owner"]);
      }).pipe(Effect.scoped, Effect.provide(platform)),
    { tags: ["root"] },
  );

  it.effect("a boot settles a restore-db that stopped before or after its rename", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir, backupId } = yield* seeded;
      const file = TestStore.databaseFile(dataDir);
      const aside = `${file}-wal${Preflight.ASIDE}`;
      // The live log is aside and the staged copy still there: the live database is the one to keep.
      leaveWal(file, "UPDATE person SET username = 'committed-in-wal'");
      yield* fs.rename(`${file}-wal`, aside);
      yield* fs.copyFile(`${backupsDir}/${backupId}.db`, `${dataDir}/${Preflight.STAGED}`);
      const kept = yield* usernameIn(dataDir);
      assert.deepStrictEqual(kept, [{ username: "committed-in-wal" }]);
      // The staged copy is in place: the old log belongs to nothing.
      yield* fs.writeFileString(aside, "the old live log");
      yield* usernameIn(dataDir);
      const left = yield* Preflight.swapLeftovers(dataDir);
      assert.isEmpty(left);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("never replays an earlier restore's log, and restores the one of a kept database", () =>
    Effect.gen(function* () {
      const { dataDir, backupsDir, backupId } = yield* seeded;
      const restore = (backup: string) =>
        Recovery.restoreDatabase({ dataDir, backupsDir, volumesDir: dataDir, backup });
      const staged = `${dataDir}/${Preflight.STAGED}`;
      NodeFS.copyFileSync(`${backupsDir}/${backupId}.db`, staged);
      leaveWal(staged, "UPDATE person SET username = 'leftover'");
      NodeFS.unlinkSync(staged);
      leaveWal(TestStore.databaseFile(dataDir), "UPDATE person SET username = 'in-wal'");
      const { previous } = yield* restore(backupId);
      const restored = yield* usernameIn(dataDir);
      assert.deepStrictEqual(restored, [{ username: USERNAME }]);
      yield* restore(previous ?? "");
      const back = yield* usernameIn(dataDir);
      assert.deepStrictEqual(back, [{ username: "in-wal" }]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("starts no new installation where an old one's data directory went", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { backupsDir, backupId } = yield* seeded;
      const root = yield* TestStore.dataDir;
      const dataDir = `${root}/unmounted`;
      const boot = (systemBackupsDir: string) =>
        BootGuard.layer({ dataDir, updateId: undefined, systemBackupsDir }).pipe(
          Layer.build,
          Effect.scoped,
        );
      const refusal = (dir: string) => Effect.map(Effect.flip(boot(dir)), ({ message }) => message);
      const missing = yield* refusal(backupsDir);
      assert.include(missing, `alloco recover restore-db --backup ${backupId}`);
      const isMade = yield* fs.exists(dataDir);
      assert.isFalse(isMade, "nothing was made in its place");
      yield* fs.makeDirectory(dataDir, { mode: 0o700 });
      yield* fs.writeFile(TestStore.databaseFile(dataDir), new Uint8Array());
      const emptied = yield* refusal(backupsDir);
      assert.include(emptied, "not mounted");
      yield* fs.writeFileString(`${backupsDir}/${backupId}.json`, "{");
      const damaged = yield* refusal(backupsDir);
      assert.include(damaged, `${backupId}.json`);
      const unlistable = yield* refusal(`${backupsDir}/${backupId}.db`);
      assert.include(unlistable, "cannot tell whether");
      // With no backups anywhere, it is a new node.
      yield* boot(root);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});
