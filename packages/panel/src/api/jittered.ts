import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";

/** Up to a fifth shorter, so that tabs which failed together do not ask again together. */
export const jittered = (wait: Duration.Duration) =>
  Effect.map(Random.next, (part) => Duration.times(wait, 0.8 + part / 5));
