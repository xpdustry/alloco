export interface Policy {
  readonly recipesOnly: boolean;
  readonly allowedRecipeIds: ReadonlyArray<string> | null;
}

export type Allowed = "all" | "chosen";

export const allowedOf = (policy: Policy): Allowed =>
  policy.allowedRecipeIds === null ? "all" : "chosen";

/** Choosing recipes starts from every recipe there is, so nothing changes until one is unticked. */
export const withAllowed = (
  policy: Policy,
  allowed: Allowed,
  every: ReadonlyArray<string>,
): Policy => ({
  ...policy,
  allowedRecipeIds: allowed === "all" ? null : (policy.allowedRecipeIds ?? every),
});

export const toggled = (policy: Policy, recipe: string): Policy => {
  const chosen = policy.allowedRecipeIds ?? [];
  return {
    ...policy,
    allowedRecipeIds: chosen.includes(recipe)
      ? chosen.filter((each) => each !== recipe)
      : [...chosen, recipe],
  };
};

export const samePolicy = (a: Policy, b: Policy) =>
  a.recipesOnly === b.recipesOnly &&
  (a.allowedRecipeIds === null || b.allowedRecipeIds === null
    ? a.allowedRecipeIds === b.allowedRecipeIds
    : a.allowedRecipeIds.length === b.allowedRecipeIds.length &&
      a.allowedRecipeIds.every((id) => b.allowedRecipeIds?.includes(id) === true));

export const ONLY_RECIPES =
  "Blocks custom images, app presets and Git builds for everyone here, node admins included. Servers already running one keep running and can still be deleted.";

export const allowedCount = ({ allowedRecipeIds: chosen }: Policy) => {
  if (chosen === null) return "All";
  if (chosen.length === 0) return "None";
  return chosen.length === 1 ? "1 recipe" : `${chosen.length} recipes`;
};

/** One line on which recipes new servers may run. */
export const allowedWords = (policy: Policy, names: ReadonlyMap<string, string>): string => {
  const chosen = policy.allowedRecipeIds;
  if (chosen === null) return "Every recipe on this node, including ones added later.";
  if (chosen.length === 0) return "None: nobody can create a server from a recipe here.";
  return chosen.map((id) => names.get(id) ?? "A recipe you cannot see").join(", ");
};
