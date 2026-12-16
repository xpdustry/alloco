import { Catalog } from "@alloco/contract";
import type { Recipe } from "@alloco/contract/recipe-format";

/**
 * What a recipe's runs are checked by: its `readiness` as the unit names one, or the first format's
 * `doneLine` as the unit's `console` check with the recipe's own wait. `running` needs no check.
 */
export const readinessOfRecipe = (
  recipe: Recipe,
): { readonly readiness?: Catalog.UnitReadiness } => {
  const readiness = recipe.readiness;
  if ("type" in readiness) return readiness.type === "running" ? {} : { readiness };
  const { doneLine, timeoutMs } = readiness;
  if (doneLine === undefined) return {};
  const bounds = Catalog.READINESS_BOUNDS.timeoutSeconds;
  const timeoutSeconds = Math.min(bounds.max, Math.max(bounds.min, Math.ceil(timeoutMs / 1000)));
  return { readiness: { type: "console", doneLine, timeoutSeconds } };
};
