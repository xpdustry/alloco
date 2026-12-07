/** Tracks operation IDs started during an HTTP request so `http.request` logs can correlate them. */
import type { Ids } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

interface Tracker {
  readonly started: Array<Ids.OperationId>;
}

const Initiated = Context.Reference<Tracker | undefined>("alloco/ops/Initiated", {
  defaultValue: () => undefined,
});

export const tracking = <A, E, R>(
  effect: (started: () => ReadonlyArray<Ids.OperationId>) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const tracker: Tracker = { started: [] };
  return effect(() => tracker.started).pipe(Effect.provideService(Initiated, tracker));
};

export const started = Effect.fn("Initiated.started")(function* (operationId: Ids.OperationId) {
  const tracker = yield* Initiated;
  tracker?.started.push(operationId);
});
