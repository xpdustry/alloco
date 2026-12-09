import { Catalog } from "@alloco/contract";

import type { Recipe } from "./Schema.ts";

/** A recipe's `readiness.doneLine` is the unit's `console` readiness, with the recipe's own wait. */
export const readinessOfRecipe = (
  recipe: Recipe,
): { readonly readiness?: Catalog.UnitReadiness } => {
  const { doneLine, timeoutMs } = recipe.readiness;
  if (doneLine === undefined) return {};
  const bounds = Catalog.READINESS_BOUNDS.timeoutSeconds;
  const timeoutSeconds = Math.min(bounds.max, Math.max(bounds.min, Math.ceil(timeoutMs / 1000)));
  return { readiness: { type: "console", doneLine, timeoutSeconds } };
};
