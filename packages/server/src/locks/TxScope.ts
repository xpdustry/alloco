/**
 * Tracks whether a fiber is inside the SQLite write transaction. Slow or external operations
 * (engine, host, password hashing) refuse to start inside a write transaction so they cannot
 * stall other commits.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

const InWriteTransaction = Context.Reference<boolean>("alloco/locks/InWriteTransaction", {
  defaultValue: () => false,
});

export const insideWriteTx = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, InWriteTransaction, true);

export const outsideWriteTx = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, InWriteTransaction, false);

export const assertOutsideWriteTx = (operation: string): Effect.Effect<void> =>
  InWriteTransaction.use((inside) =>
    inside ? Effect.die(`${operation} cannot run inside a write transaction`) : Effect.void,
  );

export const fenced =
  <Args extends ReadonlyArray<unknown>, A, E, R>(
    operation: string,
    fn: (...args: Args) => Effect.Effect<A, E, R>,
  ) =>
  (...args: Args): Effect.Effect<A, E, R> =>
    Effect.andThen(
      assertOutsideWriteTx(operation),
      Effect.suspend(() => fn(...args)),
    );
