import * as NodeFS from "node:fs";

import * as Logger from "@alloco/core/observability/Logger.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { reserveOf } from "#storage/DiskRoom.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteDb } from "#store/WriteDb.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import { NodeHealth } from "./NodeHealth.ts";
import { SystemBackups } from "./SystemBackups.ts";
import * as TestSystem from "./TestSystem.ts";

const PAGE = 4096;

const decodeRootPage = Schema.decodeUnknownEffect(Schema.Tuple([Schema.Tuple([Schema.Int])]));

/**
 * The root page of a table nothing reads on the way to Node › Health, zeroed in the live file
 * under the running node, its log folded in first.
 */
const damageLiveStore = Effect.gen(function* () {
  const writeDb = yield* WriteDb;
  yield* writeDb.sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)");
  const [[rootPage]] = yield* writeDb.sql
    .unsafe("SELECT rootpage FROM sqlite_schema WHERE name = 'key_patch'")
    .values.pipe(Effect.flatMap(decodeRootPage));
  const fd = NodeFS.openSync(writeDb.filename, "r+");
  try {
    NodeFS.writeSync(fd, Buffer.alloc(PAGE, 0), 0, PAGE, PAGE * (rootPage - 1));
  } finally {
    NodeFS.closeSync(fd);
  }
});

layer(TestStore.platform, { buildPerTest: true })("system backup integrity", (it) => {
  const backedUp = <A, E, R>(
    test: (context: {
      readonly world: TestLifecycle.World;
      readonly dir: string;
      /** The node log's events and fields, in order. */
      readonly logged: Effect.Effect<ReadonlyArray<readonly [string, unknown]>>;
    }) => Effect.Effect<A, E, R>,
    keepScheduled: number,
  ) =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const dir = yield* TestStore.dataDir;
        const lines = yield* Ref.make<ReadonlyArray<readonly [string, unknown]>>([]);
        const recording = Layer.succeed(
          Logger.Logger,
          Logger.Logger.of({
            emit: (event, fields) => Ref.update(lines, (all) => [...all, [event, fields] as const]),
          }),
        );
        return yield* test({ world, dir, logged: Ref.get(lines) }).pipe(
          Effect.provide(
            TestSystem.layer({ backups: { dir: `${dir}/system`, keepScheduled } }).pipe(
              Layer.provide(recording),
            ),
          ),
        );
      }),
    );

  it.effect(
    "keeps no copy of a damaged live database, keeps the sound backups, and says so on Node Health",
    () =>
      backedUp(
        ({ world, dir }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const backups = yield* SystemBackups;
            const writeDb = yield* WriteDb;
            const health = yield* NodeHealth;
            const sound = yield* backups.runScheduled;
            const afterSound = yield* writeDb.integrity;
            assert.isTrue(afterSound.sound);
            assert.strictEqual(afterSound.depth, "full");

            yield* damageLiveStore;
            yield* TestClock.adjust("1 second");
            const refused = yield* Effect.flip(backups.runScheduled);
            assert.strictEqual(refused._tag, "SystemBackupFailed");
            assert.include(refused.message, "The live database is damaged");

            // Only one scheduled backup is kept, and it is still the sound one.
            const listed = yield* backups.list(world.admin);
            assert.deepStrictEqual(
              Arr.map(listed, (backup) => backup.id),
              [sound.id],
            );
            const files = yield* fs.readDirectory(`${dir}/system`);
            assert.sameMembers([...files], [`${sound.id}.db`, `${sound.id}.json`]);

            const report = yield* health.read(world.admin);
            const [first] = report.value.checks;
            assert.strictEqual(first?.id, "store-integrity");
            assert.strictEqual(first?.status, "degraded");
            assert.include(first?.found, "integrity check");
            assert.deepInclude(first?.fix ?? [], { command: "alloco recover doctor" });
          }),
        1,
      ),
  );

  it.effect("fails an unreadable backup without changing the last store integrity result", () =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const db = yield* WriteDb;
        const before = yield* db.integrity;
        const backups = yield* SystemBackups;
        const refused = yield* Effect.flip(backups.create(world.admin));
        assert.strictEqual(refused._tag, "SystemBackupFailed");
        assert.notInclude(refused.message, "live database is damaged");
        const after = yield* db.integrity;
        assert.deepStrictEqual(after, before);
        const listed = yield* backups.list(world.admin);
        assert.deepStrictEqual(listed, []);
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

  it.effect("refuses a backup the disk has no room for as a full disk, writing nothing", () =>
    backedUp(
      ({ world, dir, logged }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const host = yield* FakeHostControl;
          const backups = yield* SystemBackups;
          const writeDb = yield* WriteDb;
          const total = 200 * 1024 * 1024 * 1024;
          const free = (bytes: number) =>
            host.setStorage(
              dir,
              Option.some({
                availableBytes: bytes + reserveOf(total),
                totalBytes: total,
                blockBytes: 4096,
                availableFiles: 10_000,
                totalFiles: 13_000_000,
              }),
            );
          // Room for one copy of the database, not for the second the destination takes.
          const live = NodeFS.statSync(writeDb.filename).size;
          yield* free(live + 1);
          const refused = yield* Effect.flip(backups.create(world.admin));
          // Like every other refusal for room: a conflict to clear, not a service to retry.
          assert.deepInclude(refused, { _tag: "Conflict", code: "node_disk_full" });
          assert.include(refused.message, "Not enough disk space for this system backup");
          const lines = yield* logged;
          const failures = Arr.filter(lines, ([event]) => event === "system.backup.failed");
          assert.lengthOf(failures, 1);
          assert.deepInclude(failures[0]?.[1], { kind: "manual", reason: "Conflict" });
          const left = yield* fs.readDirectory(dir);
          assert.deepStrictEqual(
            left.filter((name) => name.startsWith(".system-backup-")),
            [],
          );
          const listed = yield* backups.list(world.admin);
          assert.deepStrictEqual(listed, []);
          yield* free(100 * 1024 * 1024);
          yield* backups.create(world.admin);
        }),
      3,
    ),
  );

  it.effect("fails a system backup the host cannot size, rather than call the disk full", () =>
    backedUp(
      ({ world, dir }) =>
        Effect.gen(function* () {
          const host = yield* FakeHostControl;
          // `statfs` fails on every directory the backup would claim room on, up to the root.
          yield* host.setStorage(`/${dir.split("/")[1]}`, Option.none());
          const refused = yield* Effect.flip((yield* SystemBackups).create(world.admin));
          assert.strictEqual(refused._tag, "SystemBackupFailed");
        }),
      3,
    ),
  );

  it.effect("lists no backup whose copy is gone", () =>
    backedUp(
      ({ world, dir }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const backups = yield* SystemBackups;
          const gone = yield* backups.create(world.admin);
          const kept = yield* backups.create(world.admin);
          yield* fs.remove(`${dir}/system/${gone.id}.db`);
          const listed = yield* backups.list(world.admin);
          assert.deepStrictEqual(
            Arr.map(listed, (backup) => backup.id),
            [kept.id],
          );
        }),
      3,
    ),
  );
});
