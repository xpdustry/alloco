/**
 * Deterministic crash injector for crash-sweep tests. Wrapped services increment a 1-based call
 * counter once armed, die before executing call `dieAt`, and fail all subsequent calls.
 */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

export interface Crash {
  /** Arms the counter to crash at 1-based call `dieAt`, or counts without crashing when `undefined`. */
  readonly arm: (dieAt: number | undefined) => void;
  /** Counts as `arm` does, and runs `reached` before 1-based call `at`, which then goes on. */
  readonly watch: (at: number, reached: Effect.Effect<void>) => void;
  readonly calls: () => number;
  readonly crashed: () => boolean;
  /** Runs `effect` until completion or crash, whichever occurs first. */
  readonly attempt: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<void, never, R>;
  readonly wrap: <S extends object>(name: string, service: S) => S;
}

const isEffect = (value: unknown): value is Effect.Effect<unknown> => Effect.isEffect(value);
const isStream = (value: unknown): value is Stream.Stream<unknown> => Stream.isStream(value);

export const make = (): Crash => {
  let armed = false;
  let dieAt: number | undefined;
  let watched: { readonly at: number; readonly reached: Effect.Effect<void> } | undefined;
  let dead = false;
  let calls = 0;
  const died = Deferred.makeUnsafe<void>();

  const tick = (what: string) =>
    Effect.suspend(() => {
      if (dead) return Effect.die(`called ${what} after the crash`);
      if (!armed) return Effect.void;
      calls += 1;
      if (calls === watched?.at) return watched.reached;
      if (calls !== dieAt) return Effect.void;
      dead = true;
      return Effect.andThen(
        Deferred.succeed(died, undefined),
        Effect.die(`crashed at call ${calls}: ${what}`),
      );
    });

  const guarded = (what: string, value: unknown): unknown => {
    if (isEffect(value)) return Effect.andThen(tick(what), value);
    if (isStream(value)) return Stream.unwrap(Effect.as(tick(what), value));
    return value;
  };

  const wrap = <S extends object>(name: string, service: S): S =>
    new Proxy(service, {
      get: (target, key, receiver) => {
        const value: unknown = Reflect.get(target, key, receiver);
        if (typeof key === "symbol") return value;
        const what = `${name}.${key}`;
        return typeof value === "function"
          ? (...args: ReadonlyArray<unknown>) => guarded(what, Reflect.apply(value, target, args))
          : guarded(what, value);
      },
    });

  return {
    arm: (at) => {
      armed = true;
      dieAt = at;
    },
    watch: (at, reached) => {
      armed = true;
      watched = { at, reached };
    },
    calls: () => calls,
    crashed: () => dead,
    attempt: (effect) =>
      Effect.exit(effect).pipe(Effect.raceFirst(Deferred.await(died)), Effect.asVoid),
    wrap,
  };
};
