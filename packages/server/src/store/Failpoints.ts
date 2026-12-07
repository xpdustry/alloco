import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { FailpointTriggered } from "./Errors.ts";

/** Commit boundaries where tests can inject store failures. */
type Point = "beforeCommit" | "beforeCommitFinish" | "sqliteFull" | "afterCommit";

interface Shape {
  readonly hit: (point: Point) => Effect.Effect<void, FailpointTriggered>;
  /** Fails the next `times` hits of `point` on any fiber (requires `layerTest`). */
  readonly arm: (point: Point, times?: number) => Effect.Effect<void>;
  /** Fails the next hit of `point` only on the calling fiber, preventing background commits from consuming the failure. */
  readonly armHere: (point: Point) => Effect.Effect<void>;
  readonly disarm: (point: Point) => Effect.Effect<void>;
}

export class Failpoints extends Context.Service<Failpoints, Shape>()("alloco/store/Failpoints") {}

const make = Effect.succeed(
  Failpoints.of({
    hit: () => Effect.void,
    arm: (point) => Effect.die(`Failpoints.arm("${point}") needs Failpoints.layerTest`),
    armHere: (point) => Effect.die(`Failpoints.armHere("${point}") needs Failpoints.layerTest`),
    disarm: () => Effect.void,
  }),
);

interface Armed {
  readonly left: number;
  readonly fiber: number | undefined;
}

const makeTest = Effect.gen(function* () {
  const armed = yield* Ref.make<ReadonlyMap<Point, Armed>>(new Map());
  const set = (point: Point, entry: Armed) =>
    Ref.update(armed, (current) => new Map(current).set(point, entry));
  return Failpoints.of({
    hit: (point) =>
      Effect.withFiber((fiber) =>
        Ref.modify(armed, (current) => {
          const entry = current.get(point);
          if (entry === undefined || entry.left <= 0) return [false, current];
          if (entry.fiber !== undefined && entry.fiber !== fiber.id) return [false, current];
          return [true, new Map(current).set(point, { ...entry, left: entry.left - 1 })];
        }),
      ).pipe(
        Effect.flatMap((triggered) =>
          triggered ? Effect.fail(FailpointTriggered.make({ point })) : Effect.void,
        ),
      ),
    arm: (point, times = 1) => set(point, { left: times, fiber: undefined }),
    armHere: (point) => Effect.withFiber((fiber) => set(point, { left: 1, fiber: fiber.id })),
    disarm: (point) => set(point, { left: 0, fiber: undefined }),
  });
});

export const layer = Layer.effect(Failpoints, make);

export const layerTest = Layer.effect(Failpoints, makeTest);
