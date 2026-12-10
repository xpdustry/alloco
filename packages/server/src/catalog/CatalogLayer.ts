import * as Layer from "effect/Layer";

import * as RouteSignal from "#gateway/RouteSignal.ts";

import * as Integrations from "./Integrations.ts";
import * as NodeHealth from "./NodeHealth.ts";
import * as Projects from "./Projects.ts";
import * as Recipes from "./Recipes.ts";
import * as Registries from "./Registries.ts";
import * as Units from "./Units.ts";
import * as Variables from "./Variables.ts";

/** Non-gateway `catalog/` services sharing a single `RouteSignal` to wake `CaddySync` on route commits. */
export const layer = Layer.mergeAll(
  Projects.layer,
  Units.layer,
  Recipes.layer,
  Variables.layer,
  Integrations.layer,
  Registries.layer,
  NodeHealth.layer,
).pipe(Layer.provideMerge(RouteSignal.layer));
