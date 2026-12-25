import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ContainerdEngine } from "./containerd/ContainerdEngine.ts";
import type { EngineShape } from "./EngineTypes.ts";

type Shape = EngineShape;

export class Engine extends Context.Service<Engine, Shape>()("alloco/engine/Engine") {}

const make = Effect.map(ContainerdEngine, (engine) => Engine.of(engine));

export const layer = Layer.effect(Engine, make);
