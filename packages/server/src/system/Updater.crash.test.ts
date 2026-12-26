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
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as TestStore from "#store/TestStore.ts";

import * as BootGuard from "./BootGuard.ts";
import {
  crashes,
  finishes,
  hostVersion,
  layerFrom,
  marked,
  PREVIOUS,
  restored,
  rollsBack,
  runOnce,
  swapped,
  TARGET,
  template,
  UPDATE_ID,
  UpdateWorld,
} from "./TestUpdater.ts";
import { sha256Of } from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";
import type { RunOptions } from "./UpdateSteps.ts";

/**
 * At the instant of a crash: one node running at most; while unfinished, the container the
 * node had before never boots, and at most one of the update's two may; a final stage names
 * a node that runs.
 */
const fenced = Effect.gen(function* () {
  const containers = yield* FakeSelfContainersControl;
  assert.isAtMost(containers.all().filter((container) => container.running).length, 1);
  const { dataDir } = yield* UpdateWorld;
  const record = yield* UpdateRecord.read(dataDir);
  if (Option.isNone(record)) return;
  const { stage } = record.value;
  if (UpdateRecord.isFinal(stage)) {
    const ticket = UpdateRecord.ticketOf(UPDATE_ID, stage === "done" ? "candidate" : "previous");
    const node = containers.byName("alloco");
    assert.isTrue(node?.running, `${stage} is never recorded without its node running`);
    assert.strictEqual(node?.env["ALLOCO_UPDATE_ID"], ticket, stage);
    return;
  }
  const boots = [undefined, UPDATE_ID, PREVIOUS].filter(
    (ticket) => BootGuard.refusal(record.value, ticket) === undefined,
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
 * process die at that one call and runs the same command again.
 */
const sweep = Effect.fn("sweep")(function* <E>(
  arrange: (node: typeof UpdateWorld.Service) => void,
  final: UpdateRecord.Stage,
  settled: (record: UpdateRecord.UpdateRecord, original: string) => Effect.Effect<void, E, Inside>,
  change: Partial<RunOptions> = {},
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
  let byTheNew = 0;
  yield* Effect.forEach(
    Arr.range(1, total),
    (call) =>
      inWorld(
        Effect.gen(function* () {
          const node = yield* UpdateWorld;
          arrange(node);
          const original = yield* sha256Of(`${node.dataDir}/alloco.db`);
          node.script.dieAtCall = call;
          yield* crashes(runOnce(change));
          node.script.dieAtCall = undefined;
          yield* fenced;
          yield* marked;
          // Whoever goes on runs the `alloco` that the host has by then.
          const version = yield* hostVersion;
          if (version === TARGET.version) byTheNew += 1;
          const record = yield* finishes(runOnce({ ...change, version }), final);
          yield* settled(record, original);
          yield* locksFree;
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.die(`after a crash at call ${call} of ${total}: ${Cause.pretty(cause)}`),
        ),
      ),
    { concurrency: 8, discard: true },
  );
  return byTheNew;
});

describe("Updater crash sweep", () => {
  it.effect("converges after a crash at any one call of an update that goes through", () =>
    sweep(
      () => undefined,
      "done",
      Effect.fnUntraced(function* (record, original) {
        yield* swapped;
        const containers = yield* FakeSelfContainersControl;
        assert.lengthOf(
          containers.calls().filter((call) => call === "create:alloco"),
          1,
        );
        assert.strictEqual(record.backup?.database, original);
      }),
    ).pipe(
      Effect.map((byTheNew) => assert.isAbove(byTheNew, 0)),
      Effect.provide(TestStore.platform),
    ),
  );

  it.effect("converges after a crash at any one call of an update that rolls back", () =>
    sweep(
      (node) => {
        node.script.newNode = "down";
      },
      "rolled_back",
      Effect.fnUntraced(function* (record, original) {
        yield* restored(record);
        assert.strictEqual(record.backup?.database, original);
      }),
      // Still several polls and an expired deadline, with fewer identical poll calls to crash at.
      { deadlineSeconds: 3 },
    ).pipe(Effect.provide(TestStore.platform)),
  );

  // The machine writes its record at every state, synced each time: more calls to crash at, and
  // each run takes longer.
  const PARTS = 40;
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
