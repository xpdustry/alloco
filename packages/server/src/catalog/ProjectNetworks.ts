import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { NetworkId } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

export interface Bridge {
  readonly id: string;
  readonly project: string;
  readonly subnets: ReadonlyArray<string>;
}

/** The engine's project bridges: it refuses a new one on a subnet that an old one still has. */
export class ProjectNetworks extends Context.Service<
  ProjectNetworks,
  {
    /** `None` while the engine does not answer. */
    readonly list: Effect.Effect<Option.Option<ReadonlyArray<Bridge>>>;
    /** Whether the bridge is gone: the engine keeps one that containers still use. */
    readonly remove: (bridge: string) => Effect.Effect<boolean>;
  }
>()("alloco/catalog/ProjectNetworks") {}

export const layer = Layer.effect(
  ProjectNetworks,
  Effect.map(Engine, (engine) => ({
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
  })),
);
