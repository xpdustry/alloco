/**
 * Starts the fibers that end with the work that starts them: a watcher beside a build, a timer
 * beside a wait. They stay in that work's trace, and are interrupted and waited for before it
 * returns. A fiber that outlives what starts it goes through `Background`.
 */
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";

/** Runs `use` with the fiber of `companion`, which is interrupted once `use` ends. */
export const during = <CA, CE, CR, A, E, R>(
  companion: Effect.Effect<CA, CE, CR>,
  use: (fiber: Fiber.Fiber<CA, CE>) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | CR> =>
  Effect.scopedWith((scope) => Effect.flatMap(Effect.forkIn(companion, scope), use));

/** Runs `work` with each of `companions` beside it. */
export const alongside =
  <CE, CR>(...companions: ReadonlyArray<Effect.Effect<unknown, CE, CR>>) =>
  <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | CR> =>
    during(Effect.all(companions, { concurrency: "unbounded", discard: true }), () => work);
