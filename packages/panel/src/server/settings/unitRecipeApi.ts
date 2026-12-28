import type { Catalog, Ids } from "@alloco/contract";
import * as Layer from "effect/Layer";

import { GetRecipe, GetRecipeRevision, ListRecipeRevisions } from "../../api/sharedQueries.ts";

export const pinnedRevisionArgs = (unit: Catalog.Unit | undefined) => {
  const revisionId = unit?.config?.pinnedRecipeRevisionId ?? null;
  const recipeId: Ids.RecipeId | null = unit?.recipeId ?? null;
  return recipeId === null || revisionId === null
    ? undefined
    : { params: { recipeId, revisionId } };
};

export const UnitRecipeApiLive = Layer.mergeAll(
  GetRecipe.layerLive,
  GetRecipeRevision.layerLive,
  ListRecipeRevisions.layerLive,
);
