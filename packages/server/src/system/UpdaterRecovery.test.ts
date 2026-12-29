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
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as TestStore from "#store/TestStore.ts";

import { UPDATE_LABEL } from "./Launch.ts";
import {
  finishes,
  goesOn,
  layerFrom,
  rollsBack,
  runOnce,
  swapped,
  template,
  UPDATE_ID,
  UpdateWorld,
  USERS_CHANGE,
} from "./TestUpdater.ts";

type Script = (typeof UpdateWorld.Service)["script"];
const CHANGE = { deadlineSeconds: 3, settleSeconds: 1 };
const worldFrom = (from: string) => Layer.merge(layerFrom(from), TestClock.layer());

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
  "never undoes a healthy release by itself because containerd leaves %d inspections unanswered",
  (looks) =>
    atEachCall(
      () => undefined,
      Effect.fnUntraced(function* (atCall) {
        const node = yield* UpdateWorld;
        const containers = yield* FakeSelfContainersControl;
        node.script.blind = { atCall, looks };
        const first = yield* runOnce(CHANGE);
        const isStarted = containers.all().some(({ labels }) => labels[UPDATE_LABEL] === UPDATE_ID);
        node.script.blind = undefined;
        if (isStarted) assert.notInclude(node.recorded(), "rolling_back", `blind from ${atCall}`);
        if (isStarted && looks === 1) {
          yield* finishes(Effect.succeed(first), "done");
          return yield* swapped;
        }
        const left = yield* node.recordNow;
        if (left?.next === "back") yield* finishes(goesOn(CHANGE), "rolled_back");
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

it.effect.each([
  { newNode: "ready", fault: "unsyncedAtCall" },
  { newNode: "down", fault: "unsyncedAtCall" },
  { newNode: "ready", fault: "dieAtCall" },
  { newNode: "down", fault: "dieAtCall" },
] as const)("loses no change of a user to a power cut, and always ends: %j", ({ newNode, fault }) =>
  atEachCall(
    (script) => {
      script.newNode = newNode;
    },
    Effect.fnUntraced(function* (atCall) {
      const node = yield* UpdateWorld;
      const fs = yield* FileSystem.FileSystem;
      node.script[fault] = atCall;
      yield* runOnce(CHANGE);
      node.script[fault] = undefined;
      const isTaken = yield* node.takesChange;
      yield* node.powerCut;
      const left = yield* node.recordNow;
      // Whoever goes on finds a release that is down now: whatever still can go back does.
      node.script.newNode = "down";
      if (left !== undefined) yield* goesOn(CHANGE);
      const database = yield* fs.readFileString(`${node.dataDir}/alloco.db`);
      assert.strictEqual(database.includes(USERS_CHANGE), isTaken, `call ${atCall}`);
      const isOver = yield* node.takesChange;
      assert.isTrue(isOver, `one more run ends it: ${atCall}`);
    }),
  ).pipe(Effect.provide(TestStore.platform)),
);
