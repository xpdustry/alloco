import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Failpoints, type Point } from "./Failpoints.ts";
import { FailpointTriggered } from "./StoreErrors.ts";

interface Armed {
  left: number;
  readonly fiber?: number;
  readonly hold?: Effect.Effect<void>;
}

const make = Effect.sync(() => {
  const armed = new Map<Point, Armed>();
  const set = (point: Point, entry: Armed) => Effect.sync(() => void armed.set(point, entry));
  return {
    hit: (point: Point) =>
      Effect.withFiber((fiber): Effect.Effect<void, FailpointTriggered> => {
        const entry = armed.get(point);
        if (entry === undefined || entry.left <= 0) return Effect.void;
        if (entry.fiber !== undefined && entry.fiber !== fiber.id) return Effect.void;
        entry.left -= 1;
        return entry.hold ?? Effect.fail(FailpointTriggered.make({ point }));
      }),
    arm: (point: Point, times = 1) => set(point, { left: times }),
    /** For the calling fiber alone. */
    armHere: (point: Point) =>
      Effect.withFiber((fiber) => set(point, { left: 1, fiber: fiber.id })),
    holdOn: (point: Point, fiber: number, hold: Effect.Effect<void>) =>
      set(point, { left: 1, fiber, hold }),
    disarm: (point: Point) => set(point, { left: 0 }),
  };
});

export class FailpointsControl extends Context.Service<FailpointsControl>()(
  "alloco/store/FailpointsControl",
  { make },
) {}

export const layer = Layer.effect(
  Failpoints,
  FailpointsControl.useSync(({ hit }) => hit),
).pipe(Layer.provideMerge(Layer.effect(FailpointsControl, make)));
