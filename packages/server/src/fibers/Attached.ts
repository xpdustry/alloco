/**
 * Starts the fibers that end with the work that starts them: a watcher beside a build, a timer
 * beside a wait. They stay in that work's trace, and cannot outlive it: each is interrupted, and
 * waited for, before the work returns.
 *
 * A fiber that outlives what starts it must leave its trace: see `Background`. Lint refuses a raw
 * fork (`alloco/no-raw-fork`), so one of the two is always chosen.
 */
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";

/** Runs `work` with each of `companions` beside it; they are interrupted once it ends. */
export const alongside =
  <CE, CR>(...companions: ReadonlyArray<Effect.Effect<unknown, CE, CR>>) =>
  <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | CR> =>
    Effect.acquireUseRelease(
      Scope.make(),
      (scope) =>
        Effect.andThen(
          Effect.forEach(companions, (companion) => Effect.forkIn(companion, scope), {
            concurrency: 1,
            discard: true,
          }),
          work,
        ),
      (scope, exit) => Scope.close(scope, exit),
    );

/** Runs `use` with the fiber of `companion`, which is interrupted once `use` ends. */
export const during = <CA, CE, CR, A, E, R>(
  companion: Effect.Effect<CA, CE, CR>,
  use: (fiber: Fiber.Fiber<CA, CE>) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | CR> =>
  Effect.acquireUseRelease(
    Scope.make(),
    (scope) => Effect.flatMap(Effect.forkIn(companion, scope), use),
    (scope, exit) => Scope.close(scope, exit),
  );
