import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

/** A semaphore per key, forgotten once nothing holds or waits for it. */
export const make = (permits: number) => {
  const entries = new Map<string, { readonly semaphore: Semaphore.Semaphore; users: number }>();

  return <A, E, R>(key: string, use: (semaphore: Semaphore.Semaphore) => Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const entry = entries.get(key) ?? { semaphore: Semaphore.makeUnsafe(permits), users: 0 };
        entry.users += 1;
        entries.set(key, entry);
        return entry;
      }),
      ({ semaphore }) => use(semaphore),
      (entry) =>
        Effect.sync(() => {
          entry.users -= 1;
          if (entry.users === 0) entries.delete(key);
        }),
    );
};
