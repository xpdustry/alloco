/**
 * `alloco update shorten-ids` around its rewrite: what it refuses without touching the node, what
 * it says, and where it leaves the node however it ends.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Commands from "#cli/api/Commands.ts";
import * as CliExit from "#cli/api/Exit.ts";
import * as Settings from "#cli/api/Settings.ts";
import { updateCommand } from "#cli/system/UpdateCommand.ts";
import { Engine } from "#engine/Engine.ts";
import * as FakeEngine from "#engine/FakeEngine.ts";
import { FakeSelfContainersControl } from "#engine/FakeSelfContainers.ts";
import { Label } from "#engine/Labels.ts";
import { SelfContainers } from "#engine/SelfContainers.ts";
import { Host } from "#host/Host.ts";
import { containerGid, containerUid } from "#host/Ownership.ts";
import * as Logger from "#observability/Logger.ts";
import * as Offline from "#store/Offline.ts";
import * as ShortenIds from "#system/ShortenIds.ts";
import { withDatabase } from "#system/TestRecovery.ts";
import * as TestUpdater from "#system/TestUpdater.ts";
import { holdUpdaterLock } from "#system/UpdateParts.ts";
import * as UpdateRecord from "#system/UpdateRecord.ts";

import { ran } from "./TestOffline.ts";

const LIVE = `org_${"0".repeat(25)}1`;
const GONE = `org_${"0".repeat(25)}2`;
const decodeLaunch = Schema.decodeEffect(UpdateRecord.LaunchSettingsJson);
const encodeLaunch = Schema.encodeEffect(UpdateRecord.LaunchSettingsJson);
const decodeResult = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ outcome: Schema.String, organisations: Schema.Finite })),
);

/** The scripted node's data directory with its folders, two old organisations (one deleted), an engine. */
const world = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { dataDir } = yield* TestUpdater.UpdateWorld;
  const dirs = { volumes: `${dataDir}/v`, managed: `${dataDir}/m`, backups: `${dataDir}/b` };
  for (const dir of Object.values(dirs)) yield* fs.makeDirectory(dir);
  const launch = yield* Effect.flatMap(fs.readFileString(`${dataDir}/launch.json`), decodeLaunch);
  const env = {
    ...launch.env,
    ALLOCO_VOLUMES_DIR: dirs.volumes,
    ALLOCO_MANAGED_DIR: dirs.managed,
    ALLOCO_BACKUPS_DIR: dirs.backups,
  };
  const encoded = yield* encodeLaunch({ ...launch, env });
  yield* fs.writeFileString(`${dataDir}/launch.json`, encoded);
  const installation = yield* withDatabase(
    dataDir,
    SqlClient.SqlClient.use((sql) =>
      Effect.andThen(
        sql`INSERT INTO organisation (id, name, created_at, updated_at, deleted_at)
            VALUES (${LIVE}, 'games', 1, 1, NULL), (${GONE}, 'old', 1, 1, 2)`,
        sql<{ id: string }>`SELECT id FROM installation`,
      ),
    ),
  );
  const engine = yield* Layer.build(FakeEngine.layer({ installation: installation[0]?.id ?? "" }));
  const self = yield* FakeSelfContainersControl;
  const host = yield* Host;
  const containers = yield* SelfContainers;
  const platform = Layer.merge(
    Layer.succeedContext(Context.make(Host, host).pipe(Context.add(SelfContainers, containers))),
    Logger.layer,
  );
  const root = Commands.root([
    updateCommand(
      Settings.Json,
      () => platform,
      Effect.succeed(["node", "Cli.mjs", "update"]),
      () => Layer.succeedContext(engine),
    ),
  ]);
  const shorten = (args: ReadonlyArray<string>, stdin?: string) =>
    ran(CliExit.run(root, ["update", "shorten-ids", "--data-dir", dataDir, ...args]), stdin);
  const node = () => self.byName("alloco");
  const seedNode = (running: boolean, restartPolicy: string) => {
    const found = node();
    if (found !== undefined) self.seed({ ...found, running, restartPolicy });
  };
  // Read-only, as booting the store would migrate it and settle a restore-db.
  const longLeft = (count: number) =>
    Offline.read(
      `${dataDir}/alloco.db`,
      SqlClient.SqlClient.use(
        (sql) => sql`SELECT id FROM organisation WHERE id IN (${LIVE}, ${GONE})`,
      ),
    ).pipe(Effect.map((rows) => assert.strictEqual(rows.length, count)));
  const noLeftover = Effect.map(fs.exists(`${dataDir}/ids.shortening`), (found) =>
    assert.isFalse(found),
  );
  return { dataDir, dirs, engine, self, shorten, node, seedNode, longLeft, noLeftover };
});

describe("alloco update shorten-ids", () => {
  it.effect("refuses before it touches the node or Docker", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, self, shorten, node, seedNode, longLeft } = yield* world;
      // Parked by somebody else, as an updater does: it stays parked.
      seedNode(false, "no");
      const refused = Effect.fn("refused")(function* (says: string) {
        const result = yield* shorten(["--yes"]);
        assert.strictEqual(result.code, 1, result.err);
        assert.include(result.err, says);
        assert.notInclude(result.err, "alloco runs again");
        assert.deepStrictEqual(self.calls(), []);
        assert.strictEqual(node()?.restartPolicy, "no");
        yield* longLeft(2);
      });

      yield* Effect.scoped(Effect.andThen(holdUpdaterLock(dataDir), refused("updater.lock")));
      yield* fs.writeFileString(`${dataDir}/restore.alloco.db`, "");
      yield* refused("restore-db is unfinished");
      yield* fs.remove(`${dataDir}/restore.alloco.db`, { force: true });

      // A release before this one's: opening the database would migrate it before the copy.
      yield* withDatabase(
        dataDir,
        SqlClient.SqlClient.use(
          (sql) =>
            sql`DELETE FROM effect_sql_migrations WHERE migration_id = (SELECT max(migration_id) FROM effect_sql_migrations)`,
        ),
      );
      const before = yield* fs.readFile(`${dataDir}/alloco.db`);
      yield* refused("update the node to this release first");
      const after = yield* fs.readFile(`${dataDir}/alloco.db`);
      assert.deepStrictEqual(after, before);
    }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );

  it.effect("names a container that is not its own, and stops nothing", () =>
    Effect.gen(function* () {
      const { self, shorten, engine, node } = yield* world;
      const docker = Context.get(engine, Engine);
      const control = Context.get(engine, FakeEngine.FakeEngineControl);
      yield* control.addImage("busybox");
      const spec = {
        kind: "server",
        image: "busybox",
        resources: { cpuMillis: 100, memoryBytes: 64 * 1024 * 1024 },
        user: { uid: containerUid(1000), gid: containerGid(1000) },
        network: { mode: "none" },
      } as const;
      // A server's labels under another name.
      const copy = yield* docker.createContainer({
        ...spec,
        name: "paper-copy",
        labels: { [Label.unit]: `unt_${"0".repeat(25)}3` },
      });
      const first = yield* shorten(["--yes"]);
      assert.strictEqual(first.code, 1, first.err);
      assert.include(first.err, "alloco does not run paper-copy");
      yield* docker.removeContainer(copy, { force: true });

      // Something else on a project network.
      const network = yield* docker.createNetwork({ name: "games", kind: "project-network" });
      const tool = yield* control.plantForeignContainer("pgadmin", {});
      yield* control.connectNetwork(network, tool);
      const second = yield* shorten(["--yes"]);
      assert.strictEqual(second.code, 1, second.err);
      assert.include(second.err, `${tool} on games`);
      assert.deepStrictEqual(self.calls(), []);
      assert.isTrue(node()?.running);
    }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );

  it.effect("says no change when declined, and prints one JSON object when done", () =>
    Effect.gen(function* () {
      const { dataDir, dirs, self, shorten, node, seedNode, longLeft, noLeftover } = yield* world;
      seedNode(true, "unless-stopped");
      const declined = yield* shorten([], "no\n");
      assert.strictEqual(declined.code, 0, declined.err);
      assert.strictEqual(declined.out, "nothing was changed");
      assert.include(declined.err, "1 organisation, 0 projects and 0 servers");
      assert.deepStrictEqual(self.calls(), []);

      const done = yield* shorten(["--yes", "--json"]);
      assert.strictEqual(done.code, 0, done.err);
      const result = yield* decodeResult(done.out);
      assert.deepStrictEqual(result, { outcome: "shortened", organisations: 1 });
      assert.include(done.err, "ids.counter_settled");
      // The way back, as the host runs it.
      assert.include(
        done.err,
        `docker run --rm --userns host --volumes-from alloco ${TestUpdater.OLD_IMAGE} alloco recover restore-db --data-dir ${dataDir} --backups-dir ${dirs.backups}/system --volumes-dir ${dirs.volumes} --backup sbk_`,
      );
      assert.include(done.err, "| xargs -r docker rm -f");
      assert.include(
        done.err,
        "docker update --restart unless-stopped alloco && docker start alloco",
      );
      yield* longLeft(0);
      assert.isTrue(node()?.running);
      assert.strictEqual(node()?.restartPolicy, "unless-stopped");
      yield* noLeftover;
    }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );

  it.effect("starts the node again unless it failed after the commit; the next run finishes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, dirs, shorten, node, seedNode, longLeft, noLeftover } = yield* world;
      seedNode(true, "unless-stopped");
      // The copy cannot be written: nothing changed, the node runs again as it did.
      yield* fs.writeFileString(`${dirs.backups}/system`, "");
      const before = yield* shorten(["--yes"]);
      assert.strictEqual(before.code, 1);
      assert.include(before.err, "The IDs were not changed. alloco runs again");
      assert.isTrue(node()?.running);
      assert.strictEqual(node()?.restartPolicy, "unless-stopped");
      yield* longLeft(2);
      yield* fs.remove(`${dirs.backups}/system`);

      // The consoles cannot be moved: the IDs are short, the node stays parked until they are.
      yield* fs.writeFileString(`${dataDir}/console`, "");
      const after = yield* shorten(["--yes"]);
      assert.strictEqual(after.code, 1);
      assert.include(after.err, "folders are still to move: alloco stays stopped");
      assert.isFalse(node()?.running);
      assert.strictEqual(node()?.restartPolicy, "no");
      yield* longLeft(0);

      // Still not: nothing it knows of the moves is lost, and it claims no IDs unchanged.
      const again = yield* shorten([]);
      assert.strictEqual(again.code, 1);
      assert.include(again.err, "folders are still to move: alloco stays stopped");
      assert.isFalse(node()?.running);

      // Nor does it guess when the file that knows cannot be read.
      const kept = yield* fs.readFileString(`${dataDir}/ids.shortening`);
      yield* fs.writeFileString(`${dataDir}/ids.shortening`, "{trunc");
      const unread = yield* shorten([]);
      assert.strictEqual(unread.code, 1);
      assert.include(unread.err, "ids.shortening, which an earlier run left, cannot be read");
      yield* fs.writeFileString(`${dataDir}/ids.shortening`, kept);

      yield* fs.remove(`${dataDir}/console`);
      const finished = yield* shorten([]);
      assert.strictEqual(finished.code, 0, finished.err);
      assert.include(finished.out, "finished the moves of the last run");
      // The policy the node had before the first run, which the leftover file kept.
      assert.isTrue(node()?.running);
      assert.strictEqual(node()?.restartPolicy, "unless-stopped");
      yield* noLeftover;
    }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );

  it.effect("starts a node an earlier run left parked, whatever this one comes to", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, shorten, node, seedNode, longLeft, noLeftover } = yield* world;
      // Killed after it parked the node and before it changed anything.
      seedNode(false, "no");
      yield* fs.writeFileString(`${dataDir}/ids.shortening`, `{"policy":"on-failure","ids":{}}`);
      const declined = yield* shorten([], "no\n");
      assert.strictEqual(declined.code, 0, declined.err);
      assert.include(declined.err, "The IDs were not changed. alloco runs again");
      assert.isTrue(node()?.running);
      assert.strictEqual(node()?.restartPolicy, "on-failure");
      yield* longLeft(2);
      yield* noLeftover;
    }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );

  it.effect("says the IDs are short when only the start fails, and leaves a running node be", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir, self, shorten, node, seedNode, longLeft, noLeftover } = yield* world;
      seedNode(true, "unless-stopped");
      self.onCall((operation) =>
        operation === "start" ? Effect.die(new Error("no engine")) : Effect.void,
      );
      const unstarted = yield* shorten(["--yes"]);
      assert.notStrictEqual(unstarted.code, 0);
      assert.include(
        unstarted.err,
        "The IDs are shortened and every folder moved, but alloco could not be started as it was: docker update --restart unless-stopped alloco && docker start alloco",
      );
      assert.notInclude(unstarted.err, "not changed");
      yield* longLeft(0);

      // Started by hand, as told: the file is stale, and the node is not stopped over it.
      const stale = yield* fs.exists(`${dataDir}/ids.shortening`);
      assert.isTrue(stale);
      self.onCall(() => Effect.void);
      seedNode(true, "always");
      const calls = self.calls().length;
      const after = yield* shorten([]);
      assert.strictEqual(after.code, 0, after.err);
      assert.strictEqual(after.out, "no long IDs to shorten");
      assert.lengthOf(self.calls(), calls);
      assert.strictEqual(node()?.restartPolicy, "always");
      yield* noLeftover;
    }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );

  it.effect("starts the node again when interrupted, and says so", () =>
    Effect.gen(function* () {
      const { dataDir, engine, node, longLeft } = yield* world;
      const left: Array<string> = [];
      const fiber = yield* ShortenIds.run({
        dataDir,
        container: "alloco",
        engine: () => Layer.succeedContext(engine),
        confirm: () => Effect.succeed(true),
        // Ctrl-C once the copy is taken, while servers stop.
        copied: () => Effect.interrupt,
        left: (where) =>
          Effect.sync(() => {
            left.push(where);
          }),
      }).pipe(Effect.forkChild);
      yield* Fiber.await(fiber);
      assert.deepStrictEqual(left, ["started"]);
      assert.isTrue(node()?.running);
      assert.strictEqual(node()?.restartPolicy, "always");
      yield* longLeft(2);
    }).pipe(Effect.scoped, Effect.provide(TestUpdater.layer)),
  );
});
