/** Off-site copies of `alloco.db` against an in-memory bucket that checks every signature. */
import { type System } from "@alloco/contract";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import * as BackupStore from "#backups/store/BackupStore.ts";
import * as S3Reach from "#backups/store/S3Reach.ts";
import * as TestS3 from "#backups/store/TestS3.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { KeyRing } from "#store/KeyRing.ts";
import { installationId, ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import * as BackupManifests from "./BackupManifests.ts";
import * as FetchBackup from "./FetchBackup.ts";
import { NodeHealth } from "./NodeHealth.ts";
import { NodeSettings } from "./NodeSettings.ts";
import { SystemBackups } from "./SystemBackups.ts";
import * as TestSystem from "./TestSystem.ts";

const SECRET = Redacted.value(TestS3.CREDENTIALS.secretAccessKey);
const store = BackupStore.layerWith(undefined, S3Reach.anywhere).pipe(Layer.provide(Client.layer));
const textOf = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const saveSettings = Effect.fn("saveSettings")(function* (
  edit: Omit<System.NodeSettingsUpdate, "revision">,
) {
  const settings = yield* NodeSettings;
  const commits = yield* CommitCoordinator;
  const { revision } = yield* ReadDb.use((db) => db.read(settings.read));
  return yield* commits.commit(
    Effect.map(settings.write({ ...edit, revision }, 1), (saved) => ({
      result: saved.result,
      hotUpdates: saved.hotUpdates,
    })),
  );
});

const bucketOf = (stub: TestS3.Stub, prefix = "nodes/eu"): System.SystemBackupS3Update => ({
  endpoint: stub.endpoint,
  region: "us-east-1",
  bucket: "backups",
  prefix,
  addressing: "path",
  accessKeyId: TestS3.CREDENTIALS.accessKeyId,
  secretAccessKey: SECRET,
});

layer(TestStore.platform, { buildPerTest: true })("off-site system backups", (it) => {
  /** A node whose bucket answers 403 to every request while `down.now` is set. */
  const onNode = <A, E, R>(
    test: (context: {
      readonly world: TestLifecycle.World;
      readonly dir: string;
      readonly stub: TestS3.Stub;
      readonly down: { now: boolean; beforeManifest: Effect.Effect<unknown> };
      /** The manifests the bucket took, in order. */
      readonly manifests: Queue.Queue<string>;
      /** `<prefix>/<installationId>/`. */
      readonly folder: string;
    }) => Effect.Effect<A, E, R>,
    keepScheduled = 2,
  ) =>
    TestLifecycle.world((world) =>
      Effect.gen(function* () {
        const dir = yield* TestStore.dataDir;
        const down: { now: boolean; beforeManifest: Effect.Effect<unknown> } = {
          now: false,
          beforeManifest: Effect.void,
        };
        const manifests = yield* Queue.unbounded<string>();
        const stub = yield* TestS3.stubServerWith(({ method, key }, answer) => {
          if (down.now) return Effect.succeed(TestS3.s3Error(403, "AccessDenied"));
          return method === "PUT" && key.endsWith(".json")
            ? Effect.andThen(
                down.beforeManifest,
                Effect.tap(answer, () => Queue.offer(manifests, key)),
              )
            : answer;
        });
        const folder = `nodes/eu/${yield* installationId}/`;
        return yield* test({ world, dir, stub, down, manifests, folder }).pipe(
          Effect.provide(
            TestSystem.layer({ store, backups: { dir: `${dir}/system`, keepScheduled } }),
          ),
        );
      }),
    );

  const check = Effect.fn("check")(function* (world: TestLifecycle.World) {
    const { value } = yield* Effect.flatMap(NodeHealth, (health) => health.read(world.admin));
    return yield* Effect.fromOption(
      Arr.findFirst(value.checks, ({ id }) => id === "offsite-database-backup"),
    );
  });

  const keysOf = (stub: TestS3.Stub, folder: string) =>
    Arr.map(
      Arr.filter([...stub.objects.keys()], (key) => key.startsWith(folder)),
      (key) => key.slice(folder.length),
    ).toSorted();

  const filesOf = (...backups: ReadonlyArray<{ readonly id: string }>) =>
    Arr.flatMap(backups, ({ id }) => [`${id}.db`, `${id}.json`]).toSorted();

  it.effect("uploads each verified backup whole, its manifest last, and never the master key", () =>
    onNode(({ world, dir, stub, folder }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const backups = yield* SystemBackups;
        const keyRing = yield* KeyRing;
        const before = yield* check(world);
        assert.strictEqual(before.status, "report");
        assert.include(before.found, "only stored on this node");

        const saved = yield* saveSettings({ systemBackupS3: bucketOf(stub, "/nodes/eu/") });
        const shown = yield* textOf(saved);
        assert.notInclude(shown, SECRET);
        assert.strictEqual(saved.systemBackupS3?.prefix, "nodes/eu");
        const waiting = yield* check(world);
        assert.strictEqual(waiting.status, "report");

        const backup = yield* backups.create(world.admin);
        yield* backups.offsite.syncOnce;
        assert.deepStrictEqual(keysOf(stub, folder), filesOf(backup));
        const local = yield* fs.readFile(`${dir}/system/${backup.id}.db`);
        assert.deepStrictEqual(stub.objects.get(`${folder}${backup.id}.db`), local);
        const puts = Arr.filter(stub.requests, (line) => line.startsWith("PUT "));
        assert.strictEqual(puts.at(-1), `PUT ${folder}${backup.id}.json`);

        const master = Redacted.value(keyRing.masterKey);
        for (const [key, bytes] of stub.objects) {
          assert.notInclude(key, "master");
          const content = Buffer.from(bytes);
          assert.isFalse(content.includes(master) || content.includes(Buffer.from(master, "hex")));
          assert.isFalse(content.includes(SECRET));
        }

        const status = yield* backups.offsite.status(world.admin);
        assert.strictEqual(status.folder, folder);
        assert.strictEqual(status.newest?.id, backup.id);
        assert.strictEqual(status.copies, 1);
        assert.isNull(status.problem);
        const listed = yield* backups.offsite.list(world.admin);
        assert.deepStrictEqual(listed, [backup]);
        const passing = yield* check(world);
        assert.strictEqual(passing.status, "pass");

        // A second pass has nothing to send.
        const sent = puts.length;
        yield* backups.offsite.syncOnce;
        assert.lengthOf(
          Arr.filter(stub.requests, (line) => line.startsWith("PUT ")),
          sent,
        );
      }),
    ),
  );

  it.effect("keeps backing up on the node while the bucket refuses, then catches up", () =>
    onNode(({ world, stub, down, folder }) =>
      Effect.gen(function* () {
        const backups = yield* SystemBackups;
        yield* saveSettings({ systemBackupS3: bucketOf(stub) });
        const first = yield* backups.runScheduled;
        yield* backups.offsite.syncOnce;

        down.now = true;
        yield* TestClock.adjust("1 second");
        const second = yield* backups.runScheduled;
        const third = yield* backups.create(world.admin);
        yield* backups.offsite.syncOnce;
        const local = yield* backups.list(world.admin);
        assert.sameMembers(
          Arr.map(local, ({ id }) => id),
          [first.id, second.id, third.id],
        );
        const failing = yield* check(world);
        assert.strictEqual(failing.status, "degraded");
        assert.include(failing.found, "AccessDenied");
        assert.include(failing.effect, "Local database backups continue");
        const status = yield* backups.offsite.status(world.admin);
        assert.strictEqual(status.newest?.id, first.id, "still says what the bucket had");
        const tested = yield* backups.offsite.test(world.admin);
        assert.isFalse(tested.ok);
        assert.include(tested.detail, "AccessDenied");
        const refused = yield* Effect.flip(backups.offsite.list(world.admin));
        assert.strictEqual(refused._tag, "SystemBackupFailed");

        down.now = false;
        yield* backups.offsite.syncOnce;
        assert.deepStrictEqual(keysOf(stub, folder), filesOf(first, second, third));
        const passing = yield* check(world);
        assert.strictEqual(passing.status, "pass");
        const works = yield* backups.offsite.test(world.admin);
        assert.deepStrictEqual(works, { ok: true, detail: null });
        assert.isFalse(Arr.some(keysOf(stub, folder), (key) => key.startsWith("test-")));
      }),
    ),
  );

  it.effect("prunes its own folder to the count it keeps, and no other node's", () =>
    onNode(({ world, stub, folder }) =>
      Effect.gen(function* () {
        const backups = yield* SystemBackups;
        const foreign = [
          "nodes/eu/ins_other/sbk_00000000000000000000000001.db",
          "nodes/eu/ins_other/sbk_00000000000000000000000001.json",
          "nodes/eu/sbk_00000000000000000000000002.db",
        ];
        for (const key of foreign) stub.objects.set(key, new Uint8Array([1]));
        stub.objects.set(`${folder}sbk_00000000000000000000000003.db`, new Uint8Array([1]));
        stub.objects.set(`${folder}notes.txt`, new Uint8Array([1]));
        yield* saveSettings({ systemBackupS3: bucketOf(stub) });
        const manual = yield* backups.create(world.admin);
        const taken: Array<System.SystemBackup> = [];
        for (let round = 0; round < 4; round++) {
          yield* TestClock.adjust("1 second");
          const backup = yield* backups.runScheduled;
          taken.push(backup);
          yield* backups.offsite.syncOnce;
        }
        assert.deepStrictEqual(
          keysOf(stub, folder),
          ["notes.txt", ...filesOf(manual, ...taken.slice(-2))].toSorted(),
          "an interrupted upload goes, a file alloco did not name stays",
        );
        for (const key of foreign) assert.isTrue(stub.objects.has(key), key);

        // Restoring an old database leaves older local backups than the bucket has: no churn.
        yield* Effect.forEach(taken.slice(-2), ({ id }) => backups.remove(world.admin, id), {
          concurrency: 1,
        });
        const requests = stub.requests.length;
        yield* backups.offsite.syncOnce;
        assert.isFalse(
          Arr.some(stub.requests.slice(requests), (line) => /^(?:PUT|DELETE)/u.test(line)),
          "deleting a backup on the node keeps its off-site copy",
        );
      }),
    ),
  );

  it.effect("keeps every copy when the newer one could not be uploaded", () =>
    onNode(
      ({ stub, down, folder }) =>
        Effect.gen(function* () {
          const backups = yield* SystemBackups;
          yield* saveSettings({ systemBackupS3: bucketOf(stub) });
          const first = yield* backups.runScheduled;
          yield* backups.offsite.syncOnce;
          yield* TestClock.adjust("1 second");
          yield* backups.runScheduled;
          down.now = true;
          yield* backups.offsite.syncOnce;
          assert.deepStrictEqual(keysOf(stub, folder), filesOf(first));
        }),
      1,
    ),
  );

  it.effect("keeps the last copy when the newer backup goes while another uploads", () =>
    onNode(
      ({ world, dir, stub, down, folder }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const backups = yield* SystemBackups;
          yield* saveSettings({ systemBackupS3: bucketOf(stub) });
          const older = yield* backups.runScheduled;
          yield* backups.offsite.syncOnce;
          yield* TestClock.adjust("1 second");
          const newer = yield* backups.runScheduled;
          yield* TestClock.adjust("1 second");
          const manual = yield* backups.create(world.admin);
          down.beforeManifest = Effect.orDie(fs.remove(`${dir}/system/${newer.id}.db`));
          yield* backups.offsite.syncOnce;
          assert.deepStrictEqual(keysOf(stub, folder), filesOf(older, manual));
        }),
      1,
    ),
  );

  it.effect("degrades once the newest copy is over two days old", () =>
    onNode(({ world, stub }) =>
      Effect.gen(function* () {
        const backups = yield* SystemBackups;
        yield* saveSettings({ systemBackupS3: bucketOf(stub) });
        yield* backups.runScheduled;
        yield* backups.offsite.syncOnce;
        yield* TestClock.adjust("2 days");
        const onTime = yield* check(world);
        assert.strictEqual(onTime.status, "pass");
        yield* TestClock.adjust("1 minute");
        const late = yield* check(world);
        assert.strictEqual(late.status, "degraded");
        assert.include(late.found, "newer than 2 days");
        yield* saveSettings({ systemBackupS3: null });
        const off = yield* check(world);
        assert.strictEqual(off.status, "report");
      }),
    ),
  );

  it.effect("keeps the stored key when an edit leaves it out, and refuses what cannot work", () =>
    onNode(({ stub }) =>
      Effect.gen(function* () {
        const { secretAccessKey: _, ...shown } = bucketOf(stub);
        const missing = yield* Effect.flip(saveSettings({ systemBackupS3: shown }));
        assert.deepInclude(missing, {
          _tag: "Invalid",
          pointer: "/systemBackupS3/secretAccessKey",
        });
        for (const [edit, field] of [
          [{ endpoint: "https://s3.example.com/path" }, "endpoint"],
          [{ endpoint: "ftp://s3.example.com" }, "endpoint"],
          [{ bucket: "No_Such" }, "bucket"],
          [{ prefix: "../other" }, "prefix"],
          [{ region: "eu west" }, "region"],
        ] as const) {
          const refused = yield* Effect.flip(
            saveSettings({ systemBackupS3: { ...bucketOf(stub), ...edit } }),
          );
          assert.deepInclude(refused, { _tag: "Invalid", pointer: `/systemBackupS3/${field}` });
        }
        yield* saveSettings({ systemBackupS3: bucketOf(stub) });
        yield* saveSettings({ systemBackupS3: { ...shown, prefix: "moved" } });
        const backups = yield* SystemBackups;
        yield* backups.runScheduled;
        yield* backups.offsite.syncOnce;
        assert.isTrue(Arr.some([...stub.objects.keys()], (key) => key.startsWith("moved/ins_")));
      }),
    ),
  );

  it.effect(
    "tells its state to whoever reads the node, and tests the bucket for its admin only",
    () =>
      onNode(({ world }) =>
        Effect.gen(function* () {
          const backups = yield* SystemBackups;
          const outsider = yield* TestAccess.agent(world.admin, []);
          const hidden = yield* Effect.flip(backups.offsite.status(outsider));
          assert.strictEqual(hidden._tag, "Forbidden");
          const refused = yield* Effect.flip(backups.offsite.test(outsider));
          assert.strictEqual(refused._tag, "Forbidden");
          const unset = yield* Effect.flip(backups.offsite.test(world.admin));
          assert.deepInclude(unset, { _tag: "Conflict", code: "backup_destination_invalid" });
        }),
      ),
  );

  it.effect("uploads on its own after a backup, with no one waiting for it", () =>
    onNode(({ world, stub, manifests, folder }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const backups = yield* SystemBackups;
          yield* saveSettings({ systemBackupS3: bucketOf(stub) });
          yield* backups.schedule;
          const manual = yield* backups.create(world.admin);
          const arrived = yield* Queue.take(manifests);
          assert.strictEqual(arrived, `${folder}${manual.id}.json`);
        }),
      ),
    ),
  );

  it.effect("downloads the newest copy, or a named one, for restore-db", () =>
    onNode(({ world, dir, stub, folder }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const backups = yield* SystemBackups;
        yield* saveSettings({ systemBackupS3: bucketOf(stub) });
        const old = yield* backups.create(world.admin);
        yield* TestClock.adjust("1 second");
        const newest = yield* backups.create(world.admin);
        yield* backups.offsite.syncOnce;
        const { secretAccessKey: _, ...bucket } = bucketOf(stub);
        const source = {
          bucket: { ...bucket, prefix: "nodes/eu" },
          secretAccessKey: TestS3.CREDENTIALS.secretAccessKey,
          installation: Option.none<string>(),
        };
        const fetching = (
          to: string,
          backup = Option.none<string>(),
          installation = Option.none<string>(),
        ) =>
          FetchBackup.fetch({ source: { ...source, installation }, backup, backupsDir: to }).pipe(
            Effect.provide(store),
          );

        const to = `${dir}/fetched/system`;
        const fetched = yield* fetching(to);
        assert.strictEqual(fetched.id, newest.id);
        assert.strictEqual(fetched.sha256, newest.sha256);
        const copy = yield* fs.readFile(fetched.file);
        const original = yield* fs.readFile(`${dir}/system/${newest.id}.db`);
        assert.deepStrictEqual(copy, original);
        const mode = (yield* fs.stat(fetched.file)).mode & 0o777;
        assert.strictEqual(mode, 0o600);
        const [manifest] = yield* BackupManifests.readLocal(to);
        assert.strictEqual(manifest?.createdAt, DateTime.toEpochMillis(newest.createdAt));

        // One flipped byte keeps the length, so only the checksum can tell.
        const damaged = Uint8Array.from(stub.objects.get(`${folder}${old.id}.db`) ?? []);
        damaged[100] = (damaged[100] ?? 0) ^ 1;
        stub.objects.set(`${folder}${old.id}.db`, damaged);
        const corrupt = yield* Effect.flip(fetching(to, Option.some(old.id)));
        assert.include(corrupt.message, "SHA-256");
        const kept = yield* fs.readDirectory(to);
        assert.deepStrictEqual(kept.toSorted(), filesOf(newest));

        const elsewhere = "nodes/eu/ins_other/";
        for (const name of filesOf(newest)) {
          const bytes = stub.objects.get(`${folder}${name}`);
          if (bytes !== undefined) stub.objects.set(`${elsewhere}${name}`, bytes);
        }
        const several = yield* Effect.flip(fetching(to));
        assert.include(several.message, "ins_other");
        const chosen = yield* fetching(to, Option.none(), Option.some("ins_other"));
        assert.strictEqual(chosen.installationId, "ins_other");
      }),
    ),
  );
});
