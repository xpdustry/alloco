/**
 * One answer to "can this binary open and trust this database": boot, `alloco recover doctor`
 * and `alloco recover restore-db` judge every damaged database alike, and say why.
 */
import * as BunSqlite from "bun:sqlite";
import * as NodeFS from "node:fs";

import { Host } from "@alloco/runtime/host/Host.ts";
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
import * as Doctor from "./Doctor.ts";
import * as Recovery from "./Recovery.ts";
import { seeded, USERNAME } from "./TestRecovery.ts";
import { sha256Of } from "./UpdateParts.ts";

const platform = Layer.mergeAll(HostLayer.layer(), TestStore.platform);

const PAGE = 4096;

const overwrite = (file: string, offset: number, bytes: Buffer) => {
  const fd = NodeFS.openSync(file, "r+");
  try {
    NodeFS.writeSync(fd, bytes, 0, bytes.length, offset);
  } finally {
    NodeFS.closeSync(fd);
  }
};

const withSqlite = (file: string, statement: string) => {
  const db = new BunSqlite.Database(file);
  try {
    db.exec(statement);
  } finally {
    db.close();
  }
};

const leaveWal = (file: string, statement: string) => {
  const main = NodeFS.readFileSync(file);
  const db = new BunSqlite.Database(file);
  let wal: Buffer;
  try {
    db.exec("PRAGMA wal_autocheckpoint = 0");
    db.exec(statement);
    wal = NodeFS.readFileSync(`${file}-wal`);
  } finally {
    db.close();
  }
  NodeFS.writeFileSync(file, main);
  NodeFS.writeFileSync(`${file}-wal`, wal, { mode: 0o600 });
};

/** Each way a database file goes bad, and the problem every caller must name for it. */
const damages: ReadonlyArray<
  readonly [name: string, damage: (file: string) => void, code: Preflight.ProblemCode]
> = [
  [
    "a page in the middle zeroed",
    (file) => overwrite(file, PAGE * 5, Buffer.alloc(PAGE, 0)),
    "database-corrupt",
  ],
  [
    "cut short",
    (file) => NodeFS.truncateSync(file, NodeFS.statSync(file).size - PAGE),
    "database-torn",
  ],
  [
    "cut in the middle of the second page",
    (file) => NodeFS.truncateSync(file, PAGE + 123),
    "database-torn",
  ],
  [
    "its header overwritten",
    (file) => overwrite(file, 0, Buffer.alloc(100, 0x41)),
    "database-not-sqlite",
  ],
  [
    "migrated by a newer alloco",
    (file) =>
      withSqlite(
        file,
        `INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${LATEST_MIGRATION + 1}, 'future')`,
      ),
    "schema-newer",
  ],
  [
    "older than the oldest this alloco upgrades",
    (file) =>
      withSqlite(
        file,
        `DELETE FROM effect_sql_migrations WHERE migration_id >= ${UPGRADE_FLOOR.schema}`,
      ),
    "schema-older",
  ],
  [
    "not an alloco database",
    (file) => withSqlite(file, "DELETE FROM installation"),
    "database-not-alloco",
  ],
];

const codesOf = (problems: ReadonlyArray<{ readonly code: string }>) =>
  problems.map((problem) => problem.code);

describe("store preflight", () => {
  it.effect.each(damages)(
    "boot, doctor and restore-db all refuse a database %s, naming why and the fix",
    ([, damage, code]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { dataDir, backupsDir } = yield* seeded;
        const live = TestStore.databaseFile(dataDir);
        const damaged = `${dataDir}/damaged.db`;
        yield* fs.copyFile(live, damaged);
        damage(damaged);

        // restore-db refuses it as a backup, leaving the live store as it was.
        const before = yield* sha256Of(live);
        const restore = yield* Effect.flip(
          Recovery.restoreDatabase({ dataDir, backupsDir, volumesDir: dataDir, backup: damaged }),
        );
        assert.strictEqual(restore._tag, "RecoveryRefused");
        assert.include(restore.message, "fix: ");
        if (code === "schema-older") {
          const release = `install alloco ${UPGRADE_FLOOR.release}, restore this backup with it`;
          assert.include(restore.message, release);
        }
        const after = yield* sha256Of(live);
        assert.strictEqual(after, before);
        const vetted = yield* Preflight.vet({
          file: damaged,
          depth: "full",
          keyFile: TestStore.keyFile(dataDir),
        });
        assert.deepStrictEqual(codesOf(vetted.problems), [code]);

        // The same file as the live store: doctor names it, and boot refuses it for that reason.
        yield* fs.rename(damaged, live);
        const doctor = yield* Doctor.examine({ dataDir, backupsDir });
        assert.deepStrictEqual(codesOf(doctor.problems), [code]);
        const refused = yield* Effect.void.pipe(
          TestStore.boot(TestStore.layer(dataDir)),
          Effect.flip,
        );
        assert.strictEqual(refused._tag, "StoreUnusable");
        assert.deepStrictEqual("problems" in refused ? codesOf(refused.problems) : [], [code]);
        assert.include(refused.message, "fix: ");
        assert.include(refused.message, "alloco recover doctor");
      }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect.each(["absent", "empty", "another page"])(
    "refuses a partial last page when its WAL is %s",
    (kind) =>
      Effect.gen(function* () {
        const { dataDir } = yield* seeded;
        const file = TestStore.databaseFile(dataDir);
        withSqlite(file, "CREATE TABLE payload AS SELECT randomblob(65536) AS data");
        const size = NodeFS.statSync(file).size;
        if (kind === "another page") leaveWal(file, "PRAGMA user_version = 1");
        if (kind === "empty") NodeFS.writeFileSync(`${file}-wal`, "");
        NodeFS.truncateSync(file, size - 1);
        for (const depth of ["quick", "full"] as const) {
          const report = yield* Preflight.check({ dataDir, depth });
          assert.deepStrictEqual(codesOf(report.problems), ["database-torn"]);
        }
      }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("reports an inaccessible WAL without recommending a restore", () =>
    Effect.gen(function* () {
      const { dataDir } = yield* seeded;
      const file = TestStore.databaseFile(dataDir);
      NodeFS.truncateSync(file, NodeFS.statSync(file).size - PAGE);
      NodeFS.mkdirSync(`${file}-wal`);
      const report = yield* Preflight.check({ dataDir, depth: "quick" });
      assert.deepStrictEqual(codesOf(report.problems), ["database-unreadable"]);
      assert.include(report.problems[0]?.fix ?? "", "free space");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("never replays a previous restore's WAL onto a verified backup", () =>
    Effect.gen(function* () {
      const { dataDir, backupsDir, backupId } = yield* seeded;
      const staged = `${dataDir}/${Preflight.STAGED}`;
      NodeFS.copyFileSync(`${backupsDir}/${backupId}.db`, staged);
      leaveWal(staged, "UPDATE person SET username = 'leftover'");
      NodeFS.unlinkSync(staged);
      yield* Recovery.restoreDatabase({
        dataDir,
        backupsDir,
        volumesDir: dataDir,
        backup: backupId,
      });
      const rows = yield* TestStore.boot(TestStore.layer(dataDir))(
        ReadDb.use((db) => db.read(ReadSql.use((sql) => sql`SELECT username FROM person`))),
      );
      assert.deepStrictEqual(rows, [{ username: USERNAME }]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("restores the commits in a before-restore file's WAL", () =>
    Effect.gen(function* () {
      const { dataDir, backupsDir, backupId } = yield* seeded;
      const file = TestStore.databaseFile(dataDir);
      leaveWal(file, "UPDATE person SET username = 'in-wal'");
      const restore = (backup: string) =>
        Recovery.restoreDatabase({ dataDir, backupsDir, volumesDir: dataDir, backup });
      const { previous } = yield* restore(backupId);
      assert.isNotNull(previous);
      yield* restore(previous ?? "");
      const rows = yield* TestStore.boot(TestStore.layer(dataDir))(
        ReadDb.use((db) => db.read(ReadSql.use((sql) => sql`SELECT username FROM person`))),
      );
      assert.deepStrictEqual(rows, [{ username: "in-wal" }]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("asks to check a broken copy again while the node holds the store", () =>
    Effect.gen(function* () {
      const { dataDir, backupsDir } = yield* seeded;
      const host = yield* Host;
      yield* host.acquireStoreLock(`${dataDir}/store.lock`);
      overwrite(TestStore.databaseFile(dataDir), PAGE * 5, Buffer.alloc(PAGE));
      const report = yield* Doctor.examine({ dataDir, backupsDir });
      assert.deepStrictEqual(codesOf(report.problems), ["database-unreadable"]);
      assert.include(report.problems[0]?.fix ?? "", "stopped");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect.each([0, 100])("boots with a checkpoint interrupted %i bytes into a page", (bytes) =>
    Effect.gen(function* () {
      const { dataDir, backupsDir } = yield* seeded;
      const file = TestStore.databaseFile(dataDir);
      const before = NodeFS.statSync(file).size;
      const db = new BunSqlite.Database(file);
      const wal = yield* Effect.sync(() => {
        db.exec("PRAGMA wal_autocheckpoint = 0");
        db.exec("CREATE TABLE payload AS SELECT zeroblob(65536) AS data");
        return NodeFS.readFileSync(`${file}-wal`);
      }).pipe(Effect.ensuring(Effect.sync(() => db.close())));
      // The last close checkpointed every page. Leave the new header but the tail only in the WAL.
      NodeFS.truncateSync(file, before + bytes);
      NodeFS.writeFileSync(`${file}-wal`, wal, { mode: 0o600 });
      const doctor = yield* Doctor.examine({ dataDir, backupsDir });
      assert.deepStrictEqual(doctor.problems, []);
      const rows = yield* TestStore.boot(TestStore.layer(dataDir))(
        ReadDb.use((db) =>
          db.read(ReadSql.use((sql) => sql`SELECT length(data) AS n FROM payload`)),
        ),
      );
      assert.deepStrictEqual(rows, [{ n: 65536 }]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("finds a sound directory sound, at boot and in doctor", () =>
    Effect.gen(function* () {
      const { dataDir, backupsDir } = yield* seeded;
      const doctor = yield* Doctor.examine({ dataDir, backupsDir });
      assert.deepStrictEqual(doctor.problems, []);
      assert.strictEqual(doctor.database.schemaVersion, LATEST_MIGRATION);
      yield* TestStore.boot(TestStore.layer(dataDir))(Effect.void);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("names a data directory mode boot refuses, with the chmod that fixes it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir } = yield* seeded;
      yield* fs.chmod(dataDir, 0o755);
      const doctor = yield* Doctor.examine({ dataDir, backupsDir });
      const refused = yield* Effect.void.pipe(
        TestStore.boot(TestStore.layer(dataDir)),
        Effect.flip,
      );
      yield* fs.chmod(dataDir, 0o700);
      assert.deepStrictEqual(codesOf(doctor.problems), ["data-directory-mode"]);
      assert.strictEqual(doctor.problems[0]?.fix, `chmod 0700 ${dataDir}`);
      assert.deepStrictEqual("problems" in refused ? codesOf(refused.problems) : [], [
        "data-directory-mode",
      ]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("a normal boot settles a restore-db that stopped between its two renames", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir, backupId } = yield* seeded;
      const file = TestStore.databaseFile(dataDir);
      // A committed row only the live log holds.
      const source = new BunSqlite.Database(file);
      const captured = yield* Effect.gen(function* () {
        source.exec("PRAGMA wal_autocheckpoint = 0");
        source.exec("UPDATE person SET username = 'committed-in-wal'");
        return yield* Effect.all([fs.readFile(file), fs.readFile(`${file}-wal`)], {
          concurrency: 1,
        });
      }).pipe(Effect.ensuring(Effect.sync(() => source.close())));
      yield* fs.writeFile(file, captured[0]);
      // restore-db died after moving the live log aside, before renaming its staged copy in.
      yield* fs.remove(`${file}-wal`, { force: true });
      yield* fs.remove(`${file}-shm`, { force: true });
      yield* fs.writeFile(`${file}-wal${Preflight.ASIDE}`, captured[1]);
      yield* fs.copyFile(`${backupsDir}/${backupId}.db`, `${dataDir}/${Preflight.STAGED}`);
      const doctor = yield* Doctor.examine({ dataDir, backupsDir });
      assert.deepStrictEqual(codesOf(doctor.problems), ["swap-unfinished"]);

      const store = TestStore.layer(dataDir).pipe(
        Layer.provide(BootGuard.layer({ dataDir, updateId: undefined })),
      );
      const names = yield* TestStore.boot(store)(
        ReadDb.use((readDb) => readDb.read(ReadSql.use((sql) => sql`SELECT username FROM person`))),
      );
      assert.deepStrictEqual(names, [{ username: "committed-in-wal" }]);
      const left = yield* Preflight.swapLeftovers(dataDir);
      assert.deepStrictEqual(left, []);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("a boot finishes the cleanup of a restore-db that stopped after its rename", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir } = yield* seeded;
      const file = TestStore.databaseFile(dataDir);
      // The restored file is in place; the old live log left aside belongs to nothing.
      yield* fs.writeFileString(`${file}-wal${Preflight.ASIDE}`, "the old live log");
      yield* TestStore.boot(TestStore.layer(dataDir))(Effect.void);
      const left = yield* Preflight.swapLeftovers(dataDir);
      assert.deepStrictEqual(left, []);
      const doctor = yield* Doctor.examine({ dataDir, backupsDir });
      assert.deepStrictEqual(doctor.problems, []);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("refuses to start a new installation where an old one's data directory went", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { backupsDir, backupId } = yield* seeded;
      const root = yield* TestStore.dataDir;
      const dataDir = `${root}/unmounted`;
      const guard = BootGuard.layer({ dataDir, updateId: undefined, systemBackupsDir: backupsDir });
      const refused = yield* guard.pipe(Layer.build, Effect.scoped, Effect.flip);
      assert.strictEqual(refused._tag, "BootRefused");
      assert.include(refused.message, "not mounted");
      assert.include(refused.message, `alloco recover restore-db --backup ${backupId}`);
      const made = yield* fs.exists(dataDir);
      assert.isFalse(made, "nothing was made in its place");
      // An empty directory where the mount should be is refused alike.
      yield* fs.makeDirectory(dataDir, { mode: 0o700 });
      const emptied = yield* guard.pipe(Layer.build, Effect.scoped, Effect.flip);
      assert.strictEqual(emptied._tag, "BootRefused");
      // With no backups anywhere, it is a new node.
      const fresh = BootGuard.layer({ dataDir, updateId: undefined, systemBackupsDir: root });
      yield* Layer.build(fresh).pipe(Effect.scoped);
      const doctor = yield* Doctor.examine({ dataDir, backupsDir });
      assert.deepStrictEqual(codesOf(doctor.problems), ["database-missing"]);
      assert.include(doctor.problems[0]?.what, "not mounted");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("refuses a new installation beside backups it cannot read, and doctor names them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { backupsDir, backupId } = yield* seeded;
      yield* fs.writeFileString(`${backupsDir}/${backupId}.json`, "{");
      const dataDir = `${yield* TestStore.dataDir}/unmounted`;
      const refusalOver = (systemBackupsDir: string) =>
        BootGuard.layer({ dataDir, updateId: undefined, systemBackupsDir }).pipe(
          Layer.build,
          Effect.scoped,
          Effect.flip,
        );
      const damaged = yield* refusalOver(backupsDir);
      assert.strictEqual(damaged._tag, "BootRefused");
      assert.include(damaged.message, `${backupId}.json`);
      const unlistable = yield* refusalOver(`${backupsDir}/${backupId}.db`);
      assert.strictEqual(unlistable._tag, "BootRefused");
      yield* fs.makeDirectory(dataDir, { mode: 0o700 });
      const doctor = yield* Doctor.examine({ dataDir, backupsDir });
      assert.deepStrictEqual(codesOf(doctor.problems), [
        "database-missing",
        "backup-manifest-unreadable",
      ]);
      assert.include(doctor.problems[0]?.what, "not mounted");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("names a data directory alloco could not write, as boot would", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir } = yield* seeded;
      yield* fs.chmod(dataDir, 0o500);
      const doctor = yield* Doctor.examine({ dataDir, backupsDir });
      const refused = yield* Effect.void.pipe(
        TestStore.boot(TestStore.layer(dataDir)),
        Effect.flip,
      );
      yield* fs.chmod(dataDir, 0o700);
      assert.deepStrictEqual(codesOf(doctor.problems), ["data-directory-mode"]);
      assert.deepStrictEqual("problems" in refused ? codesOf(refused.problems) : [], [
        "data-directory-mode",
      ]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("names an update or install holding the updater lock, but not a stale lock file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const host = yield* Host;
      const { dataDir, backupsDir } = yield* seeded;
      yield* fs.writeFileString(`${dataDir}/updater.lock`, "999999999\n");
      const stale = yield* Doctor.examine({ dataDir, backupsDir });
      assert.deepStrictEqual(stale.problems, []);
      const held = yield* Effect.scoped(
        Effect.andThen(
          host.acquireStoreLock(`${dataDir}/updater.lock`),
          Doctor.examine({ dataDir, backupsDir }),
        ),
      );
      assert.strictEqual(held.updaterLock, "held");
      assert.deepStrictEqual(codesOf(held.problems), ["updater-lock-held"]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("reports a missing volume directory only after it was prepared", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir } = yield* seeded;
      const volumes = yield* TestStore.dataDir;
      const directory = `${volumes}/vol_1.val_1`;
      withSqlite(
        TestStore.databaseFile(dataDir),
        `INSERT INTO organisation (id, name, created_at, updated_at) VALUES ('org_1', 'o', 0, 0);
         INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
           VALUES ('prj_1', 'org_1', 'p', '10.0.0.0/24', 0, 0);
         INSERT INTO volume (id, project_id, name, cap_bytes, created_at, updated_at)
           VALUES ('vol_1', 'prj_1', 'v', 0, 0, 0);
         INSERT INTO volume_allocation (id, volume_id, directory, created_at)
           VALUES ('val_1', 'vol_1', '${directory}', 0);`,
      );
      const pending = yield* Doctor.examine({ dataDir, backupsDir });
      assert.deepStrictEqual(pending.volumes, { checked: 0, missing: 0 });
      assert.deepStrictEqual(pending.problems, []);
      withSqlite(
        TestStore.databaseFile(dataDir),
        `UPDATE volume_allocation SET preparation_json = '{"directory":true}' WHERE id = 'val_1'`,
      );
      const missing = yield* Doctor.examine({ dataDir, backupsDir });
      assert.deepStrictEqual(codesOf(missing.problems), ["volume-directory-missing"]);
      assert.deepStrictEqual(missing.volumes, { checked: 1, missing: 1 });
      yield* fs.makeDirectory(directory);
      const present = yield* Doctor.examine({ dataDir, backupsDir });
      assert.deepStrictEqual(present.problems, []);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("doctor names a backup whose copy is gone, and the command that unlists it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir, backupId } = yield* seeded;
      yield* fs.remove(`${backupsDir}/${backupId}.db`);
      const doctor = yield* Doctor.examine({ dataDir, backupsDir });
      assert.deepStrictEqual(codesOf(doctor.problems), ["backup-archive-missing"]);
      assert.strictEqual(doctor.problems[0]?.fix, `rm ${backupsDir}/${backupId}.json`);
      assert.strictEqual(doctor.backups[0]?.archive, "missing");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});
