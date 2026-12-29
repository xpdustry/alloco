import * as BunSqlite from "bun:sqlite";

import { VERSION } from "@alloco/contract";
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { FakeSelfContainersControl } from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { HostFsError } from "@alloco/runtime/host/HostErrors.ts";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import { Reactivity } from "effect/reactivity";
import type { SqlError } from "effect/sql";

import { WriteSql } from "#store/WriteSql.ts";

import * as BootGuard from "./BootGuard.ts";
import * as HealthChecks from "./HealthChecks.ts";
import { UPDATE_LABEL } from "./Launch.ts";
import {
  crashes,
  DEADLINE_SECONDS,
  finishes,
  imageId,
  layer as world,
  OLD_IMAGE_ID,
  PREVIOUS,
  type Recorded,
  recordedAt,
  resumeOnce,
  restored,
  runOnce,
  swapped,
  TARGET,
  UPDATE_ID,
  UpdateWorld,
} from "./TestUpdater.ts";
import { sha256Of } from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

/** The run stopped on a failure it reported, not a crash. */
const stops = Effect.fn("stops")(function* <A, E, R>(
  run: Effect.Effect<Exit.Exit<A, E>, never, R>,
  includes: string,
) {
  const exit = yield* run;
  const failure = Exit.isFailure(exit)
    ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
    : exit;
  const command = Predicate.hasProperty(failure, "command") ? `\n${String(failure.command)}` : "";
  assert.isTrue(Exit.isFailure(exit));
  assert.include(`${String(failure)}${command}`, includes);
});

/** No container was touched and nothing recorded. */
const untouched = Effect.gen(function* () {
  const containers = yield* FakeSelfContainersControl;
  const { dataDir } = yield* UpdateWorld;
  const fs = yield* FileSystem.FileSystem;
  assert.deepStrictEqual(containers.calls(), []);
  const files = yield* fs.readDirectory(dataDir);
  assert.isFalse(
    files.some((file) => file.startsWith("update.")),
    files.join(),
  );
});

const RUNNING_OP = "op_running";
const WAITING_OP = "op_waiting";

/** Writes straight to the store, as the node being updated would while it still runs. */
const onStore = Effect.fn("onStore")(function* (
  statement: Effect.Effect<unknown, SqlError.SqlError, WriteSql>,
) {
  const { dataDir } = yield* UpdateWorld;
  yield* Effect.scoped(
    Effect.provideServiceEffect(
      statement,
      WriteSql,
      SqliteClient.make({ filename: `${dataDir}/alloco.db` }),
    ),
  ).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), Effect.orDie);
});

const unfinished = (id: string, state: "running" | "needs_attention") =>
  onStore(
    WriteSql.use(
      (sql) => sql`
      INSERT INTO operation (id, kind, actor, state, scope, created_at)
      VALUES (${id}, 'backup', 'system', ${state}, 'node', 1)
    `,
    ),
  );

const finishAll = onStore(
  WriteSql.use(
    (sql) => sql`UPDATE operation SET state = 'done', finished_at = 2 WHERE finished_at IS NULL`,
  ),
);

/**
 * Runs `effect` with a wall clock an hour further on at every reading, as across a host asleep:
 * everything else, `TestClock.adjust` included, still reaches the test clock underneath.
 */
const leapingWallClock = Effect.fn("leapingWallClock")(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  const clock = yield* Clock.Clock;
  let leaps = 0;
  const wall = () => {
    leaps += 1;
    return clock.currentTimeMillisUnsafe() + leaps * 3_600_000;
  };
  const leapt: Partial<Clock.Clock> = {
    currentTimeMillisUnsafe: wall,
    currentTimeMillis: Effect.sync(wall),
    currentTimeNanosUnsafe: () => BigInt(wall()) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(wall()) * 1_000_000n),
  };
  const leaping = new Proxy(clock, {
    get: (target, key) => {
      if (Object.hasOwn(leapt, key)) return Reflect.get(leapt, key);
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return yield* Effect.provideService(effect, Clock.Clock, leaping);
});

describe("Updater", () => {
  it.effect("swaps the node, holding the store lock only while it copies", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const record = yield* finishes(runOnce(), "done");
      yield* swapped;
      assert.isNull(record.failure);
      assert.deepStrictEqual(node.lockReleases(), ["running"]);
      yield* stops(resumeOnce(), "Nothing to resume");
      // The answer was lost, and whoever asked asks again.
      const again = yield* finishes(runOnce(), "done");
      assert.strictEqual(again.updatedAt, record.updatedAt);
    }).pipe(Effect.provide(world)),
  );

  it.effect.each([UpdateRecord.DATABASE_COPY, "update.running.json"])(
    "takes no changes while it cannot remove %s, and a resume ends it",
    (stuck) =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        const host = yield* Host;
        const failing = Host.of({
          ...host,
          removePath: (root, relPath) =>
            relPath === stuck
              ? HostFsError.make({ operation: "remove", path: relPath, detail: "EIO" })
              : host.removePath(root, relPath),
        });
        const says = "the node takes no changes until the update is over";
        yield* stops(runOnce().pipe(Effect.provideService(Host, failing)), says);
        const isTaken = yield* node.takesChange;
        assert.isFalse(isTaken);
        const record = yield* Effect.flatMap(UpdateRecord.read(node.dataDir), Effect.fromOption);
        assert.strictEqual(HealthChecks.lastUpdate(record, "alloco").status, "report");
        const isAccepted = stuck === "update.running.json";
        if (isAccepted) yield* stops(resumeOnce().pipe(Effect.provideService(Host, failing)), says);
        yield* finishes(resumeOnce(), isAccepted ? "done" : "rolled_back");
        yield* isAccepted ? swapped : restored;
        const isTakenNow = yield* node.takesChange;
        assert.isTrue(isTakenNow);
      }).pipe(Effect.provide(world)),
  );

  it.effect("puts no alloco on a host that had none", () =>
    Effect.gen(function* () {
      const { dataDir } = yield* UpdateWorld;
      const fs = yield* FileSystem.FileSystem;
      const binDir = `${dataDir.slice(0, -"/data".length)}/bin`;
      yield* fs.remove(`${binDir}/alloco`);
      yield* finishes(runOnce(), "done");
      const placed = yield* fs.readDirectory(binDir);
      assert.deepStrictEqual(placed, []);
    }).pipe(Effect.provide(world)),
  );

  it.effect("restarts the node with the image it runs", () =>
    Effect.gen(function* () {
      const record = yield* finishes(runOnce({ target: undefined }), "done");
      assert.strictEqual(record.kind, "restart");
      const containers = yield* FakeSelfContainersControl;
      const node = containers.byName("alloco");
      assert.deepInclude(node, { image: OLD_IMAGE_ID, running: true });
      assert.notStrictEqual(node?.id, "old-1");
      assert.strictEqual(node?.env["ALLOCO_IMAGE_DIGEST"], "sha256:old");
    }).pipe(Effect.provide(world)),
  );

  it.effect("counts an update that it cannot read as one that is not over", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const fs = yield* FileSystem.FileSystem;
      const marker = `${node.dataDir}/update.running.json`;
      yield* fs.writeFileString(marker, '{"format":2,"release":"2999.1.0"}');
      const isTaken = yield* node.takesChange;
      assert.isFalse(isTaken);
      yield* stops(runOnce(), "Alloco 2999.1.0 began this");
      yield* stops(resumeOnce(), "Alloco 2999.1.0 began this");
      const boot = BootGuard.layer({ dataDir: node.dataDir, updateId: UPDATE_ID });
      const refused = yield* Effect.flip(Effect.scoped(Layer.build(boot)));
      assert.include(refused.message, "the alloco of 2999.1.0");
      yield* fs.writeFileString(marker, "{");
      const broken = yield* Effect.flip(UpdateRecord.read(node.dataDir));
      assert.include(broken.message, "repair or remove it by hand");
      const host = yield* Host;
      const failing = (detail: string) =>
        Effect.flip(UpdateRecord.read(node.dataDir)).pipe(
          Effect.provideService(
            Host,
            Host.of({
              ...host,
              readFile: (path) => HostFsError.make({ operation: "read", path, detail }),
            }),
          ),
        );
      const denied = yield* failing("EACCES: permission denied");
      assert.notInclude(denied.message, "reboot");
      const down = yield* failing("EIO");
      assert.include(down.message, UpdateRecord.DISK_ADVICE);
      assert.notInclude(down.message, "by hand");
    }).pipe(Effect.provide(world)),
  );

  it.effect("times how long a node stays ready on the monotonic clock, not the wall clock", () =>
    Effect.gen(function* () {
      const { script } = yield* UpdateWorld;
      script.flipAfter = 3;
      yield* finishes(leapingWallClock(runOnce()), "rolled_back");
      yield* restored;
    }).pipe(Effect.provide(world)),
  );

  it.effect("goes back with what a killed node had written only to its log", () =>
    Effect.gen(function* () {
      const { dataDir, script } = yield* UpdateWorld;
      const fs = yield* FileSystem.FileSystem;
      const file = `${dataDir}/alloco.db`;
      const db = new BunSqlite.Database(file);
      db.exec("PRAGMA wal_autocheckpoint = 0");
      db.exec("UPDATE installation SET build_settings_revision = 4242");
      const [main, wal] = [yield* fs.readFile(file), yield* fs.readFile(`${file}-wal`)];
      db.close();
      yield* fs.writeFile(file, main);
      yield* fs.writeFile(`${file}-wal`, wal);
      script.crashLoop = true;
      yield* finishes(runOnce(), "rolled_back");
      yield* restored;
      const back = new BunSqlite.Database(file);
      const row = back.query("SELECT build_settings_revision AS revision FROM installation").get();
      back.close();
      assert.deepStrictEqual(row, { revision: 4242 });
    }).pipe(Effect.provide(world)),
  );

  it.effect("goes back when the new node exits right after its last answer", () =>
    Effect.gen(function* () {
      const containers = yield* SelfContainers;
      let last = -1;
      const falling = SelfContainers.of({
        ...containers,
        inspect: Effect.fnUntraced(function* (ref) {
          const found = yield* containers.inspect(ref);
          const at = yield* Clock.currentTimeMillis;
          if (!Option.exists(found, ({ image }) => image === imageId("a"))) return found;
          const isSecond = at === last;
          last = at;
          return Option.map(found, (node) => ({ ...node, running: node.running && !isSecond }));
        }),
      });
      const record = yield* finishes(
        runOnce().pipe(Effect.provideService(SelfContainers, falling)),
        "rolled_back",
      );
      assert.include(record.failure, "the container exited");
    }).pipe(Effect.provide(world)),
  );

  it.effect("starts the new node it made when containerd's answer is lost", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const containers = yield* SelfContainers;
      let isLost = false;
      const flaky = SelfContainers.of({
        ...containers,
        start: (id) =>
          Effect.suspend(() => {
            if (isLost) return containers.start(id);
            isLost = true;
            return Effect.andThen(
              Queue.offer(node.answered, { url: "start", pending: new Set() }),
              EngineOffline.make({ operation: "start", cause: "no answer" }),
            );
          }),
      });
      yield* finishes(runOnce().pipe(Effect.provideService(SelfContainers, flaky)), "done");
      yield* swapped;
    }).pipe(Effect.provide(world)),
  );

  type Script = (typeof UpdateWorld.Service)["script"];
  it.effect.each<readonly [string, Partial<Script>, string]>([
    ["never answers", { newNode: "down" }, `after ${DEADLINE_SECONDS}s, it does not answer`],
    [
      "exits as it boots",
      { newNode: "down", crashLoop: true },
      "the container restarted 2 time(s)",
    ],
    ["is another build", { newNode: "other-build" }, "runs 0.1.0 (sha256:other)"],
    ["cannot reach the engine", { newNode: "no-engine" }, "The container engine is not answering."],
    ["exits after its last answer", { exitsAfter: 4 }, "the container exited"],
    ["is not ready for long", { flipAfter: 2 }, "The container engine is not answering."],
  ])("goes back when the new node %s", ([, script, says]) =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      Object.assign(node.script, script);
      const record = yield* finishes(runOnce(), "rolled_back");
      assert.include(record.failure, says);
      assert.include(record.failure, `Read its log: ${node.failedLog}`);
      yield* restored;
      // The container of the old image was made before: nothing is pulled.
      const containers = yield* FakeSelfContainersControl;
      assert.isFalse(containers.calls().some((call) => call.startsWith("pull:")));
      // The copy and the restore each held the lock.
      assert.deepStrictEqual(node.lockReleases(), ["running", "rolling_back"]);
      const isTaken = yield* node.takesChange;
      assert.isTrue(isTaken);
    }).pipe(Effect.provide(world)),
  );

  it.effect("goes back to the node as it ran, whatever launch.json says by then", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const fs = yield* FileSystem.FileSystem;
      const file = `${node.dataDir}/launch.json`;
      const text = yield* fs.readFileString(file);
      const edited = text
        .replace('"ALLOCO_PORT":"4180"', '"ALLOCO_PORT":"1","BAD":"1"')
        .replace('/logs"', '/data"');
      yield* fs.writeFileString(file, edited);
      node.script.newNode = "down";
      yield* finishes(runOnce(), "rolled_back");
      yield* restored;
      const containers = yield* FakeSelfContainersControl;
      const { env, logPath } = yield* Effect.fromNullishOr(containers.byName("alloco"));
      assert.deepStrictEqual([env["ALLOCO_PORT"], env["BAD"]], ["4180", undefined]);
      assert.include(logPath, "/logs/");
    }).pipe(Effect.provide(world)),
  );

  describe("refuses, touching nothing,", () => {
    const launch = Effect.fn("launch")(function* (change: (text: string) => string) {
      const { dataDir } = yield* UpdateWorld;
      const fs = yield* FileSystem.FileSystem;
      const file = `${dataDir}/launch.json`;
      const text = yield* fs.readFileString(file);
      yield* fs.writeFileString(file, change(text));
    });
    const old = Effect.flatMap(FakeSelfContainersControl, (containers) =>
      Effect.fromNullishOr(containers.byName("alloco")),
    );
    const seeded = Effect.fn("seeded")(function* (
      change: (node: Effect.Success<typeof old>) => object,
    ) {
      const node = yield* old;
      (yield* FakeSelfContainersControl).seed({ ...node, ...change(node) });
    });
    it.effect.each([
      ["a launch.json that does not parse", launch((text) => `{}\n${text}`), {}, "settings"],
      [
        "another node's launch.json",
        launch((text) => text.replace('"name":"alloco"', '"name":"alloco-other"')),
        {},
        "is for container alloco-other",
      ],
      [
        "a node whose image is gone",
        seeded(() => ({ imageId: imageId("9") })),
        {},
        "could not go back to it",
      ],
      [
        "a node with another data directory",
        seeded(({ env }) => ({ env: { ...env, ALLOCO_DATA_DIR: "/srv/blue/data" } })),
        {},
        "does not use the data directory",
      ],
      [
        "an image that is not the pinned digest",
        Effect.map(FakeSelfContainersControl, (containers) =>
          containers.addImage(TARGET.image, { id: imageId("b"), repoDigests: [] }),
        ),
        {},
        `is not ${TARGET.digest}`,
      ],
      [
        "an image of another release than it is said to be",
        Effect.void,
        { target: { ...TARGET, version: "2027.1.1" } },
        "is alloco 0.1.0, not 2027.1.1",
      ],
      [
        "a node of another release, naming the command for the host",
        Effect.void,
        { version: "2027.1.1", manifest: "/m.json" },
        "/bin/alloco update node --container alloco --manifest /m.json",
      ],
      [
        "an older release",
        Effect.void,
        { target: { ...TARGET, version: `${VERSION}-dev` } },
        "never goes to an older release",
      ],
    ] as const)("%s", ([, arrange, change, says]) =>
      Effect.gen(function* () {
        yield* arrange;
        yield* stops(runOnce(change), says);
        yield* untouched;
        assert.isTrue((yield* old).running);
      }).pipe(Effect.provide(world)),
    );
  });

  it.effect(
    "leaves another installation's container alone, though its update has the same ID",
    () =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        const containers = yield* FakeSelfContainersControl;
        const other = { ALLOCO_DATA_DIR: "/srv/other/data", ALLOCO_UPDATE_ID: UPDATE_ID };
        const seeded = {
          image: "other",
          running: true,
          restartPolicy: "always",
          labels: { [UPDATE_LABEL]: UPDATE_ID },
          env: other,
        } as const;
        containers.seed({ ...seeded, id: "other", name: "alloco-other" });
        node.script.newNode = "down";
        yield* finishes(runOnce(), "rolled_back");
        const spared = containers.byName("alloco-other");
        assert.deepEqual([spared?.id, spared?.running], ["other", true]);

        // Not even one that took this node's name while the update was interrupted.
        node.script.dieAfterRecording = ({ updateId, isCopied }) => updateId === "u2" && isCopied;
        yield* crashes(runOnce({ updateId: "u2" }));
        node.script.dieAfterRecording = undefined;
        const labels = { [UPDATE_LABEL]: "u2" };
        containers.seed({ ...seeded, id: "taken", name: "alloco", labels });
        yield* stops(resumeOnce(), "container name alloco is taken by taken");
        const taken = containers.byName("alloco");
        assert.deepEqual([taken?.id, taken?.running], ["taken", true]);
        yield* (yield* SelfContainers).remove(ContainerId.make("taken"));
        yield* finishes(resumeOnce(), "rolled_back");
      }).pipe(Effect.provide(world)),
  );

  it.effect("removes no other container that has the name of the way back", () =>
    Effect.gen(function* () {
      const containers = yield* FakeSelfContainersControl;
      containers.seed({
        id: "other",
        name: "alloco-previous",
        image: "other",
        running: true,
        restartPolicy: "always",
        labels: { [UPDATE_LABEL]: UPDATE_ID },
        env: { ALLOCO_DATA_DIR: "/srv/other/data" },
      });
      yield* stops(runOnce(), "The container name alloco-previous is taken");
      yield* untouched;
    }).pipe(Effect.provide(world)),
  );

  it.effect("is over only once the previous node answers ready as the build it was", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      node.script.newNode = "down";
      node.script.oldBuild = "sha256:else";
      yield* stops(runOnce({ deadlineSeconds: 3 }), "The previous release is not ready");
      node.script.oldBuild = undefined;
      node.script.oldDown = true;
      const says = "not ready: after 3s, it does not answer. Run `alloco node logs alloco`";
      const host = yield* Host;
      const containers = yield* FakeSelfContainersControl;
      const running: Array<ReadonlyArray<string>> = [];
      const watched = Host.of({
        ...host,
        acquireStoreLock: (path) =>
          Effect.suspend(() => {
            if (path.endsWith("/store.lock")) {
              running.push(
                containers
                  .all()
                  .filter((container) => container.running)
                  .map(({ name }) => name),
              );
            }
            return host.acquireStoreLock(path);
          }),
      });
      const again = resumeOnce({ deadlineSeconds: 3 }).pipe(Effect.provideService(Host, watched));
      yield* stops(again, says);
      assert.deepStrictEqual(running, [[]], "nothing uses the database while it is put back");
      const left = yield* recordedAt("rolling_back");
      assert.include(left.failure, "check: 0.1.0 failed to start");
      const boots = (record: UpdateRecord.UpdateRecord) =>
        [PREVIOUS, UPDATE_ID, undefined].map((by) => BootGuard.refusal(record, by) === undefined);
      assert.deepStrictEqual(boots(left), [true, false, false]);
      const isTaken = yield* node.takesChange;
      assert.isFalse(isTaken);
      node.script.oldDown = false;
      const record = yield* finishes(resumeOnce(), "rolled_back");
      yield* restored;
      assert.deepStrictEqual(boots(record), [true, false, true]);
    }).pipe(Effect.provide(world)),
  );

  describe("sets the release's gateway and builder images in launch.json", () => {
    const GATEWAY = "ghcr.io/xpdustry/alloco-gateway@sha256:new";
    const BUILDER = "moby/buildkit@sha256:new";
    const RELEASE = { ...TARGET, gatewayImage: GATEWAY, builderImage: BUILDER };
    const withOldImages = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const containers = yield* FakeSelfContainersControl;
      const { dataDir } = yield* UpdateWorld;
      const file = `${dataDir}/launch.json`;
      const launch = yield* fs.readFileString(file);
      const old = launch.replace(
        '"ALLOCO_PORT":"4180"',
        '"ALLOCO_PORT":"4180","ALLOCO_GATEWAY_IMAGE":"gateway@sha256:old","ALLOCO_BUILDER_IMAGE":"buildkit@sha256:old"',
      );
      yield* fs.writeFileString(file, old);
      containers.addImage(GATEWAY, { id: imageId("e"), repoDigests: [GATEWAY] });
      containers.addRemote(BUILDER, { id: imageId("b"), repoDigests: [BUILDER] });
      return { file, old };
    });

    it.effect("for the candidate, pulling one it lacks first", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { file } = yield* withOldImages;
        yield* finishes(runOnce({ target: RELEASE }), "done");
        const containers = yield* FakeSelfContainersControl;
        assert.include(containers.calls(), `pull:${BUILDER}`);
        assert.deepInclude(containers.byName("alloco")?.env ?? {}, {
          ALLOCO_GATEWAY_IMAGE: GATEWAY,
          ALLOCO_BUILDER_IMAGE: BUILDER,
          ALLOCO_PORT: "4180",
        });
        const launch = yield* fs.readFileString(file);
        assert.include(launch, GATEWAY);
      }).pipe(Effect.provide(world)),
    );

    it.effect("and a rollback puts the previous ones back", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const node = yield* UpdateWorld;
        const { file, old } = yield* withOldImages;
        node.script.newNode = "down";
        yield* finishes(runOnce({ target: RELEASE }), "rolled_back");
        yield* restored;
        const putBack = yield* fs.readFileString(file);
        assert.strictEqual(putBack, old);
      }).pipe(Effect.provide(world)),
    );

    it.effect("refusing before anything changes when one cannot be pulled", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { file, old } = yield* withOldImages;
        yield* Effect.flatMap(FakeSelfContainersControl, (containers) =>
          Effect.sync(() => containers.removeRemote(BUILDER)),
        );
        yield* stops(runOnce({ target: RELEASE }), `Cannot pull ${BUILDER}`);
        const kept = yield* fs.readFileString(file);
        assert.strictEqual(kept, old);
        const { dataDir } = yield* UpdateWorld;
        const recorded = yield* UpdateRecord.read(dataDir);
        assert.isTrue(Option.isNone(recorded));
      }).pipe(Effect.provide(world)),
    );
  });

  describe("refuses to hand over a store with unfinished operations", () => {
    it.effect("before anything is recorded or touched, naming each one", () =>
      Effect.gen(function* () {
        yield* unfinished(RUNNING_OP, "running");
        yield* unfinished(WAITING_OP, "needs_attention");
        yield* stops(runOnce(), "2 unfinished operation(s)");
        yield* stops(runOnce(), `${WAITING_OP} (backup, needs_attention)`);
        yield* untouched;
        yield* finishAll;
        yield* finishes(runOnce(), "done");
        yield* swapped;
      }).pipe(Effect.provide(world)),
    );

    it.effect("left by the old node as it stopped, rolling back to it under the store lock", () =>
      Effect.gen(function* () {
        const containers = yield* FakeSelfContainersControl;
        const context = yield* Effect.context<UpdateWorld>();
        const insert = Effect.provideContext(unfinished(RUNNING_OP, "running"), context);
        let inserted = false;
        containers.onCall((operation) =>
          operation === "stop" && !inserted
            ? Effect.andThen(
                Effect.sync(() => {
                  inserted = true;
                }),
                insert,
              )
            : Effect.void,
        );
        const record = yield* finishes(runOnce(), "rolled_back");
        assert.include(record.failure, `handover: 1 unfinished operation(s): ${RUNNING_OP}`);
        yield* restored;
        assert.lengthOf(
          containers.calls().filter((call) => call === "create:alloco"),
          0,
        );
      }).pipe(Effect.provide(world)),
    );
  });

  describe("under lock contention", () => {
    it.effect("refuses a second updater, changing nothing", () =>
      Effect.gen(function* () {
        const { dataDir } = yield* UpdateWorld;
        const host = yield* Host;
        yield* host.acquireStoreLock(`${dataDir}/updater.lock`);
        for (const call of [runOnce(), resumeOnce()]) {
          yield* stops(call, "Another update, install or recovery is using");
        }
        yield* untouched;
      }).pipe(Effect.scoped, Effect.provide(world)),
    );

    it.effect("rolls back to the old node when something else holds the store", () =>
      Effect.gen(function* () {
        const { dataDir } = yield* UpdateWorld;
        const host = yield* Host;
        yield* host.acquireStoreLock(`${dataDir}/store.lock`);
        const record = yield* finishes(runOnce(), "rolled_back");
        assert.include(record.failure, "handover:");
        yield* restored;
      }).pipe(Effect.scoped, Effect.provide(world)),
    );
  });

  describe("after a run that broke off", () => {
    const breaksOff = Effect.fn("breaksOff")(function* (at: (record: Recorded) => boolean) {
      const { script } = yield* UpdateWorld;
      script.dieAfterRecording = at;
      yield* crashes(runOnce());
      script.dieAfterRecording = undefined;
    });

    it.effect("goes back by a command, and no other update", () =>
      Effect.gen(function* () {
        yield* breaksOff(({ isCopied }) => isCopied);
        const left = yield* recordedAt("running");
        assert.strictEqual(left.next, "back");
        yield* stops(runOnce({ updateId: "u2" }), "Run `alloco update resume` to finish it first");
        const record = yield* finishes(resumeOnce(), "rolled_back");
        assert.include(record.failure, "The updater stopped before");
        yield* restored;
      }).pipe(Effect.provide(world)),
    );

    it.effect("leaves an update that another release began to that release", () =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        const fs = yield* FileSystem.FileSystem;
        yield* breaksOff(({ isCopied }) => isCopied);
        const file = `${node.dataDir}/update.running.json`;
        const text = yield* fs.readFileString(file);
        const theirs = text.replace(/"release":"[^"]+"/u, '"release":"2020.1.0"');
        assert.notStrictEqual(theirs, text);
        yield* fs.writeFileString(file, theirs);
        yield* stops(resumeOnce(), "Alloco 2020.1.0 began this update");
        const left = yield* fs.readFileString(file);
        assert.strictEqual(left, theirs);
      }).pipe(Effect.provide(world)),
    );

    it.effect("puts the database back even when someone gave the way back the node's name", () =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        const containers = yield* SelfContainers;
        node.script.newNode = "down";
        yield* breaksOff(({ stage }) => stage === "rolling_back");
        const candidate = yield* Effect.flatMap(containers.inspect("alloco"), Effect.fromOption);
        yield* containers.remove(candidate.id);
        const way = yield* Effect.flatMap(containers.inspect("alloco-previous"), Effect.fromOption);
        yield* containers.rename(way.id, "alloco");
        yield* finishes(resumeOnce(), "rolled_back");
        yield* restored;
      }).pipe(Effect.provide(world)),
    );

    it.effect("never goes back once the new version was accepted, even when it is down", () =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        yield* breaksOff(({ stage }) => stage === "done");
        const left = yield* recordedAt("done");
        assert.strictEqual(left.next, "on");
        node.script.newNode = "down";
        yield* finishes(resumeOnce(), "done");
        yield* swapped;
      }).pipe(Effect.provide(world)),
    );

    it.effect("leaves the containers alone when the disk cannot confirm acceptance", () =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        yield* breaksOff(({ stage }) => stage === "done");
        node.script.newNode = "down";
        const host = yield* Host;
        const containers = yield* FakeSelfContainersControl;
        const calls = containers.calls();
        const flaky = Host.of({
          ...host,
          statPath: (root, relPath) =>
            relPath === UpdateRecord.DATABASE_COPY
              ? HostFsError.make({ operation: "stat", path: relPath, detail: "EIO" })
              : host.statPath(root, relPath),
        });
        yield* stops(resumeOnce().pipe(Effect.provideService(Host, flaky)), "EIO");
        assert.deepStrictEqual(containers.calls(), calls);
        yield* finishes(resumeOnce(), "done");
        yield* swapped;
      }).pipe(Effect.provide(world)),
    );

    it.effect("puts nothing back when a copy is not what was copied", () =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        const fs = yield* FileSystem.FileSystem;
        yield* breaksOff(({ isCopied }) => isCopied);
        yield* fs.writeFileString(
          `${node.dataDir}/${UpdateRecord.DATABASE_COPY}`,
          "changed since it was copied",
        );
        const files = ["alloco.db", "launch.json"].map((file) => `${node.dataDir}/${file}`);
        const hashes = Effect.forEach(files, sha256Of, { concurrency: 1 });
        const before = yield* hashes;
        yield* stops(resumeOnce(), "recorded when it was copied");
        const after = yield* hashes;
        assert.deepStrictEqual(after, before);
        yield* recordedAt("rolling_back");
      }).pipe(Effect.provide(world)),
    );
  });

  it.effect("brings the previous node back when containerd misses each question once", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const containers = yield* SelfContainers;
      const missed: Array<string> = [];
      const offline = (what: string) =>
        Effect.andThen(
          Queue.offer(node.answered, { url: what, pending: new Set() }),
          EngineOffline.make({ operation: what, cause: "no answer" }),
        );
      const isFirst = (what: string) => {
        if (missed.includes(what)) return false;
        missed.push(what);
        return true;
      };
      const flaky = SelfContainers.of({
        ...containers,
        inspect: (ref) =>
          Effect.suspend(() => (isFirst("inspect") ? offline("inspect") : containers.inspect(ref))),
        stop: (id, options) =>
          Effect.suspend(() => (isFirst("stop") ? offline("stop") : containers.stop(id, options))),
        // The container is renamed or runs, and only the answer is lost.
        rename: (id, name) =>
          Effect.tap(containers.rename(id, name), () =>
            isFirst("rename") ? offline("rename") : Effect.void,
          ),
        start: (id) =>
          Effect.tap(containers.start(id), () =>
            isFirst("start") ? offline("start") : Effect.void,
          ),
      });
      node.script.newNode = "other-build";
      node.script.dieAfterRecording = ({ stage }) => stage === "rolling_back";
      yield* crashes(runOnce());
      node.script.dieAfterRecording = undefined;
      const resumed = resumeOnce().pipe(Effect.provideService(SelfContainers, flaky));
      yield* finishes(resumed, "rolled_back");
      assert.deepStrictEqual(missed, ["inspect", "stop", "rename", "start"]);
      yield* restored;
    }).pipe(Effect.provide(world)),
  );

  it.effect("starts no new node while the old one still runs after its stop", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const containers = yield* FakeSelfContainersControl;
      node.script.oldSurvivesStop = true;
      yield* stops(runOnce(), "its task still runs");
      assert.notInclude(containers.calls(), "create:alloco");
    }).pipe(Effect.provide(world)),
  );
});
