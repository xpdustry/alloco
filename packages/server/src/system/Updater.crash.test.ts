/**
 * `Updater` dying at each host, lock, engine or HTTP call of an update that goes through and of one
 * that rolls back: fenced at the crash, and the same command run again finishes it.
 */
import { FakeSelfContainersControl } from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as TestStore from "#store/TestStore.ts";

import * as BootGuard from "./BootGuard.ts";
import {
  crashes,
  finishes,
  goesOn,
  layerFrom,
  marked,
  PREVIOUS,
  restored,
  rollsBack,
  runOnce,
  swapped,
  template,
  UPDATE_ID,
  UpdateWorld,
} from "./TestUpdater.ts";
import type * as Updater from "./Updater.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

/**
 * At the instant of a crash: one node running at most; while unfinished, the container the
 * node had before never boots, and at most one of the update's two may; a final stage names
 * a node that runs.
 */
const fenced = Effect.gen(function* () {
  const containers = yield* FakeSelfContainersControl;
  assert.isAtMost(containers.all().filter((container) => container.running).length, 1);
  const record = yield* (yield* UpdateWorld).recordNow;
  if (record === undefined) return;
  const { stage } = record;
  if (stage === "done" || stage === "rolled_back") {
    const ticket = UpdateRecord.ticketOf(UPDATE_ID, stage === "done" ? "candidate" : "previous");
    const node = containers.byName("alloco");
    assert.isTrue(node?.running, `${stage} is never recorded without its node running`);
    assert.strictEqual(node?.env["ALLOCO_UPDATE_ID"], ticket, stage);
    return;
  }
  const boots = [undefined, UPDATE_ID, PREVIOUS].filter(
    (ticket) => BootGuard.refusal(record, ticket) === undefined,
  );
  assert.notInclude(boots, undefined, stage);
  assert.isAtMost(boots.length, 1, stage);
});

const locksFree = Effect.gen(function* () {
  const { dataDir } = yield* UpdateWorld;
  const host = yield* Host;
  yield* Effect.scoped(host.acquireStoreLock(`${dataDir}/store.lock`));
  yield* Effect.scoped(host.acquireStoreLock(`${dataDir}/updater.lock`));
});

type Inside = Layer.Success<ReturnType<typeof layerFrom>> | TestClock.TestClock;

/** Each world keeps its own time, so worlds run side by side without moving each other's. */
const worldFrom =
  (from: string) =>
  <A, E>(body: Effect.Effect<A, E, Inside>) =>
    Effect.provide(body, Layer.merge(layerFrom(from), TestClock.layer()));

/**
 * Counts the calls a clean run makes, then, in a fresh world for each, lets the updater's
 * process die at that one call and goes on.
 */
const sweep = Effect.fn("sweep")(function* <E>(
  arrange: (node: typeof UpdateWorld.Service) => void,
  final: UpdateRecord.Stage,
  settled: Effect.Effect<void, E, Inside>,
  change: Partial<Updater.RunOptions> = {},
) {
  const from = yield* template;
  const inWorld = worldFrom(from);
  const total = yield* inWorld(
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      arrange(node);
      const exit = yield* runOnce(change);
      const calls = node.calls();
      yield* finishes(Effect.succeed(exit), final);
      return calls;
    }),
  );
  assert.isAbove(total, 20);
  yield* Effect.forEach(
    Arr.range(1, total),
    (call) =>
      inWorld(
        Effect.gen(function* () {
          const node = yield* UpdateWorld;
          arrange(node);
          node.script.dieAtCall = call;
          yield* crashes(runOnce(change));
          node.script.dieAtCall = undefined;
          yield* fenced;
          yield* marked;
          yield* settled;
          yield* locksFree;
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.die(`after a crash at call ${call} of ${total}: ${Cause.pretty(cause)}`),
        ),
      ),
    { concurrency: 8, discard: true },
  );
});

describe("Updater crash sweep", () => {
  it.effect("converges after a crash at any one call of an update that goes through", () =>
    sweep(
      () => undefined,
      "done",
      Effect.gen(function* () {
        yield* finishes(goesOn(), "done");
        yield* swapped;
        const containers = yield* FakeSelfContainersControl;
        assert.lengthOf(
          containers.calls().filter((call) => call === "create:alloco"),
          1,
        );
      }),
    ).pipe(Effect.provide(TestStore.platform)),
  );

  it.effect("converges after a crash at any one call of an update that rolls back", () =>
    sweep(
      (node) => {
        node.script.newNode = "down";
      },
      "rolled_back",
      Effect.andThen(finishes(goesOn({ deadlineSeconds: 3 }), "rolled_back"), restored),
      // Still several polls and an expired deadline, with fewer identical poll calls to crash at.
      { deadlineSeconds: 3 },
    ).pipe(Effect.provide(TestStore.platform)),
  );

  it.effect("goes back after a crash at any one call, until the new release is accepted", () =>
    sweep(
      () => undefined,
      "done",
      Effect.gen(function* () {
        const left = yield* (yield* UpdateWorld).recordNow;
        const exit = yield* goesOn({ back: true });
        if (left?.next === "either") return yield* restored;
        // It never began, so it does now. Or it was accepted, so only the way on is left.
        assert.strictEqual(Exit.isFailure(exit), left?.next === "on");
        yield* finishes(goesOn(), "done");
        yield* swapped;
      }),
    ).pipe(Effect.provide(TestStore.platform)),
  );

  const PARTS = 8;
  it.effect.each(Arr.range(1, PARTS))(
    "rolls back after any crash, whenever containerd starts the candidate again, part %i",
    (part) =>
      Effect.gen(function* () {
        const from = yield* template;
        const inWorld = worldFrom(from);
        const { changes } = yield* inWorld(rollsBack({}));
        yield* Effect.forEach(
          Arr.filter(changes, (_, index) => index % PARTS === part - 1),
          Effect.fnUntraced(function* (dieAt) {
            const { calls } = yield* inWorld(rollsBack({ dieAtCall: dieAt }));
            yield* Effect.forEach(
              Arr.range(1, calls),
              (atCall) =>
                inWorld(
                  rollsBack({
                    lateStart: { who: "candidate", undoes: 17, every: 7, atCall },
                    dieAtCall: dieAt,
                  }),
                ),
              { concurrency: 8, discard: true },
            );
          }),
          { concurrency: 1, discard: true },
        );
      }).pipe(Effect.provide(TestStore.platform)),
  );
});
