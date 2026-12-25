import * as Layer from "effect/Layer";

import * as RouteSignal from "#domains/RouteSignal.ts";
import * as Recipes from "#recipes/RecipeService.ts";

import * as Integrations from "./IntegrationService.ts";
import * as Projects from "./ProjectService.ts";
import * as Registries from "./Registries.ts";
import * as Units from "./UnitService.ts";
import * as Variables from "./VariableService.ts";

/** Non-gateway `catalog/` services sharing a single `RouteSignal` to wake `CaddySync` on route commits. */
export const layer = Layer.mergeAll(
  Projects.layer,
  Units.layer,
  Recipes.layer,
  Variables.layer,
  Integrations.layer,
  Registries.layer,
).pipe(Layer.provideMerge(RouteSignal.layer));
