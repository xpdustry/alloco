import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { Failpoints, type Point } from "./Failpoints.ts";
import { FailpointTriggered } from "./StoreErrors.ts";

interface Shape {
  readonly arm: (point: Point, times?: number) => Effect.Effect<void>;
  readonly armHere: (point: Point) => Effect.Effect<void>;
  readonly holdOn: (point: Point, fiber: number, hold: Effect.Effect<void>) => Effect.Effect<void>;
  readonly disarm: (point: Point) => Effect.Effect<void>;
}

export class FailpointsControl extends Context.Service<FailpointsControl, Shape>()(
  "alloco/store/FailpointsControl",
) {}

interface Armed {
  readonly left: number;
  readonly fiber: number | undefined;
  readonly hold?: Effect.Effect<void> | undefined;
}

const make = Effect.gen(function* () {
  const armed = yield* Ref.make<ReadonlyMap<Point, Armed>>(new Map());
  const set = (point: Point, entry: Armed) =>
    Ref.update(armed, (current) => new Map(current).set(point, entry));
  return Context.make(Failpoints, {
    hit: (point) =>
      Effect.withFiber((fiber) =>
        Ref.modify(armed, (current): readonly [Armed | undefined, ReadonlyMap<Point, Armed>] => {
          const entry = current.get(point);
          if (entry === undefined || entry.left <= 0) return [undefined, current];
          if (entry.fiber !== undefined && entry.fiber !== fiber.id) return [undefined, current];
          return [entry, new Map(current).set(point, { ...entry, left: entry.left - 1 })];
        }),
      ).pipe(
        Effect.flatMap((triggered): Effect.Effect<void, FailpointTriggered> => {
          if (triggered === undefined) return Effect.void;
          return triggered.hold ?? Effect.fail(FailpointTriggered.make({ point }));
        }),
      ),
  }).pipe(
    Context.add(FailpointsControl, {
      arm: (point, times = 1) => set(point, { left: times, fiber: undefined }),
      armHere: (point) => Effect.withFiber((fiber) => set(point, { left: 1, fiber: fiber.id })),
      holdOn: (point, fiber, hold) => set(point, { left: 1, fiber, hold }),
      disarm: (point) => set(point, { left: 0, fiber: undefined }),
    }),
  );
});

export const layer = Layer.effectContext(make);
