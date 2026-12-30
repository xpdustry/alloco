/** Freezes held servers while some work runs, and lets them run again however that work ends. */
import type { Ids } from "@alloco/contract";
import type * as Lease from "@alloco/core/locks/Lease.ts";
import type * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { Freezer } from "@alloco/runtime/engine/EngineTypes.ts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";

import * as Holds from "#ops/Holds.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";

import * as ReconcileRows from "./ReconcileRows.ts";
import type * as StartSlots from "./StartSlots.ts";

interface Options {
  readonly unitLocks: ReturnType<typeof Lease.keyed<typeof LockOrder.Locks.unit>>;
  readonly slots: Pick<ReturnType<typeof StartSlots.make>, "pause">;
  readonly wake: (unitId: Ids.UnitId) => Effect.Effect<void>;
}

export const make = Effect.fn("PausedUnits.make")(function* ({ unitLocks, slots, wake }: Options) {
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const engine = yield* Engine;

  /**
   * Runs `use` with the held units paused, for `atMost` in all: `None` once that is over. However
   * it ends, interrupted too, each container runs again before anything else happens.
   */
  const whilePaused = Effect.fn("PausedUnits.whilePaused")(function* <A, E, R>(
    holds: ReadonlyArray<{ readonly hold: Holds.OperationUnitHold; readonly freezer: Freezer }>,
    atMost: Duration.Input,
    use: Effect.Effect<A, E, R>,
  ) {
    const frozen = new Set<Freezer>();
    const resuming = yield* Deferred.make<void>();
    const noneFreezing = Latch.makeUnsafe(true);
    /** `engine.freeze` asks until the kernel confirms it, which would undo a resume that began. */
    const freeze = (freezer: Freezer) =>
      Effect.acquireUseRelease(
        noneFreezing.close,
        () =>
          Effect.raceFirst(
            Effect.as(Deferred.await(resuming), false),
            Effect.as(engine.freeze(freezer), true),
          ),
        () => noneFreezing.open,
      ).pipe(Effect.flatMap((done) => (done ? Effect.void : Effect.never)));
    const pause = ({ hold, freezer }: (typeof holds)[number]) =>
      unitLocks.withKey(
        hold.unitId,
        Effect.gen(function* () {
          yield* readDb.read(Holds.recheck(hold));
          const { unitId } = hold;
          const at = yield* Clock.currentTimeMillis;
          const stopsClock = yield* commits.commit(
            Effect.map(ReconcileRows.pauseReadiness(unitId, at), (result) => ({ result })),
          );
          if (stopsClock) slots.pause(unitId);
          frozen.add(freezer);
          yield* freeze(freezer);
        }),
      );
    // Neither the unit's lock nor the store is asked: either may be waiting for a full disk.
    const thaw = Effect.suspend(() =>
      Effect.forEach(
        frozen,
        (freezer) =>
          Effect.exit(
            Effect.tap(engine.thaw(freezer), () => Effect.sync(() => frozen.delete(freezer))),
          ),
        { concurrency: "unbounded" },
      ),
    ).pipe(Effect.flatMap(Effect.all), Effect.asVoid);
    const resume = Deferred.succeed(resuming, undefined).pipe(
      Effect.andThen(noneFreezing.await),
      Effect.andThen(thaw),
    );
    // Beside `use`, not after it: ending a call to an engine that hangs takes longer than `atMost`.
    const deadline = Effect.sleep(atMost).pipe(
      Effect.ensuring(Effect.ignore(resume)),
      Effect.andThen(Effect.succeedNone),
    );
    return yield* Effect.forEach(holds, pause, { concurrency: 1, discard: true }).pipe(
      Effect.andThen(Effect.asSome(use)),
      Effect.raceFirst(deadline),
      Effect.onExit(() => resume),
      Effect.ensuring(
        Effect.forEach(holds, ({ hold }) => wake(hold.unitId), { concurrency: 1, discard: true }),
      ),
    );
  });

  return { whilePaused };
});
