import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { FakeSelfContainersControl } from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { HostFsError } from "@alloco/runtime/host/HostErrors.ts";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { Reactivity } from "effect/reactivity";
import type { SqlError } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import { WriteSql } from "#store/WriteSql.ts";

import * as BootGuard from "./BootGuard.ts";
import {
  candidateSays,
  crashes,
  DEADLINE_SECONDS,
  finishes,
  IMAGE_ID,
  imageId,
  layer as world,
  liveTurns,
  OLD_IMAGE,
  OLD_IMAGE_ID,
  PREVIOUS,
  recordedAt,
  restored,
  runOnce,
  runOptions,
  swapped,
  TARGET,
  UPDATE_ID,
  UpdateWorld,
  both,
  byMachine,
  byTheMachine,
} from "./TestUpdater.ts";
import { sha256Of, UPDATE_LABEL } from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";
import * as UpdaterRun from "./UpdaterRun.ts";

/** The run stopped on a failure it reported, not a crash. */
const stops = Effect.fn("stops")(function* <A, E, R>(
  run: Effect.Effect<Exit.Exit<A, E>, never, R>,
  includes: string,
) {
  const exit = yield* run;
  assert.isTrue(
    Exit.isFailure(exit) && exit.cause.reasons.some((reason) => reason._tag === "Fail"),
  );
  assert.include(String(exit), includes);
});

/** No container was touched and nothing recorded. */
const untouched = Effect.gen(function* () {
  const containers = yield* FakeSelfContainersControl;
  const { dataDir } = yield* UpdateWorld;
  const fs = yield* FileSystem.FileSystem;
  assert.deepStrictEqual(containers.calls(), []);
  const recordedAny = yield* fs.exists(`${dataDir}/update.json`);
  assert.isFalse(recordedAny);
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
 * Runs `effect` with a wall clock `hours` further on at every reading, as across a host asleep or
 * a clock that is set back: everything else, `TestClock.adjust` included, still reaches the test clock underneath.
 */
const leapingWallClock = Effect.fn("leapingWallClock")(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  hours = 1,
) {
  const clock = yield* Clock.Clock;
  let leaps = 0;
  const wall = () => {
    leaps += hours;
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

both("Updater", () => {
  it.effect("swaps the node, holding the store lock only while it copies", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const original = yield* sha256Of(`${node.dataDir}/alloco.db`);
      const record = yield* finishes(runOnce(), "done");
      yield* swapped;
      assert.strictEqual(record.backup?.database, original);
      assert.strictEqual(record.from.containerId, "old-1");
      assert.strictEqual(record.imageId, IMAGE_ID);
      assert.isNull(record.failure);
      assert.deepStrictEqual(node.lockReleases(), ["running"]);
      // The same command again leaves a finished update be.
      const containers = yield* FakeSelfContainersControl;
      const calls = containers.calls();
      yield* finishes(runOnce(), "done");
      assert.deepStrictEqual(containers.calls(), calls);
    }).pipe(Effect.provide(world)),
  );

  /** Runs `run` on a disk that does not remove the copy of the database: it stops and says so. */
  const keepsCopy = Effect.fn("keepsCopy")(function* <A, E, R>(
    run: Effect.Effect<Exit.Exit<A, E>, never, R>,
  ) {
    const node = yield* UpdateWorld;
    const host = yield* Host;
    const stuck = Host.of({
      ...host,
      removePath: (root, relPath) =>
        relPath === UpdateRecord.DATABASE_COPY
          ? HostFsError.make({ operation: "remove", path: relPath, detail: "EIO" })
          : host.removePath(root, relPath),
    });
    yield* stops(run.pipe(Effect.provideService(Host, stuck)), "the node takes no changes until");
    yield* recordedAt("done");
    const isHeld = yield* UpdateRecord.unsettled(node.dataDir);
    assert.isTrue(isHeld);
  });

  it.effect("says so when it cannot remove the copy of the database, and a resume ends it", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      yield* keepsCopy(runOnce());
      const resume = runOnce({ target: undefined });
      yield* keepsCopy(resume);
      yield* finishes(resume, "done");
      yield* swapped;
      const isStillHeld = yield* UpdateRecord.unsettled(node.dataDir);
      assert.isFalse(isStillHeld);
    }).pipe(Effect.provide(world)),
  );

  it.effect("starts the update asked for under another ID once that copy is removed", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      yield* keepsCopy(runOnce());
      const next = yield* finishes(runOnce({ updateId: "upd-next" }), "done");
      assert.strictEqual(next.updateId, "upd-next");
      const isHeld = yield* UpdateRecord.unsettled(node.dataDir);
      assert.isFalse(isHeld);
    }).pipe(Effect.provide(world)),
  );

  /** A restart: the node recreated with the image it runs, as `alloco system restart` asks. */
  const RESTART = {
    image: OLD_IMAGE,
    version: TARGET.version,
    digest: "sha256:old",
    restart: true,
  };

  it.effect("restarts the node with the image it runs, recording a restart", () =>
    Effect.gen(function* () {
      const record = yield* finishes(runOnce({ target: RESTART }), "done");
      assert.strictEqual(record.kind, "restart");
      assert.strictEqual(record.imageId, OLD_IMAGE_ID);
      assert.strictEqual(record.from.imageId, OLD_IMAGE_ID);
      const containers = yield* FakeSelfContainersControl;
      const node = containers.byName("alloco");
      assert.strictEqual(node?.image, OLD_IMAGE_ID);
      assert.isTrue(node?.running);
      assert.notStrictEqual(node?.id, "old-1");
      assert.strictEqual(node?.env["ALLOCO_IMAGE_DIGEST"], "sha256:old");
    }).pipe(Effect.provide(world)),
  );

  it.effect("refuses a restart onto any image but the one the node runs, touching nothing", () =>
    Effect.gen(function* () {
      const { dataDir } = yield* UpdateWorld;
      yield* stops(
        runOnce({ target: { ...TARGET, restart: true } }),
        `a restart recreates the node with the image it runs (${OLD_IMAGE_ID})`,
      );
      const record = yield* UpdateRecord.read(dataDir);
      assert.isTrue(Option.isNone(record), "nothing is recorded");
      const containers = yield* FakeSelfContainersControl;
      const node = containers.byName("alloco");
      assert.strictEqual(node?.id, "old-1");
      assert.isTrue(node?.running);
    }).pipe(Effect.provide(world)),
  );

  it.effect("rolls a restart back when the restarted node does not answer", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      node.script.newNode = "down";
      const record = yield* finishes(runOnce({ target: RESTART }), "rolled_back");
      assert.strictEqual(record.kind, "restart");
      assert.include(record.failure, "check: The restarted node failed to start");
      yield* restored(record);
    }).pipe(Effect.provide(world)),
  );

  it.effect("counts an update unsettled until it is done, and an unreadable record as one", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const unsettled = yield* UpdateRecord.unsettled(node.dataDir);
      assert.isFalse(unsettled, "no update yet");
      const record = yield* finishes(runOnce(), "done");
      const unsettled2 = yield* UpdateRecord.unsettled(node.dataDir);
      assert.isFalse(unsettled2);
      yield* UpdateRecord.write(node.dataDir, { ...record, stage: "running" });
      const unsettled3 = yield* UpdateRecord.unsettled(node.dataDir);
      assert.isTrue(unsettled3);
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(`${node.dataDir}/update.json`, "{");
      const unsettled4 = yield* UpdateRecord.unsettled(node.dataDir);
      assert.isTrue(unsettled4);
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

  it.effect.each([1, -1])(
    "counts every time of the update on the monotonic clock, with a wall clock that leaps %d hour",
    (hours) =>
      Effect.gen(function* () {
        yield* finishes(leapingWallClock(runOnce(), hours), "done");
        yield* swapped;
      }).pipe(Effect.provide(world)),
  );

  it.effect("rolls back a candidate that never answers, restoring the store it wrote", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      node.script.newNode = "down";
      const original = yield* sha256Of(`${node.dataDir}/alloco.db`);
      const record = yield* finishes(runOnce(), "rolled_back");
      assert.include(
        record.failure,
        `check: 0.1.0 failed to start: after ${DEADLINE_SECONDS}s, it does not answer. Read its log: ${node.failedLog(UPDATE_ID)}`,
      );
      assert.strictEqual(record.backup?.database, original);
      yield* restored(record);
      const settings = yield* Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.readFileString(`${node.dataDir}/launch.json`),
      );
      assert.include(settings, '"name":"alloco"');
      // The copy and the restore each held the lock, and let it go with the record moved on.
      assert.deepStrictEqual(node.lockReleases(), ["running", "rolling_back"]);
    }).pipe(Effect.provide(world)),
  );

  it.effect("rolls back a candidate that exits as it boots at once", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      node.script.newNode = "down";
      node.script.crashLoop = true;
      const record = yield* finishes(runOnce(), "rolled_back");
      assert.include(
        record.failure,
        `check: 0.1.0 failed to start: the container restarted 2 time(s) during startup. Read its log: ${node.failedLog(UPDATE_ID)}`,
      );
      // Well before the deadline: nothing waits on a node that cannot boot.
      assert.isBelow(record.updatedAt - record.startedAt, DEADLINE_SECONDS * 1000);
      yield* restored(record);
    }).pipe(Effect.provide(world)),
  );

  it.effect(
    "keeps the log of the last candidate that failed until another update is accepted",
    () =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        const fs = yield* FileSystem.FileSystem;
        node.script.newNode = "down";
        yield* finishes(runOnce(), "rolled_back");
        yield* stops(runOnce({ updateId: PREVIOUS }), "is already in use by the running node");
        const said = yield* fs.readFileString(node.failedLog(UPDATE_ID));
        assert.strictEqual(said, candidateSays(UPDATE_ID));
        // Another update died before it could drop that log, which is not mistaken for its own.
        node.script.dieAfterRecording = ({ updateId, stage }) =>
          updateId === "u2" && stage === "running";
        yield* crashes(runOnce({ updateId: "u2" }));
        node.script.dieAfterRecording = undefined;
        yield* finishes(runOnce({ target: undefined }), "rolled_back");
        const saidNext = yield* fs.readFileString(node.failedLog("u2"));
        assert.strictEqual(saidNext, candidateSays("u2"));
        node.script.newNode = "ready";
        yield* finishes(runOnce({ updateId: "u3" }), "done");
        const isKept = yield* fs.exists(node.failedLog("u2"));
        assert.isFalse(isKept);
      }).pipe(Effect.provide(world)),
  );

  it.effect("leaves the log of a candidate where it is when it cannot be moved", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      node.script.newNode = "down";
      // Longer than a file name can be.
      yield* finishes(runOnce({ updateId: "u".repeat(300) }), "rolled_back");
      const containers = yield* FakeSelfContainersControl;
      assert.include(containers.calls(), "remove:alloco without its log");
    }).pipe(Effect.provide(world)),
  );

  describe("refuses an update that it could not roll back, touching nothing", () => {
    const refused = Effect.fn("refused")(function* (
      run: ReturnType<typeof runOnce>,
      includes: string,
    ) {
      const containers = yield* FakeSelfContainersControl;
      const calls = containers.calls().length;
      const { dataDir } = yield* UpdateWorld;
      const before = yield* UpdateRecord.read(dataDir);
      yield* stops(run, includes);
      const after = yield* UpdateRecord.read(dataDir);
      assert.deepStrictEqual(after, before);
      assert.deepStrictEqual(containers.calls().slice(calls), []);
      assert.isTrue(containers.byName("alloco")?.running);
    });

    it.effect("because launch.json is gone, though an earlier update left a copy", () =>
      Effect.gen(function* () {
        const { dataDir } = yield* UpdateWorld;
        const fs = yield* FileSystem.FileSystem;
        yield* finishes(runOnce(), "done");
        yield* fs.remove(`${dataDir}/launch.json`);
        yield* refused(runOnce({ updateId: "u2" }), "launch.json");
      }).pipe(Effect.provide(world)),
    );

    it.effect.each([
      ['"name":"alloco"', '"name":"alloco-other"', "is for container alloco-other"],
      ['"ALLOCO_DATA_DIR":"', '"ALLOCO_DATA_DIR":"/other', "the data directory /other"],
    ] as const)("because launch.json is another node's: %s", ([own, other, said]) =>
      Effect.gen(function* () {
        const { dataDir } = yield* UpdateWorld;
        const fs = yield* FileSystem.FileSystem;
        const launch = yield* fs.readFileString(`${dataDir}/launch.json`);
        assert.include(launch, own);
        yield* fs.writeFileString(`${dataDir}/launch.json`, launch.replace(own, other));
        yield* refused(runOnce(), said);
      }).pipe(Effect.provide(world)),
    );

    it.effect("because the image of the running node is gone", () =>
      Effect.gen(function* () {
        const containers = yield* FakeSelfContainersControl;
        const old = yield* Effect.fromNullishOr(containers.byName("alloco"));
        containers.seed({ ...old, imageId: imageId("9") });
        yield* refused(runOnce(), "a rollback could not start it again");
      }).pipe(Effect.provide(world)),
    );
  });

  it.effect(
    "starts each next update from the previous release, whatever containerd wrote back",
    () =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        const containers = yield* FakeSelfContainersControl;
        node.script.newNode = "down";
        node.script.crashLoop = true;
        for (const after of [20, 30, 40]) {
          const change = { updateId: `after-${after}`, deadlineSeconds: 15 };
          const atCall = node.calls() + after;
          node.script.lateStart = { who: "candidate", atCall, undoes: 17, every: 7 };
          node.script.dieAtCall = atCall + 1;
          yield* crashes(runOnce(change));
          const record = yield* finishes(runOnce(change), "rolled_back");
          assert.strictEqual(record.from.imageId, OLD_IMAGE_ID);
          assert.deepEqual(
            containers.all().map(({ name, imageId: image }) => [name, image]),
            [["alloco", OLD_IMAGE_ID]],
          );
        }
      }).pipe(Effect.provide(world)),
  );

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
        node.script.newNode = "ready";
        node.script.dieAfterRecording = ({ updateId, backup }) =>
          updateId === "u2" && backup !== null;
        yield* crashes(runOnce({ updateId: "u2" }));
        node.script.dieAfterRecording = undefined;
        const labels = { [UPDATE_LABEL]: "u2" };
        containers.seed({ ...seeded, id: "taken", name: "alloco", labels });
        yield* stops(runOnce({ target: undefined }), "container name alloco is taken by taken");
        const taken = containers.byName("alloco");
        assert.deepEqual([taken?.id, taken?.running], ["taken", true]);
      }).pipe(Effect.provide(world)),
  );

  it.effect("rolls back when another build answers in the new node's place", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      node.script.newNode = "other-build";
      const record = yield* finishes(runOnce(), "rolled_back");
      assert.include(record.failure, "the node answering runs 0.1.0 (sha256:other)");
      yield* restored(record);
    }).pipe(Effect.provide(world)),
  );

  it.effect("rolls back a candidate that serves but cannot reach the engine", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      node.script.newNode = "no-engine";
      const record = yield* finishes(runOnce(), "rolled_back");
      assert.include(record.failure, "engine: The container engine is not answering.");
      yield* restored(record);
    }).pipe(Effect.provide(world)),
  );

  it.effect("rolls back a candidate that restarted between two checks and answered both", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      node.script.newNode = "ready";
      node.script.crashLoop = true;
      const record = yield* finishes(runOnce(), "rolled_back");
      assert.include(record.failure ?? "", "restarted 2 time(s)");
    }).pipe(Effect.provide(world)),
  );

  it.effect("rolls back a candidate that exits right after its last answer", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      // The machine watches the settle period afresh once the candidate said ready: one look more.
      node.script.exitsAfter = byMachine() ? 5 : 4;
      const record = yield* finishes(runOnce(), "rolled_back");
      assert.include(record.failure ?? "", "exited while it was checked");
    }).pipe(Effect.provide(world)),
  );

  it.effect("keeps checking a starting candidate when its shim misses one inspection", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const containers = yield* SelfContainers;
      node.script.newNode = "no-engine";
      const slow = SelfContainers.of({
        ...containers,
        inspect: (id) =>
          Effect.flatMap(containers.inspect(id), (found) => {
            if (
              node.script.newNode === "no-engine" &&
              Option.exists(
                found,
                (node) => node.env["ALLOCO_UPDATE_ID"] === UPDATE_ID && node.running,
              )
            ) {
              node.script.newNode = "ready";
              return EngineOffline.make({ operation: "inspect", cause: "slow shim" });
            }
            return Effect.succeed(found);
          }),
      });
      yield* finishes(runOnce().pipe(Effect.provideService(SelfContainers, slow)), "done");
      assert.strictEqual(node.script.newNode, "ready");
    }).pipe(Effect.provide(world)),
  );

  it.effect("calls a candidate done only once it stayed ready for the settle period", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      // Ready twice, which a check without a settle period would take, then the engine goes.
      node.script.flipAfter = 2;
      const record = yield* finishes(runOnce(), "rolled_back");
      assert.include(record.failure, "engine: The container engine is not answering.");
      // The copy a `done` would have dropped is what the store came back from.
      yield* restored(record);
    }).pipe(Effect.provide(world)),
  );

  /** For how long the candidate had said ready at every look, without a break, when it was accepted. */
  const readyFor = (looks: ReadonlyArray<{ readonly at: number; readonly ready: boolean }>) => {
    const unbroken = looks.slice(looks.findLastIndex((look) => !look.ready) + 1);
    return (unbroken.at(-1)?.at ?? 0) - (unbroken[0]?.at ?? 0);
  };
  const SETTLE = 5;

  it.effect("accepts a candidate once every look of a settle period in a row said ready", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      yield* finishes(runOnce({ settleSeconds: SETTLE }), "done");
      assert.isAtLeast(readyFor(node.looks()), SETTLE * 1000);
      assert.isTrue(node.looks().every((look) => look.ready));
    }).pipe(Effect.provide(world)),
  );

  it.effect.each(["silent", "unready"] as const)(
    "starts the settle period again after a look in its middle that is %s",
    (said) =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        node.script.candidateSays = (answer) => (answer === 4 ? said : undefined);
        yield* finishes(runOnce({ settleSeconds: SETTLE }), "done");
        const looks = node.looks();
        assert.deepStrictEqual(
          looks.slice(0, 4).map((look) => look.ready),
          [true, true, true, false],
        );
        // What it said before the break counts for nothing: the whole period again after it.
        assert.isAtLeast(readyFor(looks), SETTLE * 1000);
      }).pipe(Effect.provide(world)),
  );

  it.effect(
    "does not accept a candidate at a last look of the settle period that is unhealthy",
    () =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        // The look that would end the settle period. The machine watches it afresh: one look more.
        const last = (byMachine() ? 2 : 1) + SETTLE;
        node.script.candidateSays = (answer) => (answer === last ? "unready" : undefined);
        yield* finishes(runOnce({ settleSeconds: SETTLE }), "done");
        const looks = node.looks();
        assert.isFalse(looks[last - 1]?.ready);
        assert.isTrue(looks.slice(0, last - 1).every((look) => look.ready));
        assert.isAtLeast(readyFor(looks), SETTLE * 1000);
      }).pipe(Effect.provide(world)),
  );

  it.effect("records rolled_back only once the previous node answers ready", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      node.script.newNode = "down";
      node.script.oldDown = true;
      yield* stops(
        runOnce({ deadlineSeconds: 3 }),
        "The previous release is not ready: after 3s, it does not answer. Run `alloco node logs alloco`",
      );
      const left = yield* recordedAt("awaiting_previous");
      assert.include(left.failure, "check: 0.1.0 failed to start");
      // Only the previous node, made again, may boot meanwhile.
      assert.isUndefined(BootGuard.refusal(left, PREVIOUS));
      assert.isDefined(BootGuard.refusal(left, UPDATE_ID));
      assert.isDefined(BootGuard.refusal(left, undefined));
      // A rerun waits on it again, never restoring the store over what it wrote since.
      const containers = yield* FakeSelfContainersControl;
      const calls = containers.calls().length;
      yield* stops(
        runOnce({ target: undefined, deadlineSeconds: 3 }),
        "The previous release is not ready",
      );
      yield* recordedAt("awaiting_previous");
      assert.notInclude(containers.calls().slice(calls), "create:alloco");
      node.script.oldDown = false;
      const record = yield* finishes(runOnce({ target: undefined }), "rolled_back");
      yield* restored(record);
      // From then on every node may boot but the one that failed.
      assert.isUndefined(BootGuard.refusal(record, PREVIOUS));
      assert.isUndefined(BootGuard.refusal(record, undefined));
      assert.isDefined(BootGuard.refusal(record, UPDATE_ID));
    }).pipe(Effect.provide(world)),
  );

  it.effect.each(["/v1/readyz", "/v1/ready"])(
    "rolls back to a release that serves readiness only at %s",
    (path) =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        node.script.newNode = "down";
        node.script.oldReadyPath = path;
        const record = yield* finishes(runOnce(), "rolled_back");
        yield* restored(record);
      }).pipe(Effect.provide(world)),
  );

  describe("rolls back with the previous image gone", () => {
    /** Someone prunes the images that no container uses while the candidate is made. */
    const pruneOld = Effect.gen(function* () {
      const containers = yield* FakeSelfContainersControl;
      let isPruned = false;
      containers.onCall((operation) =>
        Effect.sync(() => {
          if (operation === "create" && !isPruned) {
            isPruned = true;
            containers.removeImage(OLD_IMAGE);
          }
        }),
      );
    });

    it.effect("pulling it again by digest", () =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        node.script.newNode = "down";
        yield* pruneOld;
        const record = yield* finishes(runOnce(), "rolled_back");
        yield* restored(record);
        const containers = yield* FakeSelfContainersControl;
        assert.include(containers.calls(), `pull:${OLD_IMAGE}`);
      }).pipe(Effect.provide(world)),
    );

    it.effect("pulling it by digest though the node was started from a tag that moved", () =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        const containers = yield* FakeSelfContainersControl;
        const tag = "ghcr.io/xpdustry/alloco:latest";
        const old = yield* Effect.fromNullishOr(containers.byName("alloco"));
        containers.seed({ ...old, image: tag });
        containers.addRemote(tag, { id: IMAGE_ID, repoDigests: [TARGET.image] });
        node.script.newNode = "down";
        yield* pruneOld;
        const record = yield* finishes(runOnce(), "rolled_back");
        assert.strictEqual(record.from.image, OLD_IMAGE);
        yield* restored(record);
      }).pipe(Effect.provide(world)),
    );

    it.effect("waiting, and saying how, while it cannot be had", () =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        node.script.newNode = "down";
        const containers = yield* FakeSelfContainersControl;
        containers.removeRemote(OLD_IMAGE);
        yield* pruneOld;
        yield* stops(runOnce(), `ctr -n alloco images pull ${OLD_IMAGE}`);
        yield* recordedAt("awaiting_previous");
        containers.addRemote(OLD_IMAGE, { id: OLD_IMAGE_ID, repoDigests: [OLD_IMAGE] });
        const record = yield* finishes(runOnce({ target: undefined }), "rolled_back");
        yield* restored(record);
      }).pipe(Effect.provide(world)),
    );
  });

  it.effect("never touches a container it did not make that holds the node's name", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const containers = yield* FakeSelfContainersControl;
      // Someone starts a container of their own under the name once the old node moved aside.
      let squatted = false;
      containers.onCall((operation) =>
        operation === "create" && !squatted
          ? Effect.sync(() => {
              squatted = true;
              containers.seed({
                id: "stranger",
                name: "alloco",
                image: "busybox",
                running: false,
                restartPolicy: "no",
                labels: {},
                env: {},
              });
            })
          : Effect.void,
      );
      yield* stops(runOnce(), "container name alloco is taken by stranger");
      const left = yield* recordedAt("awaiting_previous");
      assert.include(left.failure, "name in use");
      assert.isDefined(containers.byName("alloco"), "the stranger stays");
      const engine = yield* SelfContainers;
      yield* engine.remove(ContainerId.make("stranger"));
      node.script.newNode = "down";
      const record = yield* finishes(runOnce({ target: undefined }), "rolled_back");
      yield* restored(record);
    }).pipe(Effect.provide(world)),
  );

  describe("leaves every stage by `update run`, without a target", () => {
    const rows: ReadonlyArray<{
      readonly at: string;
      readonly stage: UpdateRecord.Stage;
      readonly copied?: boolean;
      /** The candidate never answers, so the update rolls back. */
      readonly fails: boolean;
      readonly final: UpdateRecord.Stage;
    }> = [
      {
        at: "running, nothing copied",
        stage: "running",
        copied: false,
        fails: false,
        final: "done",
      },
      { at: "running, copied", stage: "running", copied: true, fails: false, final: "done" },
      { at: "rolling_back", stage: "rolling_back", fails: true, final: "rolled_back" },
      { at: "awaiting_previous", stage: "awaiting_previous", fails: true, final: "rolled_back" },
      { at: "done", stage: "done", fails: false, final: "done" },
      { at: "rolled_back", stage: "rolled_back", fails: true, final: "rolled_back" },
    ];
    const isRow = (row: (typeof rows)[number]) => (record: UpdateRecord.UpdateRecord) =>
      record.stage === row.stage &&
      (row.copied === undefined || row.copied === (record.backup !== null));
    it.effect.each(rows)("$at", (row) =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        if (row.fails) node.script.newNode = "down";
        node.script.dieAfterRecording = isRow(row);
        yield* crashes(runOnce({ deadlineSeconds: 3 }));
        node.script.dieAfterRecording = undefined;
        const left = yield* recordedAt(row.stage);
        assert.isTrue(isRow(row)(left));
        const record = yield* finishes(
          runOnce({ target: undefined, deadlineSeconds: 3 }),
          row.final,
        );
        if (row.final === "done") yield* swapped;
        else yield* restored(record);
      }).pipe(Effect.provide(world)),
    );
  });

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
        const { file, old } = yield* withOldImages;
        const record = yield* finishes(runOnce({ target: RELEASE }), "done");
        assert.deepInclude(record.to, { gatewayImage: GATEWAY, builderImage: BUILDER });
        const containers = yield* FakeSelfContainersControl;
        assert.include(containers.calls(), `pull:${BUILDER}`);
        assert.deepInclude(containers.byName("alloco")?.env ?? {}, {
          ALLOCO_GATEWAY_IMAGE: GATEWAY,
          ALLOCO_BUILDER_IMAGE: BUILDER,
          ALLOCO_PORT: "4180",
        });
        const launch = yield* fs.readFileString(file);
        assert.include(launch, GATEWAY);
        const { dataDir } = yield* UpdateWorld;
        const copy = yield* fs.readFileString(`${dataDir}/${UpdateRecord.SETTINGS_COPY}`);
        assert.strictEqual(copy, old);
      }).pipe(Effect.provide(world)),
    );

    it.effect("and a rollback puts the previous ones back", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const node = yield* UpdateWorld;
        const { file, old } = yield* withOldImages;
        node.script.newNode = "down";
        const record = yield* finishes(runOnce({ target: RELEASE }), "rolled_back");
        yield* restored(record);
        const containers = yield* FakeSelfContainersControl;
        assert.deepInclude(containers.byName("alloco")?.env ?? {}, {
          ALLOCO_GATEWAY_IMAGE: "gateway@sha256:old",
          ALLOCO_BUILDER_IMAGE: "buildkit@sha256:old",
        });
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
        const recorded = yield* fs.exists(`${dataDir}/update.json`);
        assert.isFalse(recorded);
      }).pipe(Effect.provide(world)),
    );
  });

  it.effect("resumes with the deadline the update was started with, unless given another", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      node.script.newNode = "down";
      node.script.dieAfterRecording = (record) => record.backup !== null;
      yield* crashes(runOnce({ deadlineSeconds: 7 }));
      node.script.dieAfterRecording = undefined;
      const left = yield* recordedAt("running");
      assert.strictEqual(left.deadlineSeconds, 7);
      const record = yield* finishes(
        runOnce({ target: undefined, deadlineSeconds: undefined }),
        "rolled_back",
      );
      assert.include(record.failure, "after 7s");
      yield* restored(record);
    }).pipe(Effect.provide(world)),
  );

  it.effect("refuses to resume from where the update's paths do not reach, changing nothing", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const containers = yield* FakeSelfContainersControl;
      node.script.dieAfterRecording = (record) => record.backup !== null;
      yield* crashes(runOnce());
      node.script.dieAfterRecording = undefined;
      const left = yield* recordedAt("running");
      // Started in a container that saw the data directory elsewhere than this run does.
      const settingsFile = "/elsewhere/data/launch.json";
      const fs = yield* FileSystem.FileSystem;
      const file = `${node.dataDir}/update.json`;
      const written = yield* fs.readFileString(file);
      // Every place the record names its settings, in the form of whoever wrote it.
      yield* fs.writeFileString(
        file,
        written.replaceAll(`"${left.settingsFile}"`, `"${settingsFile}"`),
      );
      const before = containers.calls();
      yield* stops(
        runOnce({ target: undefined }),
        `cannot find the recorded settings at ${settingsFile}`,
      );
      assert.deepStrictEqual(containers.calls(), before);
      const kept = yield* recordedAt("running");
      assert.deepStrictEqual(kept, { ...left, settingsFile });
      yield* fs.writeFileString(file, written);
      yield* finishes(runOnce({ target: undefined }), "done");
      yield* swapped;
    }).pipe(Effect.provide(world)),
  );

  it.effect("refuses an image that is not the pinned digest, changing nothing", () =>
    Effect.gen(function* () {
      const containers = yield* FakeSelfContainersControl;
      containers.addImage(TARGET.image, { id: imageId("b"), repoDigests: [] });
      yield* stops(runOnce(), "is not sha256:new");
      yield* untouched;
    }).pipe(Effect.provide(world)),
  );

  it.effect("refuses a container that uses another data directory, changing nothing", () =>
    Effect.gen(function* () {
      const containers = yield* FakeSelfContainersControl;
      const node = Option.getOrThrow(Option.fromNullishOr(containers.byName("alloco")));
      containers.seed({ ...node, env: { ...node.env, ALLOCO_DATA_DIR: "/srv/blue/data" } });
      yield* stops(runOnce(), "Container alloco does not use the data directory");
      yield* untouched;
    }).pipe(Effect.provide(world)),
  );

  it.effect("refuses to run without a target or an update to finish", () =>
    Effect.gen(function* () {
      yield* stops(runOnce({ target: undefined }), "No update in progress");
      yield* untouched;
    }).pipe(Effect.provide(world)),
  );

  it.effect("says why a launch file does not parse, never reading it as missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dataDir } = yield* UpdateWorld;
      const launch = yield* fs.readFileString(`${dataDir}/launch.json`);
      yield* fs.writeFileString(`${dataDir}/launch.json`, `{}\n${launch}`);
      const exit = yield* runOnce();
      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "settings");
      assert.notInclude(String(exit), UpdateRecord.SETTINGS_COPY);
      assert.notInclude(String(exit), "NotFound");
      yield* untouched;
    }).pipe(Effect.provide(world)),
  );

  it.effect("cleans up a completed update even if the updater saw the data mount elsewhere", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const done = yield* finishes(runOnce(), "done");
      yield* UpdateRecord.write(node.dataDir, {
        ...done,
        settingsFile: "/elsewhere/data/launch.json",
      });
      yield* finishes(runOnce({ target: undefined }), "done");
      yield* swapped;
    }).pipe(Effect.provide(world)),
  );

  it.effect("refuses reusing the running container's own update id, record or not", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      yield* finishes(runOnce({ updateId: "upd-a" }), "done");
      // The same id again, its record there: a finished update left be.
      yield* finishes(runOnce({ updateId: "upd-a" }), "done");
      // Its record gone, the running container still names it.
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${node.dataDir}/update.json`);
      const containers = yield* FakeSelfContainersControl;
      const before = containers.calls();
      yield* stops(
        runOnce({ updateId: "upd-a" }),
        "Update ID upd-a is already in use by the running node",
      );
      assert.deepStrictEqual(containers.calls(), before);
      // A rollback's previous node names its update too.
      node.script.newNode = "down";
      yield* finishes(runOnce({ updateId: "upd-b" }), "rolled_back");
      yield* fs.remove(`${node.dataDir}/update.json`);
      yield* stops(
        runOnce({ updateId: "upd-b" }),
        "Update ID upd-b is already in use by the running node",
      );
    }).pipe(Effect.provide(world)),
  );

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
        assert.isNull(record.backup);
        yield* restored(record);
        // No candidate was ever made: the one container made is the previous node.
        assert.lengthOf(
          containers.calls().filter((call) => call === "create:alloco"),
          1,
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
        yield* stops(runOnce(), "another updater or installer is running");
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
        assert.isNull(record.backup);
        yield* restored(record);
      }).pipe(Effect.scoped, Effect.provide(world)),
    );
  });

  it.effect("finishes an update left mid-way, refusing another target until then", () =>
    Effect.gen(function* () {
      const containers = yield* FakeSelfContainersControl;
      const node = yield* UpdateWorld;
      // The process dies as it starts the new node: the copies are durable, the record running.
      containers.onCall((operation) =>
        operation === "start" ? node.crashed("crashed starting the new node") : Effect.void,
      );
      yield* crashes(runOnce());
      containers.onCall(() => Effect.void);
      const left = yield* recordedAt("running");
      assert.isNotNull(left.backup);
      const other = { ...TARGET, version: "0.2.0" };
      yield* stops(runOnce({ updateId: "upd-other", target: other }), "is running");
      const record = yield* finishes(runOnce({ target: undefined }), "done");
      assert.strictEqual(record.updateId, UPDATE_ID);
      yield* swapped;
    }).pipe(Effect.provide(world)),
  );
});

byTheMachine("What Updater.ts does not do", () => {
  it.effect.each(["2026.12.14", "2026.12.14-dev", "2025.3.1"])(
    "does not start release %s, whose node takes changes before the end of the update is confirmed",
    (version) =>
      Effect.gen(function* () {
        const old = { ...TARGET, version };
        yield* stops(runOnce({ target: old }), "Releases up to 2026.12.14 take changes before");
        yield* untouched;
      }).pipe(Effect.provide(world)),
  );

  it.effect("rolls nothing back while neither the new version nor the engine answers", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      node.script.newNode = "down";
      // The engine goes as the new version is looked at first.
      node.script.candidateSays = () => {
        node.script.blind ??= { atCall: 0, looks: Number.POSITIVE_INFINITY };
        return undefined;
      };
      yield* stops(runOnce(), "No look at the new version got an answer");
      yield* recordedAt("running");
      // The engine is back, and says that the container runs: this look rolls back.
      node.script.blind = undefined;
      node.script.candidateSays = undefined;
      const record = yield* finishes(runOnce({ target: undefined }), "rolled_back");
      yield* restored(record);
    }).pipe(Effect.provide(world)),
  );

  /** Runs an update with `engine` to its end. Real files are slow on a busy machine: only a call that hangs takes its time. */
  const stepped = Effect.fn("stepped")(function* (
    engine: SelfContainers["Service"],
    isHanging: () => boolean = () => false,
  ) {
    const { dataDir } = yield* UpdateWorld;
    const update = UpdaterRun.run(runOptions(dataDir)).pipe(
      Effect.provideService(SelfContainers, engine),
    );
    const running = yield* Effect.forkChild(Effect.exit(update));
    while (running.pollUnsafe() === undefined) {
      yield* liveTurns(20);
      yield* TestClock.adjust(isHanging() ? "30 seconds" : "10 millis");
    }
    return yield* Fiber.join(running);
  });

  it.effect("does not roll back a version whose start took effect and got no answer", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const containers = yield* SelfContainers;
      let starts = 0;
      let isHanging = false;
      const mute = SelfContainers.of({
        ...containers,
        start: (id) => {
          starts += 1;
          return Effect.ignore(containers.start(id)).pipe(
            Effect.andThen(Effect.sync(() => void (isHanging = true))),
            Effect.andThen(Effect.never),
            Effect.ensuring(Effect.sync(() => void (isHanging = false))),
          );
        },
      });
      const exit = yield* stepped(mute, () => isHanging);
      assert.include(String(exit), "The engine has not started the new version");
      assert.isAbove(starts, 1);
      assert.notInclude(node.recorded(), "rolling_back");
      yield* finishes(runOnce({ target: undefined }), "done");
      yield* swapped;
    }).pipe(Effect.provide(world)),
  );

  it.effect("does not roll back when the engine goes away as the new version starts", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const containers = yield* SelfContainers;
      const gone = (operation: string) =>
        Effect.fail(EngineOffline.make({ operation, cause: "containerd restarts" }));
      let isAway = false;
      let reads = 0;
      const restarting = SelfContainers.of({
        ...containers,
        start: (id) =>
          Effect.andThen(
            containers.start(id),
            Effect.suspend(() => {
              isAway = true;
              return gone("start");
            }),
          ),
        // It is away for the next copy of the host's `alloco`, and back for the one after.
        withImageFile: (image, file, use) =>
          Effect.suspend(() => {
            if (!isAway) return containers.withImageFile(image, file, use);
            isAway = false;
            reads += 1;
            return gone("read");
          }),
      });
      const once = SelfContainers.of({
        ...restarting,
        start: (id) => (reads > 0 ? containers.start(id) : restarting.start(id)),
      });
      yield* finishes(stepped(once), "done");
      assert.strictEqual(reads, 1);
      assert.notInclude(node.recorded(), "rolling_back");
      yield* swapped;
    }).pipe(Effect.provide(world)),
  );

  it.effect("gives a call of the engine that never answers 30 seconds", () =>
    Effect.gen(function* () {
      const control = yield* FakeSelfContainersControl;
      control.onCall(() => Effect.never);
      const engine = yield* Effect.map(SelfContainers, UpdaterRun.bounded);
      const asking = yield* Effect.forkChild(Effect.exit(engine.inspect("alloco")));
      yield* TestClock.adjust("29 seconds");
      assert.isUndefined(asking.pollUnsafe());
      yield* TestClock.adjust("1 second");
      const exit = yield* Fiber.join(asking);
      assert.include(String(exit), "containerd did not answer within 30s");
    }).pipe(Effect.provide(world)),
  );
});
