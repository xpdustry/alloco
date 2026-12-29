import { Access } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as HostLayer from "@alloco/runtime/host/Host.ts";
import { HostFsError, QuotaUnavailable } from "@alloco/runtime/host/HostErrors.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Credentials from "#access/Credentials.ts";
import { CHEAP_PASSWORD_HASH } from "#access/TestAccess.ts";
import * as VolumeQuota from "#storage/VolumeQuota.ts";
import * as OfflineStore from "#store/OfflineStore.ts";
import * as Preflight from "#store/Preflight.ts";
import { ReadSql } from "#store/ReadSql.ts";
import { LATEST_MIGRATION, UPGRADE_FLOOR } from "#store/Schema.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as BootGuard from "./BootGuard.ts";
import * as Recovery from "./Recovery.ts";
import { PERSON_ID, seeded, sessionsOpen, USERNAME, withDatabase, yields } from "./TestRecovery.ts";
import * as TestUpdateRecord from "./TestUpdateRecord.ts";
import { holdUpdaterLock, sha256Of } from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

const platform = Layer.mergeAll(HostLayer.layer(), TestStore.platform);

const holdingLock = (dataDir: string) =>
  Effect.flatMap(Host, (host) => host.acquireStoreLock(`${dataDir}/store.lock`));

const refusal = Effect.fn("refusal")(function* <A, E extends { readonly message: string }, R>(
  effect: Effect.Effect<A, E, R>,
  includes: string,
) {
  const error = yield* Effect.flip(effect);
  assert.include(error.message, includes);
});

const decodePerson = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ password_hash: Schema.String, disabled_at: Schema.NullOr(Schema.Int) }),
  ),
);

const put = (dataDir: string, stage: UpdateRecord.Stage, updateId = "upd-1") =>
  TestUpdateRecord.put(dataDir, stage, { updateId });

/** `restore-db` of `node`'s own backup, unless `change` says otherwise. */
const restoring = (
  { dataDir, backupsDir, backupId }: Effect.Success<typeof seeded>,
  change: Partial<Parameters<typeof Recovery.restoreDatabase>[0]> = {},
) =>
  Recovery.restoreDatabase({
    dataDir,
    backupsDir,
    volumesDir: dataDir,
    backup: backupId,
    ...change,
  });

const FILES = ["alloco.db", "alloco.db-wal", "alloco.db-shm"];

/** What the live database's three files have, `undefined` for one that is not there. */
const liveFiles = Effect.fn("liveFiles")(function* (dataDir: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.forEach(
    FILES,
    (file) => Effect.map(Effect.option(fs.readFile(`${dataDir}/${file}`)), Option.getOrUndefined),
    { concurrency: 1 },
  );
});

describe("recover reset-password", () => {
  const password = Redacted.make("correct horse battery staple");
  const reset = (dataDir: string, username = USERNAME) =>
    Recovery.resetPassword({ dataDir, username, password, passwordHash: CHEAP_PASSWORD_HASH });

  it.effect("sets the password, enables the account, signs it out and makes it Node Admin", () =>
    Effect.gen(function* () {
      const { dataDir } = yield* seeded;
      const first = yield* reset(dataDir);
      const expected = { personId: PERSON_ID, reenabled: true, madeNodeAdmin: true };
      assert.deepStrictEqual(first, { ...expected, sessionsRevoked: 2 });
      yield* yields(sessionsOpen(dataDir), 0);
      const found = yield* withDatabase(
        dataDir,
        ReadSql.use((sql) =>
          Effect.gen(function* () {
            const [person] = yield* sql`
              SELECT password_hash, disabled_at FROM person WHERE id = ${PERSON_ID}
            `.pipe(Effect.flatMap(decodePerson));
            const history = yield* sql`SELECT verb, actor FROM history_entry`;
            const roles = yield* sql`SELECT role_id FROM membership WHERE person_id = ${PERSON_ID}`;
            return { person, history, roles };
          }),
        ),
      );
      assert.isNull(found.person?.disabled_at);
      assert.deepStrictEqual(found.history, [{ verb: "person.passwordReset", actor: "system" }]);
      assert.deepStrictEqual(found.roles, [{ role_id: Access.NODE_ADMIN_ROLE_ID }]);
      const isPassword = yield* Effect.flatMap(Credentials.Credentials, (credentials) =>
        credentials.verifyPassword(password, found.person?.password_hash ?? ""),
      ).pipe(
        TestStore.boot(Credentials.layer().pipe(Layer.provideMerge(TestStore.layer(dataDir)))),
      );
      assert.isTrue(isPassword);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("refuses while alloco runs or an update is unsettled, and an unknown account", () =>
    Effect.gen(function* () {
      const { dataDir } = yield* seeded;
      yield* Effect.scoped(
        Effect.andThen(holdingLock(dataDir), refusal(reset(dataDir), "Stop it")),
      );
      yield* refusal(reset(dataDir, "nobody"), "no account is named nobody");
      yield* put(dataDir, "running");
      yield* refusal(reset(dataDir), `move update.running.json and update.json out of ${dataDir}`);
      yield* yields(sessionsOpen(dataDir), 2);
      yield* put(dataDir, "rolled_back");
      yield* reset(dataDir);
      yield* yields(sessionsOpen(dataDir), 0);
      yield* withDatabase(
        dataDir,
        WriteSql.use((sql) => sql`UPDATE person SET deactivated_at = 1`),
      );
      yield* refusal(reset(dataDir), "no account is named");
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});

describe("recover restore-db", () => {
  it.effect("puts a vetted backup in place, keeping what it replaced as it was found", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const node = yield* seeded;
      const { dataDir } = node;
      // Not even a database that SQLite opens: nothing stops a restore over it.
      yield* fs.writeFileString(`${dataDir}/alloco.db`, "not a database, torn mid-write");
      yield* fs.writeFileString(`${dataDir}/alloco.db-wal`, "a log nobody can replay");
      yield* fs.writeFileString(`${dataDir}/alloco.db-shm`, "stale");
      const restored = yield* restoring(node);
      assert.strictEqual(restored.sha256, node.backupSha256);
      yield* yields(sha256Of(`${dataDir}/alloco.db`), node.backupSha256);
      const [, wal, shm] = yield* liveFiles(dataDir);
      assert.deepStrictEqual([wal, shm], [undefined, undefined]);
      yield* yields(Preflight.swapLeftovers(dataDir), []);
      const previous = restored.previous ?? "";
      yield* yields(fs.readFileString(previous), "not a database, torn mid-write");
      yield* yields(fs.readFileString(`${previous}-wal`), "a log nobody can replay");
      yield* yields(sessionsOpen(dataDir), 2);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("names the installation a restore replaced, and only when it is another one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const original = yield* seeded;
      const same = yield* restoring(original);
      assert.isNull(same.replaced);
      // A fresh install on another host, its store replaced by the first one's, key and all.
      const { dataDir } = yield* seeded;
      const other = "ins_00000000000000000000000002";
      yield* withDatabase(
        dataDir,
        WriteSql.use((sql) => sql`UPDATE installation SET id = ${other}`),
      );
      yield* OfflineStore.checkpoint(`${dataDir}/alloco.db`);
      yield* fs.copyFile(`${original.dataDir}/master.key`, `${dataDir}/master.key`);
      const moved = yield* restoring(original, { dataDir, volumesDir: dataDir });
      assert.strictEqual(moved.replaced, other);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  const eio = Effect.fail(
    PlatformError.systemError({
      _tag: "Unknown",
      module: "FileSystem",
      method: "rename",
      description: "EIO",
    }),
  );
  it.effect.each([
    ["write", Preflight.STAGED],
    ["write", "alloco.db.before-restore-"],
    ["rename", `alloco.db-shm${Preflight.ASIDE}`],
    ["rename", "alloco.db"],
  ] as const)(
    "leaves the live database, log and index as they were when the %s of %s fails",
    ([how, file]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const host = yield* Host;
        const node = yield* seeded;
        const { dataDir } = node;
        yield* fs.writeFileString(`${dataDir}/alloco.db-wal`, "the live log");
        yield* fs.writeFileString(`${dataDir}/alloco.db-shm`, "the live index");
        const before = yield* liveFiles(dataDir);
        const failing = {
          host: Host.of({
            ...host,
            writeStreamToFile: (root, relPath, content, options) =>
              how === "write" && relPath.startsWith(file)
                ? HostFsError.make({ operation: "write", path: relPath, detail: "ENOSPC" })
                : host.writeStreamToFile(root, relPath, content, options),
          }),
          fs: FileSystem.FileSystem.of({
            ...fs,
            rename: (from, to) =>
              how === "rename" && to === `${dataDir}/${file}` ? eio : fs.rename(from, to),
          }),
        };
        yield* Effect.flip(
          restoring(node).pipe(
            Effect.provideService(Host, failing.host),
            Effect.provideService(FileSystem.FileSystem, failing.fs),
          ),
        );
        yield* yields(liveFiles(dataDir), before);
        yield* yields(Preflight.swapLeftovers(dataDir), []);
      }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("never puts the old log beside the backup once that is in place", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const node = yield* seeded;
      const { dataDir } = node;
      yield* fs.writeFileString(`${dataDir}/alloco.db-wal`, "the live log");
      let isRenamed = false;
      // The disk stops confirming right after the rename.
      const failing = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) => {
          isRenamed ||= to === `${dataDir}/alloco.db`;
          return fs.rename(from, to);
        },
        open: (file, options) => (isRenamed && file === dataDir ? eio : fs.open(file, options)),
      });
      yield* Effect.flip(
        restoring(node).pipe(Effect.provideService(FileSystem.FileSystem, failing)),
      );
      yield* yields(sha256Of(`${dataDir}/alloco.db`), node.backupSha256);
      const [, wal] = yield* liveFiles(dataDir);
      assert.isUndefined(wal);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("refuses what it cannot vouch for, and while alloco or an update runs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const node = yield* seeded;
      const { dataDir, backupsDir, backupId } = node;
      const before = yield* liveFiles(dataDir);
      const refused = (says: string) => refusal(restoring(node), says);
      yield* Effect.scoped(Effect.andThen(holdingLock(dataDir), refused("Stop it")));
      yield* Effect.scoped(Effect.andThen(holdUpdaterLock(dataDir), refused(`using ${dataDir}`)));
      for (const stage of ["running", "rolling_back"] as const) {
        yield* put(dataDir, stage);
        yield* refused(`is not finished (${stage})`);
      }
      yield* fs.writeFileString(`${dataDir}/update.running.json`, "{");
      yield* refused("is unreadable");
      yield* put(dataDir, "done");

      const key = yield* fs.readFile(`${dataDir}/master.key`);
      const elsewhere = yield* TestStore.dataDir;
      yield* TestStore.boot(TestStore.layer(elsewhere))(Effect.void);
      yield* fs.copyFile(`${elsewhere}/master.key`, `${dataDir}/master.key`);
      yield* refused("is not the key this database was sealed with");
      yield* fs.writeFile(`${dataDir}/master.key`, key);

      yield* fs.writeFileString(`${backupsDir}/${backupId}.db`, "x", { flag: "a" });
      yield* refused("not the");
      yield* fs.remove(`${backupsDir}/${backupId}.json`);
      yield* refused("has no manifest");
      yield* yields(liveFiles(dataDir), before);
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
      yield* yields(next, 1000);
      const restored = yield* restore;
      assert.strictEqual(restored.firstQuotaProject, 1302);
      yield* yields(next, 1302);

      filesystem = "tmpfs";
      const untagged = yield* restore;
      assert.isNull(untagged.firstQuotaProject);
      yield* yields(next, 1000);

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
      assert.deepStrictEqual(revoked.revoked, { sessions: 2, tokens: 1, invites: 1 });
      yield* yields(sessionsOpen(dataDir), 0);
      const usable = withDatabase(
        dataDir,
        ReadSql.use(
          (sql) => sql`
            SELECT id FROM token WHERE revoked_at IS NULL
            UNION ALL SELECT id FROM invite WHERE withdrawn_at IS NULL
          `,
        ),
      );
      yield* yields(usable, []);
      const history = yield* withDatabase(
        dataDir,
        ReadSql.use((sql) => sql<{ readonly verb: string }>`SELECT verb FROM history_entry`),
      );
      assert.deepInclude(history, { verb: "system.restore.credentialsRevoked" });
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});

describe("boot guard", () => {
  const record = (stage: UpdateRecord.Stage): UpdateRecord.UpdateRecord => ({
    updateId: "upd-1",
    kind: "update",
    stage,
    to: { version: "0.1.0" },
    failure: null,
    updatedAt: 1,
    next: "none",
  });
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
      yield* put(dataDir, "running");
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
