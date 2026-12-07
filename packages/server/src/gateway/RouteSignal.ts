import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

interface Shape {
  /** Signals `CaddySync` that desired routes changed; non-blocking and coalesces pending wakes. */
  readonly wake: Effect.Effect<void>;
  /** Blocks until the next wake signal; consumed exclusively by `CaddySync`. */
  readonly next: Effect.Effect<void>;
}

/** Decouples SQLite commit `hotUpdates` from `CaddySync` so `Caddy` can be wired independently. */
export class RouteSignal extends Context.Service<RouteSignal, Shape>()(
  "alloco/gateway/RouteSignal",
) {}

const make = Effect.map(Queue.sliding<void>(1), (wakes) =>
  RouteSignal.of({
    wake: Effect.asVoid(Queue.offer(wakes, undefined)),
    next: Queue.take(wakes),
  }),
);

export const layer = Layer.effect(RouteSignal, make);
