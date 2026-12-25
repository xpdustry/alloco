import type { Access, Ids } from "@alloco/contract";

type Policy = Access.RecipePolicy;

const sorted = (ids: ReadonlyArray<Ids.RecipeId>) => ids.toSorted((a, b) => (a < b ? -1 : 1));

export const policyDraftOf = ({ recipesOnly, allowedRecipeIds }: Policy): Policy => ({
  recipesOnly,
  allowedRecipeIds: allowedRecipeIds === null ? null : sorted(allowedRecipeIds),
});

export const withChosenRecipes = (policy: Policy, every: ReadonlyArray<Ids.RecipeId>): Policy => ({
  ...policy,
  allowedRecipeIds: policy.allowedRecipeIds ?? sorted(every),
});

export const withRecipeToggled = (policy: Policy, recipe: Ids.RecipeId): Policy => {
  const chosen = policy.allowedRecipeIds ?? [];
  return {
    ...policy,
    allowedRecipeIds: chosen.includes(recipe)
      ? chosen.filter((each) => each !== recipe)
      : sorted([...chosen, recipe]),
  };
};

export const ONLY_RECIPES =
  "Blocks custom images, app presets and Git builds for everyone here, node admins included. Servers already running one keep running and can still be deleted.";

export const allowedCount = ({ allowedRecipeIds: chosen }: Policy) => {
  if (chosen === null) return "All";
  if (chosen.length === 0) return "None";
  return chosen.length === 1 ? "1 recipe" : `${chosen.length} recipes`;
};

export const allowedWords = (
  { allowedRecipeIds: chosen }: Policy,
  names: ReadonlyMap<string, string>,
) => {
  if (chosen === null) return "Every recipe on this node, including ones added later.";
  if (chosen.length === 0) return "None: nobody can create a server from a recipe here.";
  return chosen.map((id) => names.get(id) ?? "A recipe you cannot see").join(", ");
};
