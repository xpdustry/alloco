import * as NodeFS from "node:fs";

import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { NodeHealth } from "#catalog/NodeHealth.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as Logger from "#observability/Logger.ts";
import { reserveOf } from "#storage/DiskRoom.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteDb } from "#store/WriteDb.ts";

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
    .unsafe("SELECT rootpage FROM sqlite_schema WHERE name = 'key_patches'")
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
    }) => Effect.Effect<A, E, R>,
    keepScheduled: number,
  ) =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const dir = yield* TestStore.dataDir;
        return yield* test({ world, dir }).pipe(
          Effect.provide(
            TestSystem.layer({ backups: { dir: `${dir}/system`, keepScheduled } }).pipe(
              Layer.provide(Logger.silent),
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
            assert.include(first?.fix, "alloco recover restore-db");
          }),
        1,
      ),
  );

  it.effect("refuses a backup the disk has no room for, writing nothing", () =>
    backedUp(
      ({ world, dir }) =>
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
          assert.strictEqual(refused._tag, "SystemBackupFailed");
          assert.include(refused.message, "Not enough disk space for this system backup");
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
          const missing = yield* Effect.flip(backups.get(gone.id));
          assert.strictEqual(missing._tag, "NotFound");
        }),
      3,
    ),
  );
});
