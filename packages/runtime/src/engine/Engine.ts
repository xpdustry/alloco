import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ContainerdEngine from "./containerd/ContainerdEngine.ts";
import type * as Grpc from "./containerd/Grpc.ts";
import type { EngineShape } from "./EngineTypes.ts";

type Shape = EngineShape;

export class Engine extends Context.Service<Engine, Shape>()("alloco/engine/Engine") {}

export const layer = <E, R>(
  options: ContainerdEngine.Options,
  connect: Effect.Effect<Grpc.Connection, E, R>,
) => Layer.effect(Engine, ContainerdEngine.make(options, connect));
