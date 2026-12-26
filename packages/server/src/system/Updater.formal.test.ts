/**
 * What the updater cannot rule out, at each call that a real `Updater.run` makes.
 *
 * containerd may start a container once more after the updater stopped it, from labels it read
 * before, and nothing bounds when. That container boots through the real `BootGuard` and store lock. `Updater.crash.test.ts` also
 * kills and resumes the updater.
 *
 * containerd may not answer how a container is, and a disk may fail to confirm a record that every
 * reader already sees.
 */
import { FakeSelfContainersControl } from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as TestStore from "#store/TestStore.ts";

import * as InstallSettings from "./InstallSettings.ts";
import {
  crashes,
  finishes,
  recordedAt,
  layerFrom,
  restored,
  rollsBack,
  runOnce,
  swapped,
  template,
  UPDATE_ID,
  UpdateWorld,
  USERS_CHANGE,
  both,
  byTheMachine,
} from "./TestUpdater.ts";
import { UPDATE_LABEL } from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

type Script = (typeof UpdateWorld.Service)["script"];
const CHANGE = { deadlineSeconds: 3, settleSeconds: 1 };
const worldFrom = (from: string) => Layer.merge(layerFrom(from), TestClock.layer());

both("What the updater cannot rule out", () => {
  it.effect.each([
    { who: "candidate", undoes: 0 },
    { who: "candidate", undoes: 1 },
    { who: "candidate", undoes: 17, every: 7 },
    { who: "old", undoes: 0 },
    { who: "old", undoes: 17, every: 7 },
  ] as const)("rolls back whenever containerd starts a stopped node again: %j", (late) =>
    Effect.gen(function* () {
      const from = yield* template;
      const { calls } = yield* Effect.provide(rollsBack({}), worldFrom(from));
      assert.isAbove(calls, 20);
      yield* Effect.forEach(
        Arr.range(1, calls),
        (atCall) => Effect.provide(rollsBack({ lateStart: { ...late, atCall } }), worldFrom(from)),
        { concurrency: 8, discard: true },
      );
    }).pipe(Effect.provide(TestStore.platform)),
  );

  /** Runs `body` in a world of its own for each call of an update that nothing disturbs. */
  const atEachCall = Effect.fn("atEachCall")(function* <E>(
    arrange: (script: Script) => void,
    body: (atCall: number) => Effect.Effect<void, E, Layer.Success<ReturnType<typeof worldFrom>>>,
  ) {
    const from = yield* template;
    const prepared = Effect.map(UpdateWorld, ({ script }) => arrange(script));
    const calls = yield* Effect.gen(function* () {
      yield* prepared;
      yield* runOnce(CHANGE);
      return (yield* UpdateWorld).calls();
    }).pipe(Effect.provide(worldFrom(from)));
    assert.isAbove(calls, 20);
    yield* Effect.forEach(
      Arr.range(1, calls),
      (atCall) => Effect.provide(Effect.andThen(prepared, body(atCall)), worldFrom(from)),
      { concurrency: 8, discard: true },
    );
  });

  it.effect.each([1, Number.POSITIVE_INFINITY])(
    "never undoes a healthy release because containerd leaves %d inspections unanswered",
    (looks) =>
      atEachCall(
        () => undefined,
        Effect.fnUntraced(function* (atCall) {
          const node = yield* UpdateWorld;
          const containers = yield* FakeSelfContainersControl;
          node.script.blind = { atCall, looks };
          const first = yield* runOnce(CHANGE);
          const isStarted = containers
            .all()
            .some(({ labels }) => labels[UPDATE_LABEL] === UPDATE_ID);
          node.script.blind = undefined;
          const exit = yield* runOnce(CHANGE);
          if (!isStarted) return;
          if (looks === 1) assert.isTrue(Exit.isSuccess(first), "it asks again");
          yield* finishes(Effect.succeed(exit), "done");
          assert.notInclude(node.recorded(), "rolling_back", `blind from call ${atCall}`);
          yield* swapped;
        }),
      ).pipe(Effect.provide(TestStore.platform)),
  );

  it.effect("never calls a release done that restarted, whether or not containerd says so", () =>
    atEachCall(
      (script) => {
        script.crashLoop = true;
      },
      Effect.fnUntraced(function* (atCall) {
        const node = yield* UpdateWorld;
        node.script.blind = { atCall, looks: Number.POSITIVE_INFINITY };
        yield* runOnce(CHANGE);
        assert.notInclude(node.recorded(), "done", `blind from call ${atCall}`);
      }),
    ).pipe(Effect.provide(TestStore.platform)),
  );

  it.effect.each(["ready", "down"] as const)(
    "never takes back a final record that the disk did not confirm, with a release that is %s",
    (newNode) =>
      atEachCall(
        (script) => {
          script.newNode = newNode;
        },
        Effect.fnUntraced(function* (atCall) {
          const node = yield* UpdateWorld;
          node.script.unsyncedAtCall = atCall;
          const exit = yield* runOnce(CHANGE);
          const seen = node.recorded().find(UpdateRecord.isFinal);
          if (seen === "done" && Exit.isFailure(exit)) {
            // After a power loss it may be unfinished again, and still need its copy to roll back.
            assert.include(String(exit), "the disk may lose the record of it");
            const fs = yield* FileSystem.FileSystem;
            const isKept = yield* fs.exists(`${node.dataDir}/${UpdateRecord.DATABASE_COPY}`);
            assert.isTrue(isKept);
          }
          yield* runOnce(CHANGE);
          const stages = node.recorded();
          const final = stages.findIndex(UpdateRecord.isFinal);
          assert.strictEqual(new Set(stages.slice(final)).size, 1, `${atCall}: ${stages.join()}`);
          if (seen !== undefined && Exit.isFailure(exit)) {
            assert.isAbove(
              stages.length - final,
              1,
              "it is written again before anything is dropped",
            );
          }
          const stage = stages.at(-1);
          if (seen !== undefined) assert.strictEqual(stage, seen);
          // The run after the failed one wrote it anew, so it is on disk now.
          yield* node.powerCut;
          const kept = yield* UpdateRecord.read(node.dataDir);
          assert.strictEqual(Option.getOrUndefined(kept)?.stage, stage, `lost: ${atCall}`);
          if (stage === "done") yield* swapped;
          else yield* Effect.flatMap(finishes(runOnce(CHANGE), "rolled_back"), restored);
        }),
      ).pipe(Effect.provide(TestStore.platform)),
  );

  it.effect.each([
    { newNode: "ready", later: "ready" },
    { newNode: "ready", later: "down" },
    { newNode: "down", later: "down" },
  ] as const)(
    "ends as one run would after an updater died on an end the disk did not confirm, the next died too and the power went: %j",
    ({ newNode, later }) =>
      Effect.gen(function* () {
        const from = yield* template;
        /** One schedule in a world of its own: whether the second updater got to its call `dies`. */
        const schedule = Effect.fnUntraced(function* (dies: number) {
          const node = yield* UpdateWorld;
          node.script.newNode = newNode;
          // The first record of an end is the Nth call of an update that nothing disturbs.
          node.script.unsyncedAtCall = published;
          node.script.dieAtCall = published + 1;
          yield* runOnce(CHANGE);
          const seen = node.recorded().at(-1);
          assert.isTrue(seen !== undefined && UpdateRecord.isFinal(seen), "an end was published");
          node.script.unsyncedAtCall = undefined;
          const before = node.calls();
          node.script.dieAtCall = before + dies;
          yield* runOnce(CHANGE);
          const reached = node.calls() - before >= dies;
          node.script.dieAtCall = undefined;
          yield* node.powerCut;
          node.script.newNode = later;
          const exit = yield* runOnce(CHANGE);
          assert.isTrue(Exit.isSuccess(exit), `died at call ${dies}: ${String(exit)}`);
          const kept = yield* UpdateRecord.read(node.dataDir);
          const record = Option.getOrThrow(kept);
          // An end the power cut took back is decided again, by how the release is now.
          if (record.stage === "done") yield* swapped;
          else yield* restored(record);
          if (later === newNode) {
            assert.strictEqual(record.stage, newNode === "ready" ? "done" : "rolled_back");
          }
          yield* node.powerCut;
          const after = yield* UpdateRecord.read(node.dataDir);
          assert.strictEqual(Option.getOrUndefined(after)?.stage, record.stage, "it is on disk");
          const isTaken = yield* node.takesChange;
          assert.isTrue(isTaken, "the node takes changes");
          return reached;
        });
        const published = yield* Effect.gen(function* () {
          const node = yield* UpdateWorld;
          node.script.newNode = newNode;
          node.script.dieAfterRecording = ({ stage }) => UpdateRecord.isFinal(stage);
          yield* runOnce(CHANGE);
          return node.calls();
        }).pipe(Effect.provide(worldFrom(from)));
        // Every call of the second updater, in groups: the first that it does not reach is the end.
        for (let dies = 1; ; dies += 8) {
          const reached = yield* Effect.forEach(
            Arr.range(dies, dies + 7),
            (at) => Effect.provide(schedule(at), worldFrom(from)),
            { concurrency: 8 },
          );
          if (reached.includes(false)) break;
        }
      }).pipe(Effect.provide(TestStore.platform)),
  );

  it.effect.each(["ready", "down"] as const)(
    "never rolls back what users changed once an end was read, with a release that is %s",
    (newNode) =>
      atEachCall(
        (script) => {
          script.newNode = newNode;
        },
        Effect.fnUntraced(function* (atCall) {
          const node = yield* UpdateWorld;
          const fs = yield* FileSystem.FileSystem;
          node.script.unsyncedAtCall = atCall;
          const exit = yield* runOnce(CHANGE);
          const seen = node.recorded().at(-1);
          if (seen === undefined) return;
          const isTaken = yield* node.takesChange;
          // A rollback restores nothing any more once it waits for the previous node.
          const takes = seen === "rolled_back" || (seen === "done" && Exit.isSuccess(exit));
          assert.strictEqual(isTaken, takes, `${seen}, not synced at call ${atCall}`);
          yield* node.powerCut;
          node.script.newNode = "down";
          yield* runOnce(CHANGE);
          const database = yield* fs.readFileString(`${node.dataDir}/alloco.db`);
          assert.strictEqual(database.includes(USERS_CHANGE), isTaken, `not synced at ${atCall}`);
          const isOver = yield* node.takesChange;
          assert.isTrue(isOver, "one more run ends it");
        }),
      ).pipe(Effect.provide(TestStore.platform)),
  );
});

byTheMachine("An end the disk did not confirm, cleared by the release before", () => {
  it.effect.each([
    { newNode: "ready", stage: "done" },
    { newNode: "down", stage: "rolled_back" },
  ] as const)(
    "still ends $stage after a power cut, with what users changed",
    ({ newNode, stage }) =>
      Effect.gen(function* () {
        const node = yield* UpdateWorld;
        const fs = yield* FileSystem.FileSystem;
        const binDir = InstallSettings.binDirOf(node.dataDir);
        node.script.newNode = newNode;
        const synced = yield* publishes(stage);
        // What `alloco update resume` of v2026.12.14 does with an end, whoever else needs the copies.
        yield* fs.remove(`${binDir}/alloco.before-update`);
        if (stage === "done") yield* fs.remove(`${node.dataDir}/${UpdateRecord.DATABASE_COPY}`);
        const isTaken = yield* node.takesChange;
        assert.isTrue(isTaken);
        yield* fs.writeFileString(`${node.dataDir}/update.json`, synced);
        node.script.newNode = "down";
        yield* finishes(runOnce({ target: undefined }), stage);
        const database = yield* fs.readFileString(`${node.dataDir}/alloco.db`);
        assert.include(database, USERS_CHANGE);
      }).pipe(Effect.provide(layerFrom())),
  );

  /** Dies once `stage` can be read and before it is confirmed. Gives the record on disk by then. */
  const publishes = Effect.fn("publishes")(function* (stage: UpdateRecord.Stage) {
    const node = yield* UpdateWorld;
    const host = yield* Host;
    const fs = yield* FileSystem.FileSystem;
    const file = `${node.dataDir}/update.json`;
    let synced = "";
    const dying = Host.of({
      ...host,
      writeFileAt: Effect.fnUntraced(function* (root, relPath, content, options) {
        if (relPath !== "update.json") {
          return yield* host.writeFileAt(root, relPath, content, options);
        }
        const before = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
        yield* host.writeFileAt(root, relPath, content, options);
        if (!new TextDecoder().decode(content).includes(`"stage":"${stage}"`)) return;
        synced = before;
        return yield* node.crashed(`${stage} is not confirmed`);
      }),
    });
    yield* crashes(runOnce(CHANGE).pipe(Effect.provideService(Host, dying)));
    yield* recordedAt(stage);
    return synced;
  });
});
