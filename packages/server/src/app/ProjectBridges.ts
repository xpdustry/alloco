import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectNetworks from "#catalog/ProjectNetworks.ts";
import { Engine } from "#engine/Engine.ts";
import { Label } from "#engine/Labels.ts";
import { NetworkId } from "#engine/Objects.ts";

export const layer = Layer.unwrap(
  Effect.map(Engine, (engine) =>
    ProjectNetworks.layer({
      list: engine.listNetworks({ [Label.kind]: "project-network" }).pipe(
        Effect.map((found) =>
          Option.some(
            Arr.map(found, (network) => ({
              id: network.id,
              project: network.labels[Label.project] ?? "",
              subnets: network.subnets,
            })),
          ),
        ),
        Effect.catch(() => Effect.succeedNone),
      ),
      remove: (bridge) =>
        engine.removeNetwork(NetworkId.make(bridge)).pipe(
          Effect.as(true),
          Effect.catchTags({ EngineNotFound: () => Effect.succeed(true) }),
          Effect.orElseSucceed(() => false),
        ),
    }),
  ),
);
