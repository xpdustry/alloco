import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

import * as Live from "./Live.ts";
import type { EngineShape } from "./Objects.ts";

type Shape = EngineShape;

export class Engine extends Context.Service<Engine, Shape>()("alloco/engine/Engine") {}

const DEFAULT_SOCKET = "/var/run/docker.sock";

export interface EngineOptions extends Live.Options {
  readonly socketPath?: string;
}

/** Wraps `layerUndiciOptions` in `Layer.fresh` because Effect memoizes its shared dispatcher otherwise, leaking the Docker socket to other HTTP clients. */
export const layer = (options: EngineOptions) =>
  Layer.effect(Engine, Live.make({ installation: options.installation })).pipe(
    Layer.provide(
      Layer.fresh(
        NodeHttpClient.layerUndiciOptions({
          connect: { socketPath: options.socketPath ?? DEFAULT_SOCKET },
        }),
      ),
    ),
  );
