import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

export const listen = <A>(attach: (emit: (value: A) => void) => () => void) =>
  Stream.callback<A>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => attach((value) => Queue.offerUnsafe(queue, value))),
      (detach) => Effect.sync(detach),
    ),
  );
