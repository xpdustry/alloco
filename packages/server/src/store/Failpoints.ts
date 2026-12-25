import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { FailpointTriggered } from "./StoreErrors.ts";

export type Point = "beforeCommit" | "beforeCommitFinish" | "sqliteFull" | "afterCommit";

interface Shape {
  readonly hit: (point: Point) => Effect.Effect<void, FailpointTriggered>;
}

export class Failpoints extends Context.Service<Failpoints, Shape>()("alloco/store/Failpoints") {}

const make = Effect.succeed(Failpoints.of({ hit: () => Effect.void }));

export const layer = Layer.effect(Failpoints, make);
