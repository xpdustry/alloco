import { Access, FileMode, ShortIds } from "@alloco/contract";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as HostLayer from "@alloco/runtime/host/Host.ts";
import { HostFsError, QuotaUnavailable } from "@alloco/runtime/host/HostErrors.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Credentials from "#access/CredentialSecrets.ts";
import { CHEAP_PASSWORD_HASH } from "#access/TestAccess.ts";
import * as VolumeQuota from "#storage/VolumeQuota.ts";
import * as IdCounter from "#store/IdCounter.ts";
import * as OfflineStore from "#store/OfflineStore.ts";
import * as Preflight from "#store/Preflight.ts";
import { ReadSql } from "#store/ReadSql.ts";
import { LATEST_MIGRATION, UPGRADE_FLOOR } from "#store/Schema.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as BootGuard from "./BootGuard.ts";
import * as Doctor from "./Doctor.ts";
import { storageHeadroom } from "./HostChecks.ts";
import * as Recovery from "./Recovery.ts";
import { PERSON_ID, seeded, sessionsOpen, USERNAME, withDatabase, yields } from "./TestRecovery.ts";
import * as TestUpdateRecord from "./TestUpdateRecord.ts";
import { holdUpdaterLock, sha256Of } from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

const platform = Layer.mergeAll(HostLayer.layer(), TestStore.platform);

const holdingLock = (dataDir: string) =>
  Effect.flatMap(Host, (host) => host.acquireStoreLock(`${dataDir}/store.lock`));

const refusal = Effect.fn("refusal")(function* <
  A,
  E extends { readonly _tag: string; readonly message: string },
  R,
>(effect: Effect.Effect<A, E, R>, includes: string) {
  const error = yield* Effect.flip(effect);
  assert.strictEqual(error._tag, "RecoveryRefused");
  assert.include(error.message, includes);
});

const decodePerson = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ password_hash: Schema.String, disabled_at: Schema.NullOr(Schema.Int) }),
  ),
);

/** One update's record, at `stage`. */
const record = (stage: UpdateRecord.Stage): UpdateRecord.UpdateRecord => ({
  updateId: "upd-1",
  stage,
  from: {
    containerId: ContainerId.make("old"),
    name: "alloco",
    image: "img@sha256:old",
    imageId: ImageId.make(`sha256:${"0".repeat(64)}`),
    digest: null,
  },
  to: { image: "img@sha256:new", version: "0.1.0", digest: "sha256:new" },
  imageId: ImageId.make(`sha256:${"a".repeat(64)}`),
  settingsFile: "/data/launch.json",
  backup: null,
  failure: null,
  startedAt: 1,
  updatedAt: 1,
});

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

describe("recover reset-password", () => {
  it.effect(
    "sets the hash, signs the account out everywhere, enables it and makes it Node Admin",
    () =>
      Effect.gen(function* () {
        const { dataDir } = yield* seeded;
        yield* yields(sessionsOpen(dataDir), 2);
        const reset = yield* Recovery.resetPassword({
          dataDir,
          username: USERNAME,
          password: Redacted.make("correct horse battery staple"),
          passwordHash: CHEAP_PASSWORD_HASH,
        });
        assert.deepStrictEqual(reset, {
          personId: PERSON_ID,
          reenabled: true,
          madeNodeAdmin: true,
          sessionsRevoked: 2,
        });
        yield* yields(sessionsOpen(dataDir), 0);
        const verified = yield* withDatabase(
          dataDir,
          ReadSql.use((sql) =>
            Effect.gen(function* () {
              const [person] = yield* sql`
            SELECT password_hash, disabled_at FROM person WHERE id = ${PERSON_ID}
          `.pipe(Effect.flatMap(decodePerson));
              const history = yield* sql<{ readonly verb: string; readonly actor: string }>`
            SELECT verb, actor FROM history_entry
          `;
              const memberships = yield* sql<{ readonly scope: string; readonly role_id: string }>`
            SELECT scope, role_id FROM membership WHERE person_id = ${PERSON_ID}
          `;
              return { person, history, memberships };
            }),
          ),
        );
        assert.isNull(verified.person?.disabled_at);
        assert.deepStrictEqual(verified.history, [
          { verb: "person.passwordReset", actor: "system" },
        ]);
        assert.deepStrictEqual(verified.memberships, [
          { scope: Access.NODE_SCOPE, role_id: Access.NODE_ADMIN_ROLE_ID },
        ]);
        const again = yield* Recovery.resetPassword({
          dataDir,
          username: USERNAME,
          password: Redacted.make("correct horse battery staple"),
          passwordHash: CHEAP_PASSWORD_HASH,
        });
        assert.deepStrictEqual(again, {
          personId: PERSON_ID,
          reenabled: false,
          madeNodeAdmin: false,
          sessionsRevoked: 0,
        });
        const matches = yield* TestStore.boot(
          Credentials.layer().pipe(Layer.provideMerge(TestStore.layer(dataDir))),
        )(
          Effect.flatMap(Credentials.Credentials, (credentials) =>
            credentials.verifyPassword(
              Redacted.make("correct horse battery staple"),
              verified.person?.password_hash ?? "",
            ),
          ),
        );
        assert.isTrue(matches);
      }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("refuses while an alloco holds the store lock, and for an unknown account", () =>
    Effect.gen(function* () {
      const { dataDir } = yield* seeded;
      const password = Redacted.make("whatever");
      yield* Effect.scoped(
        Effect.andThen(
          holdingLock(dataDir),
          refusal(Recovery.resetPassword({ dataDir, username: USERNAME, password }), "Stop it"),
        ),
      );
      yield* yields(sessionsOpen(dataDir), 2);
      yield* refusal(
        Recovery.resetPassword({ dataDir, username: "nobody", password }),
        "no account is named nobody",
      );
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("refuses while an update is unsettled, whose rollback would undo the reset", () =>
    Effect.gen(function* () {
      const { dataDir } = yield* seeded;
      const before = yield* sha256Of(`${dataDir}/alloco.db`);
      const reset = Recovery.resetPassword({
        dataDir,
        username: USERNAME,
        password: Redacted.make("whatever"),
      });
      yield* TestUpdateRecord.write(dataDir, record("running"));
      yield* refusal(reset, `move ${dataDir}/update.json aside and run this again`);
      yield* yields(sha256Of(`${dataDir}/alloco.db`), before);
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(`${dataDir}/${UpdateRecord.DATABASE_COPY}`, "");
      yield* TestUpdateRecord.write(dataDir, {
        ...record("done"),
        backup: { database: "0", settings: "0" },
      });
      yield* refusal(reset, "Run `alloco update resume` to finish it first");
      yield* yields(sha256Of(`${dataDir}/alloco.db`), before);
      // One that only a later release can finish is not given up either.
      const state = { format: 99, _tag: "Unheard" };
      const later = yield* encodeJson({ release: "2999.1.0", updatedAt: 1, state });
      yield* fs.writeFileString(`${dataDir}/update.json`, later);
      const said = yield* Effect.flip(reset);
      assert.include(said.message, "belongs to alloco 2999.1.0");
      assert.notInclude(said.message, "aside");
      yield* TestUpdateRecord.write(dataDir, record("rolled_back"));
      yield* reset;
      yield* yields(sessionsOpen(dataDir), 0);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});

describe("recover restore-db", () => {
  /** A change made after the backup, so a restore shows. */
  const changeSinceBackup = (dataDir: string) =>
    withDatabase(
      dataDir,
      WriteSql.use((sql) => sql`UPDATE person SET username = 'changed'`),
    );

  it.effect("replaces alloco.db with a vetted backup, keeping the database it replaced", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir, backupId, backupSha256 } = yield* seeded;
      yield* changeSinceBackup(dataDir);
      yield* fs.writeFileString(`${dataDir}/alloco.db-wal`, "");
      yield* fs.writeFileString(`${dataDir}/alloco.db-shm`, "stale");
      const restored = yield* Recovery.restoreDatabase({
        dataDir,
        backupsDir,
        volumesDir: dataDir,
        backup: backupId,
      });
      assert.strictEqual(restored.sha256, backupSha256);
      yield* yields(sha256Of(`${dataDir}/alloco.db`), backupSha256);
      yield* yields(
        Effect.forEach(
          ["alloco.db-wal", "alloco.db-shm", "restore.alloco.db"],
          (file) => fs.exists(`${dataDir}/${file}`),
          { concurrency: 1 },
        ),
        [false, false, false],
      );
      assert.isNotNull(restored.previous);
      yield* yields(fs.exists(restored.previous ?? ""), true);
      const names = yield* withDatabase(
        dataDir,
        ReadSql.use((sql) => sql<{ readonly username: string }>`SELECT username FROM person`),
      );
      assert.deepStrictEqual(names, [{ username: USERNAME }]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("names the installation a restore replaced, and only when it is another one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const original = yield* seeded;
      const same = yield* Recovery.restoreDatabase({
        dataDir: original.dataDir,
        backupsDir: original.backupsDir,
        volumesDir: original.dataDir,
        backup: original.backupId,
      });
      assert.isNull(same.replaced);
      // A fresh install on another host, its store replaced by the first one's, key and all.
      const fresh = yield* seeded;
      // Seeded stores share one template's installation: this one is its own.
      yield* withDatabase(
        fresh.dataDir,
        WriteSql.use((sql) => sql`UPDATE installation SET id = 'ins_00000000000000000000000002'`),
      );
      yield* OfflineStore.checkpoint(`${fresh.dataDir}/alloco.db`);
      const freshInstallation = yield* Preflight.check({
        dataDir: fresh.dataDir,
        depth: "quick",
        snapshotDir: yield* fs.makeTempDirectoryScoped({ prefix: "alloco-test-" }),
      });
      yield* fs.remove(`${fresh.dataDir}/master.key`);
      yield* fs.copyFile(`${original.dataDir}/master.key`, `${fresh.dataDir}/master.key`);
      const moved = yield* Recovery.restoreDatabase({
        dataDir: fresh.dataDir,
        backupsDir: original.backupsDir,
        volumesDir: fresh.dataDir,
        backup: original.backupId,
      });
      assert.strictEqual(moved.replaced, freshInstallation.inspection?.installationId);
      assert.notStrictEqual(moved.replaced, moved.installationId);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("restores over a database SQLite cannot open, keeping it and its log as found", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir, backupId, backupSha256 } = yield* seeded;
      yield* fs.writeFileString(`${dataDir}/alloco.db`, "not a database, torn mid-write");
      yield* fs.writeFileString(`${dataDir}/alloco.db-wal`, "a log nobody can replay");
      const restored = yield* Recovery.restoreDatabase({
        dataDir,
        backupsDir,
        volumesDir: dataDir,
        backup: backupId,
      });
      yield* yields(sha256Of(`${dataDir}/alloco.db`), backupSha256);
      const previous = restored.previous ?? "";
      yield* yields(fs.readFileString(previous), "not a database, torn mid-write");
      yield* yields(fs.readFileString(`${previous}-wal`), "a log nobody can replay");
      yield* yields(fs.exists(`${dataDir}/alloco.db-wal`), false);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("leaves the live database, log and index intact when a restore cannot finish", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const host = yield* Host;
      const { dataDir, backupsDir, backupId, backupSha256 } = yield* seeded;
      yield* changeSinceBackup(dataDir);
      yield* fs.writeFileString(`${dataDir}/alloco.db-wal`, "the live log");
      yield* fs.writeFileString(`${dataDir}/alloco.db-shm`, "the live index");
      const live = yield* Effect.forEach(
        ["alloco.db", "alloco.db-wal", "alloco.db-shm"],
        (file) => sha256Of(`${dataDir}/${file}`),
        { concurrency: 1 },
      );
      // The disk fills up writing the staged copy, then while keeping the database it replaces.
      for (const failing of ["restore.alloco.db", "alloco.db.before-restore-"]) {
        const full = Layer.succeed(
          Host,
          Host.of({
            ...host,
            writeStreamToFile: (root, relPath, content, options) =>
              relPath.startsWith(failing)
                ? HostFsError.make({ operation: "write", path: relPath, detail: "ENOSPC" })
                : host.writeStreamToFile(root, relPath, content, options),
          }),
        );
        const failed = yield* Effect.flip(
          Recovery.restoreDatabase({
            dataDir,
            backupsDir,
            volumesDir: dataDir,
            backup: backupId,
          }).pipe(Effect.provide(full)),
        );
        assert.strictEqual(failed._tag, "HostFsError");
        yield* yields(
          Effect.forEach(
            ["alloco.db", "alloco.db-wal", "alloco.db-shm"],
            (file) => sha256Of(`${dataDir}/${file}`),
            { concurrency: 1 },
          ),
          live,
        );
      }
      // Then the last step, the rename over alloco.db, fails: the log goes back beside it.
      const failingRename = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) =>
          to.endsWith("/alloco.db")
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "rename",
                  description: "EIO",
                }),
              )
            : fs.rename(from, to),
      });
      const failed = yield* Effect.flip(
        Recovery.restoreDatabase({
          dataDir,
          backupsDir,
          volumesDir: dataDir,
          backup: backupId,
        }).pipe(Effect.provideService(FileSystem.FileSystem, failingRename)),
      );
      assert.strictEqual(failed._tag, "PlatformError");
      yield* yields(
        Effect.forEach(
          ["alloco.db", "alloco.db-wal", "alloco.db-shm"],
          (file) => sha256Of(`${dataDir}/${file}`),
          { concurrency: 1 },
        ),
        live,
      );
      yield* yields(
        Effect.forEach(
          [
            `alloco.db-wal${Preflight.ASIDE}`,
            `alloco.db-shm${Preflight.ASIDE}`,
            "restore.alloco.db",
          ],
          (file) => fs.exists(`${dataDir}/${file}`),
          { concurrency: 1 },
        ),
        [false, false, false],
      );
      // A partial sidecar move (WAL moved, SHM rename fails) rolls the WAL back beside live DB.
      const failingShmMove = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) =>
          to.endsWith(`/alloco.db-shm${Preflight.ASIDE}`)
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "rename",
                  description: "EIO",
                }),
              )
            : fs.rename(from, to),
      });
      const failedShm = yield* Effect.flip(
        Recovery.restoreDatabase({
          dataDir,
          backupsDir,
          volumesDir: dataDir,
          backup: backupId,
        }).pipe(Effect.provideService(FileSystem.FileSystem, failingShmMove)),
      );
      assert.strictEqual(failedShm._tag, "PlatformError");
      yield* yields(
        Effect.forEach(
          ["alloco.db", "alloco.db-wal", "alloco.db-shm"],
          (file) => sha256Of(`${dataDir}/${file}`),
          { concurrency: 1 },
        ),
        live,
      );
      yield* yields(
        Effect.forEach(
          [
            `alloco.db-wal${Preflight.ASIDE}`,
            `alloco.db-shm${Preflight.ASIDE}`,
            "restore.alloco.db",
          ],
          (file) => fs.exists(`${dataDir}/${file}`),
          { concurrency: 1 },
        ),
        [false, false, false],
      );
      // A directory-sync failure after alloco.db is replaced NEVER reattaches the old sidecars.
      let renamedDatabase = false;
      const failingPostRenameSync = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) => {
          if (to.endsWith("/alloco.db")) renamedDatabase = true;
          return fs.rename(from, to);
        },
        open: (file, options) =>
          renamedDatabase && file === dataDir
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "open",
                  description: "EIO",
                }),
              )
            : fs.open(file, options),
      });
      const failedSync = yield* Effect.flip(
        Recovery.restoreDatabase({
          dataDir,
          backupsDir,
          volumesDir: dataDir,
          backup: backupId,
        }).pipe(Effect.provideService(FileSystem.FileSystem, failingPostRenameSync)),
      );
      assert.strictEqual(failedSync._tag, "PlatformError");
      yield* yields(sha256Of(`${dataDir}/alloco.db`), backupSha256);
      yield* yields(
        Effect.forEach(
          ["alloco.db-wal", "alloco.db-shm"],
          (file) => fs.exists(`${dataDir}/${file}`),
          { concurrency: 1 },
        ),
        [false, false],
      );
      // The next run settles the aside sidecars by deleting them, not reattaching them.
      yield* Recovery.restoreDatabase({
        dataDir,
        backupsDir,
        volumesDir: dataDir,
        backup: backupId,
      });
      yield* yields(
        Effect.forEach(
          [`alloco.db-wal${Preflight.ASIDE}`, `alloco.db-shm${Preflight.ASIDE}`],
          (file) => fs.exists(`${dataDir}/${file}`),
          { concurrency: 1 },
        ),
        [false, false],
      );
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("settles a restore a crash stopped between moving the log aside and the rename", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir, backupId, backupSha256 } = yield* seeded;
      // The staged copy is still there: the rename never ran, and the log is the live one's.
      yield* fs.writeFileString(`${dataDir}/alloco.db-wal${Preflight.ASIDE}`, "the live log");
      yield* fs.writeFileString(`${dataDir}/restore.alloco.db`, "a staged copy");
      const doctor = yield* Doctor.examine({ dataDir, backupsDir });
      assert.isTrue(doctor.problems.some((problem) => problem.what.includes("stopped part way")));
      const restored = yield* Recovery.restoreDatabase({
        dataDir,
        backupsDir,
        volumesDir: dataDir,
        backup: backupId,
      });
      yield* yields(sha256Of(`${dataDir}/alloco.db`), backupSha256);
      // The live log went back to its database before that was kept.
      yield* yields(fs.readFileString(`${restored.previous ?? ""}-wal`), "the live log");
      // The staged copy is gone: the rename ran, and a log left aside belongs to nothing.
      yield* fs.writeFileString(`${dataDir}/alloco.db-wal${Preflight.ASIDE}`, "a stale log");
      yield* Recovery.restoreDatabase({
        dataDir,
        backupsDir,
        volumesDir: dataDir,
        backup: backupId,
      });
      yield* yields(
        Effect.forEach(
          ["alloco.db-wal", `alloco.db-wal${Preflight.ASIDE}`],
          (file) => fs.exists(`${dataDir}/${file}`),
          { concurrency: 1 },
        ),
        [false, false],
      );
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("refuses a copy its manifest does not vouch for, changing nothing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir, backupId } = yield* seeded;
      yield* changeSinceBackup(dataDir);
      const before = yield* sha256Of(`${dataDir}/alloco.db`);
      yield* fs.writeFile(`${backupsDir}/${backupId}.db`, new TextEncoder().encode("x"), {
        flag: "a",
      });
      yield* refusal(
        Recovery.restoreDatabase({ dataDir, backupsDir, volumesDir: dataDir, backup: backupId }),
        "not the",
      );
      yield* yields(sha256Of(`${dataDir}/alloco.db`), before);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("refuses a backup sealed under another key ring, and while alloco runs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir, backupId } = yield* seeded;
      yield* Effect.scoped(
        Effect.andThen(
          holdingLock(dataDir),
          refusal(
            Recovery.restoreDatabase({
              dataDir,
              backupsDir,
              volumesDir: dataDir,
              backup: backupId,
            }),
            "Stop it",
          ),
        ),
      );
      const elsewhere = yield* TestStore.dataDir;
      yield* TestStore.boot(TestStore.layer(elsewhere))(Effect.void);
      yield* fs.copyFile(`${elsewhere}/master.key`, `${dataDir}/master.key`);
      yield* refusal(
        Recovery.restoreDatabase({ dataDir, backupsDir, volumesDir: dataDir, backup: backupId }),
        "is not the key this database was sealed with",
      );
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("waits out an update: refuses while one holds updater.lock or is unsettled", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir, backupId } = yield* seeded;
      const before = yield* sha256Of(`${dataDir}/alloco.db`);
      const restore = Recovery.restoreDatabase({
        dataDir,
        backupsDir,
        volumesDir: dataDir,
        backup: backupId,
      });
      yield* Effect.scoped(
        Effect.andThen(holdUpdaterLock(dataDir), refusal(restore, "using " + dataDir)),
      );
      for (const stage of ["running", "rolling_back", "awaiting_previous"] as const) {
        yield* TestUpdateRecord.write(dataDir, record(stage));
        yield* refusal(restore, `Update upd-1 is ${stage}`);
      }
      yield* fs.writeFileString(`${dataDir}/update.json`, "{");
      yield* refusal(restore, "is unreadable");
      yield* yields(sha256Of(`${dataDir}/alloco.db`), before);
      yield* TestUpdateRecord.write(dataDir, record("done"));
      yield* restore;
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("starts the ID counter past ids.next, every ID of its own on disk, and a gap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir, backupId } = yield* seeded;
      const volumesDir = `${dataDir}/volumes`;
      const installation = yield* withDatabase(
        dataDir,
        ReadSql.use((sql) => sql<{ readonly id: string }>`SELECT id FROM installation`).pipe(
          Effect.map(([row]) => row?.id ?? ""),
        ),
      );
      const salt = IdCounter.saltOf(installation);
      const restore = Recovery.restoreDatabase({
        dataDir,
        backupsDir,
        volumesDir,
        backup: backupId,
      });
      // Handed out after the backup: ids.next holds how far. Marked by a boot that could not look,
      // so only the restore itself skips the gap.
      yield* fs.makeDirectory(volumesDir);
      yield* fs.writeFileString(`${dataDir}/${IdCounter.FILE}`, "5000 unchecked\n");
      const restored = yield* restore;
      assert.isAtLeast(restored.idCounter, 5000 + IdCounter.GAP);
      assert.isBelow(restored.idCounter, 5000 + 2 * IdCounter.GAP);
      // ids.next lost too: a volume made after the backup still says how far it went.
      yield* fs.remove(`${dataDir}/${IdCounter.FILE}`);
      const volume = `vol_${ShortIds.suffixOf(7000, salt)}`;
      yield* fs.makeDirectory(
        `${volumesDir}/${volume}.val_${ShortIds.suffixOf(7001, salt)}.k7m4t9zz`,
      );
      const again = yield* restore;
      assert.isAtLeast(again.idCounter, 7002 + IdCounter.GAP);
      assert.isBelow(again.idCounter, 7002 + 2 * IdCounter.GAP);
      // The engine is the next boot's to look at: marked, so a boot that cannot look adds nothing more.
      const reserved = yield* IdCounter.readReserved(`${dataDir}/${IdCounter.FILE}`);
      assert.deepStrictEqual(reserved, { reserved: again.idCounter, unchecked: true });
      assert.isTrue(again.idCounterChecked);
      assert.include(Recovery.idCounterLine(again), "past every ID handed out or found here");
      // The same backup again, ids.next lost again: a different start, so no ID twice.
      yield* fs.remove(`${dataDir}/${IdCounter.FILE}`);
      const third = yield* restore;
      assert.notStrictEqual(third.idCounter, again.idCounter);
      // A folder it could not read: it says so, and claims no more than it looked at.
      yield* fs.makeDirectory(`${dataDir}/console`);
      const refused = yield* Effect.provideService(restore, FileSystem.FileSystem, {
        ...fs,
        readDirectory: (dir, options) =>
          dir === `${dataDir}/console`
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "readDirectory",
                  pathOrDescriptor: dir,
                }),
              )
            : fs.readDirectory(dir, options),
      });
      assert.isFalse(refused.idCounterChecked);
      assert.notInclude(Recovery.idCounterLine(refused), "found here");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("keeps new volumes off every project ID a directory in the volumes root holds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const host = yield* Host;
      const { dataDir, backupsDir, backupId } = yield* seeded;
      const volumesDir = `${dataDir}/volumes`;
      // Made after the backup: the restored store knows neither.
      const projects: Record<string, number> = {
        [`${volumesDir}/vol_a.val_a`]: 1004,
        [`${volumesDir}/vol_b.val_b`]: 1301,
        [`${volumesDir}/untagged`]: 0,
        [`${volumesDir}/.builds`]: 0,
        [`${volumesDir}/.builds/scratch/bld_a`]: 2 ** 30,
        [`${volumesDir}/.builds/cache/prj_a`]: 2 ** 30 + 5,
        [`${volumesDir}/.builds/cache/prj_uncapped`]: 0,
      };
      for (const dir of Object.keys(projects)) yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(`${volumesDir}/stray-file`, "");
      let filesystem: "xfs" | "tmpfs" = "xfs";
      const tagged = Host.of({
        ...host,
        getVolumeProject: (dir) =>
          filesystem === "tmpfs"
            ? Effect.fail(QuotaUnavailable.make({ path: dir, reason: "ENOTTY" }))
            : Effect.succeed({ projectId: projects[dir] ?? assert.fail(dir), inherit: true }),
      });
      const restore = Recovery.restoreDatabase({
        dataDir,
        backupsDir,
        volumesDir,
        backup: backupId,
      }).pipe(Effect.provideService(Host, tagged));
      const next = withDatabase(dataDir, VolumeQuota.nextQuotaProject);
      const buildQuotas = withDatabase(
        dataDir,
        ReadSql.use(
          (sql) => sql`SELECT owner_id, quota_project_id FROM build_quota ORDER BY owner_id`,
        ),
      );

      yield* yields(next, 1000);
      const restored = yield* restore;
      assert.strictEqual(restored.firstQuotaProject, 1302);
      yield* yields(next, 1302);
      // Build directories keep the ids they carry, well above any volume's.
      yield* yields(buildQuotas, [
        { owner_id: "bld_a", quota_project_id: 2 ** 30 },
        { owner_id: "prj_a", quota_project_id: 2 ** 30 + 5 },
      ]);

      filesystem = "tmpfs";
      const untagged = yield* restore;
      assert.isNull(untagged.firstQuotaProject);
      yield* yields(next, 1000);
      yield* yields(buildQuotas, []);

      yield* refusal(
        Recovery.restoreDatabase({
          dataDir,
          backupsDir,
          volumesDir: `${dataDir}/unmounted`,
          backup: backupId,
        }),
        "mount the volumes directory",
      );
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  // Only a migration past the floor leaves a backup older than this alloco that it still accepts.
  it.effect.skipIf(LATEST_MIGRATION === UPGRADE_FLOOR.schema)(
    "migrates the restored copy before writing to it, changing nothing if it cannot",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { dataDir, backupsDir, backupId } = yield* seeded;
        // Its migrations past the floor unrecorded, the backup reads as older than this alloco:
        // the first of them runs again.
        const older = `${backupsDir}/older.db`;
        yield* fs.copyFile(`${backupsDir}/${backupId}.db`, older);
        yield* OfflineStore.transact(
          older,
          WriteSql.use(
            (sql) =>
              sql`DELETE FROM effect_sql_migrations WHERE migration_id > ${UPGRADE_FLOOR.schema}`,
          ),
        );
        const inspected = yield* Preflight.vet({ file: older, depth: "quick" });
        assert.strictEqual(inspected.inspection?.schemaVersion, UPGRADE_FLOOR.schema);
        const before = yield* sha256Of(`${dataDir}/alloco.db`);
        const failed = yield* Effect.flip(
          Recovery.restoreDatabase({ dataDir, backupsDir, volumesDir: dataDir, backup: older }),
        );
        assert.include(failed.message, "offline.migrate");
        yield* yields(sha256Of(`${dataDir}/alloco.db`), before);
        yield* yields(fs.exists(`${dataDir}/${Preflight.STAGED}`), false);
      }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("brings back what the backup knew, unless asked to revoke every credential", () =>
    Effect.gen(function* () {
      const { dataDir, backupsDir, backupId } = yield* seeded;
      const revokedSince = withDatabase(
        dataDir,
        WriteSql.use((sql) => sql`UPDATE session SET revoked_at = 1`),
      );
      const restore = (revokeCredentials: boolean) =>
        Recovery.restoreDatabase({
          dataDir,
          backupsDir,
          volumesDir: dataDir,
          backup: backupId,
          revokeCredentials,
        });
      yield* revokedSince;
      const plain = yield* restore(false);
      assert.isNull(plain.revoked);
      yield* yields(sessionsOpen(dataDir), 2);

      yield* revokedSince;
      const revoked = yield* restore(true);
      assert.deepStrictEqual(revoked.revoked, { sessions: 2, tokens: 0, invites: 0 });
      yield* yields(sessionsOpen(dataDir), 0);
      const history = yield* withDatabase(
        dataDir,
        ReadSql.use((sql) => sql<{ readonly verb: string }>`SELECT verb FROM history_entry`),
      );
      assert.deepInclude(history, { verb: "system.restore.credentialsRevoked" });
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});

describe("recover doctor", () => {
  it.effect("finds a healthy directory healthy, and lists its backups", () =>
    Effect.gen(function* () {
      const { dataDir, backupsDir, backupId } = yield* seeded;
      const report = yield* Doctor.examine({ dataDir, backupsDir });
      assert.deepStrictEqual(report.problems, []);
      assert.strictEqual(report.lock, "free");
      assert.deepStrictEqual(report.database.integrity, ["ok"]);
      assert.strictEqual(report.keyRing.mode, "0600");
      assert.deepStrictEqual(
        report.backups.map((backup) => backup.id),
        [backupId],
      );
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("names a full disk first, and how to see it", () =>
    Effect.gen(function* () {
      const { dataDir, backupsDir } = yield* seeded;
      const host = yield* Host;
      const full = Host.of({
        ...host,
        storageOf: () =>
          Effect.succeed({
            device: "/",
            availableBytes: 64 * 1024 * 1024,
            totalBytes: 100 * 1024 ** 3,
            blockBytes: 4096,
            availableFiles: 1000,
            totalFiles: 1000,
          }),
      });
      const report = yield* Doctor.examine({ dataDir, backupsDir }).pipe(
        Effect.provideService(Host, full),
      );
      assert.deepStrictEqual(
        report.problems.map((problem) => problem.code),
        ["disk-full"],
      );
      assert.include(report.problems[0]?.what, `${dataDir} has 64 MiB free`);
      assert.strictEqual(
        report.problems[0]?.fix,
        `Free up space on this filesystem (df -h ${dataDir}).`,
      );
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("calls a disk low where Node Health does: under the host reserve", () =>
    Effect.gen(function* () {
      const { dataDir, backupsDir } = yield* seeded;
      const host = yield* Host;
      const GiB = 1024 ** 3;
      // 200 GiB holds back 8 GiB for the host.
      const storage = (availableBytes: number) => ({
        device: "/",
        availableBytes,
        totalBytes: 200 * GiB,
        blockBytes: 4096,
        availableFiles: 1000,
        totalFiles: 1000,
      });
      const lines = yield* Effect.forEach(
        [GiB, 8 * GiB - 1, 8 * GiB, 30 * GiB],
        (free) =>
          Effect.gen(function* () {
            const report = yield* Doctor.examine({ dataDir, backupsDir }).pipe(
              Effect.provideService(
                Host,
                Host.of({ ...host, storageOf: () => Effect.succeed(storage(free)) }),
              ),
            );
            const doctor = report.problems.some((problem) => problem.code === "disk-full");
            const health = storageHeadroom({ storageHeadroom: storage(free) }).status;
            return [doctor, health === "degraded"];
          }),
        { concurrency: 1 },
      );
      assert.deepStrictEqual(lines, [
        [true, true],
        [true, true],
        [false, false],
        [false, false],
      ]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("names a held lock, an open key ring and an unfinished update", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir } = yield* seeded;
      yield* fs.chmod(
        `${dataDir}/master.key`,
        FileMode.of({ owner: { r: true, w: true }, group: { r: true } }),
      );
      yield* TestUpdateRecord.write(dataDir, { ...record("running"), updateId: "upd-stuck" });
      const report = yield* Effect.scoped(
        Effect.andThen(holdingLock(dataDir), Doctor.examine({ dataDir, backupsDir })),
      );
      assert.strictEqual(report.lock, "held");
      assert.strictEqual(report.update?.stage, "running");
      assert.deepStrictEqual(
        report.problems.map((problem) => problem.code),
        ["update-unfinished", "key-mode"],
      );
      assert.include(report.problems[0]?.what, "upd-stuck stopped while running");
      assert.include(report.problems[0]?.fix, "alloco update resume");
      assert.include(report.problems[1]?.what, "has mode 0640");
      assert.strictEqual(report.problems[1]?.fix, `chmod 0600 ${dataDir}/master.key`);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("inspects a corrupt database without mutating its live WAL or SHM files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir } = yield* seeded;
      yield* fs.writeFileString(`${dataDir}/alloco.db`, "not a sqlite file");
      yield* fs.writeFileString(`${dataDir}/alloco.db-wal`, "corrupt wal bytes!");
      yield* fs.writeFileString(`${dataDir}/alloco.db-shm`, "corrupt shm bytes!");
      const before = yield* Effect.forEach(
        ["alloco.db", "alloco.db-wal", "alloco.db-shm"],
        (file) => sha256Of(`${dataDir}/${file}`),
        { concurrency: 1 },
      );
      const report = yield* Doctor.examine({ dataDir, backupsDir });
      assert.isTrue(report.problems.some((problem) => problem.code === "database-not-sqlite"));
      const after = yield* Effect.forEach(
        ["alloco.db", "alloco.db-wal", "alloco.db-shm"],
        (file) => sha256Of(`${dataDir}/${file}`),
        { concurrency: 1 },
      );
      assert.deepStrictEqual(after, before);
      const shmStat = yield* fs.stat(`${dataDir}/alloco.db-shm`);
      assert.strictEqual(Number(shmStat.size), 18);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("names a key file beside a database that lost what it was sealed with", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, backupsDir } = yield* seeded;
      const empty = yield* TestStore.dataDir;
      yield* TestStore.boot(TestStore.database(empty))(Effect.void);
      yield* OfflineStore.checkpoint(`${empty}/alloco.db`);
      yield* fs.copyFile(`${empty}/alloco.db`, `${dataDir}/alloco.db`);
      const report = yield* Doctor.examine({ dataDir, backupsDir });
      assert.isFalse(report.database.sealed);
      assert.isTrue(report.problems.some((problem) => problem.code === "key-orphaned"));
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});

describe("boot guard", () => {
  it("admits anyone without an update under way, and only its own container while one runs", () => {
    assert.isUndefined(BootGuard.refusal(undefined, undefined));
    for (const stage of ["done", "rolled_back"] as const) {
      assert.isUndefined(BootGuard.refusal(record(stage), undefined), stage);
      assert.isUndefined(BootGuard.refusal(record(stage), "upd-0"), stage);
    }
    assert.isUndefined(BootGuard.refusal(record("running"), "upd-1"));
    assert.include(BootGuard.refusal(record("running"), undefined), "upd-1 to 0.1.0 is running");
    assert.isDefined(BootGuard.refusal(record("running"), "upd-0"));
    assert.include(BootGuard.refusal(record("rolling_back"), "upd-1"), "rolling back");
    assert.isDefined(BootGuard.refusal(record("rolling_back"), undefined));
  });

  it.effect("reads the record with the store lock held, and lets it go with a refusal", () =>
    Effect.gen(function* () {
      const host = yield* Host;
      const dataDir = yield* TestStore.dataDir;
      const boot = (updateId: string | undefined) =>
        BootGuard.layer({ dataDir, updateId }).pipe(Layer.build, Effect.scoped);
      yield* boot(undefined);
      yield* TestUpdateRecord.write(dataDir, record("running"));
      const refused = yield* Effect.flip(boot(undefined));
      assert.strictEqual(refused._tag, "BootRefused");
      yield* Effect.scoped(host.acquireStoreLock(`${dataDir}/store.lock`));
      yield* boot("upd-1");
      // A second boot stops at the lock before reading anything.
      yield* Layer.build(BootGuard.layer({ dataDir, updateId: "upd-1" }));
      const second = yield* Effect.flip(boot("upd-1"));
      assert.strictEqual(second._tag, "LockHeld");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});
