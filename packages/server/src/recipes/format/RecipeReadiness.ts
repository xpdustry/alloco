import { Catalog } from "@alloco/contract";
import type { Recipe } from "@alloco/contract/recipe-format";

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
