/**
 * Docker project bridge inspection/cleanup used during `/24` subnet allocation so a deleted
 * project's bridge is removed before its subnet is reused (Docker rejects overlapping bridges).
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";

export interface Bridge {
  readonly id: string;
  readonly project: string;
  readonly subnets: ReadonlyArray<string>;
}

interface Shape {
  /** Lists project bridges (`None` if Docker is offline); must be called outside write transactions. */
  readonly list: Effect.Effect<Option.Option<ReadonlyArray<Bridge>>>;
  /** Removes a bridge; returns `false` if Docker refused (e.g., containers still attached). */
  readonly remove: (bridge: string) => Effect.Effect<boolean>;
}

export class ProjectNetworks extends Context.Service<ProjectNetworks, Shape>()(
  "alloco/catalog/ProjectNetworks",
) {}

const make = (shape: Shape) => Effect.succeed(ProjectNetworks.of(shape));

export const layer = (shape: Shape) => Layer.effect(ProjectNetworks, make(shape));
