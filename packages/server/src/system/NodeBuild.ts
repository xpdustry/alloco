import { VERSION } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

interface Shape {
  /** Process start timestamp in epoch milliseconds. */
  readonly startedAt: number;
  /** Build identifier exposed to the panel: image digest when known, otherwise `VERSION`. */
  readonly buildId: string;
}

export class NodeBuild extends Context.Service<NodeBuild, Shape>()("alloco/system/NodeBuild") {}

export interface Options {
  readonly imageDigest?: string | undefined;
}

const make = Effect.fn("NodeBuild.make")(function* (options: Options) {
  const startedAt = yield* Clock.currentTimeMillis;
  return NodeBuild.of({ startedAt, buildId: options.imageDigest ?? VERSION });
});

export const layer = (options: Options = {}) => Layer.effect(NodeBuild, make(options));
