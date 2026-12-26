/** Proof that no node and no update runs on a data directory, for as long as it is provided. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Recovery from "./Recovery.ts";

interface Shape {
  readonly dataDir: string;
}

export class NodeStopped extends Context.Service<NodeStopped, Shape>()(
  "alloco/system/NodeStopped",
) {}

const make = (dataDir: string) =>
  Effect.as(Recovery.exclusively(dataDir), NodeStopped.of({ dataDir }));

export const layer = (dataDir: string) => Layer.effect(NodeStopped, make(dataDir));
