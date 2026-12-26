/** Alloco's own containers, such as `alloco` and `alloco-updater`. `Engine` never lists or changes them. */
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

import * as Containerd from "./containerd/ContainerdSelfContainers.ts";
import type { SelfContainersShape } from "./SelfObjects.ts";

type Shape = SelfContainersShape;

export class SelfContainers extends Context.Service<SelfContainers, Shape>()(
  "alloco/engine/SelfContainers",
) {}

export const layer = ({ socketPath }: { readonly socketPath: string }) =>
  Layer.effect(SelfContainers, Containerd.make(socketPath)).pipe(
    Layer.provide(Layer.fresh(Client.layer)),
    Layer.provide(BunServices.layer),
  );
