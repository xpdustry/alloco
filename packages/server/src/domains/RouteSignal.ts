import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Wakes from "./Wakes.ts";

interface Shape {
  /** Signals `CaddySync` that desired routes changed; non-blocking and coalesces pending wakes. */
  readonly wake: Effect.Effect<void>;
  /** Blocks until the next wake signal; consumed exclusively by `CaddySync`. */
  readonly next: Effect.Effect<void>;
}

/** Decouples SQLite commit `hotUpdates` from `CaddySync` so `Caddy` can be wired independently. */
export class RouteSignal extends Context.Service<RouteSignal, Shape>()(
  "alloco/domains/RouteSignal",
) {}

export const layer = Layer.effect(RouteSignal, Wakes.make);
