import { describe, expect, it } from "vitest";

import { allowedWords, samePolicy, toggled, withAllowed, type Policy } from "./recipePolicy.ts";

const OPEN: Policy = { recipesOnly: false, allowedRecipeIds: null };
const NAMES = new Map([
  ["rcp_paper", "Paper"],
  ["rcp_mindustry", "Mindustry"],
]);

describe("a recipe policy", () => {
  it("starts a chosen list from every recipe, so choosing alone changes nothing", () => {
    const chosen = withAllowed(OPEN, "chosen", ["rcp_paper", "rcp_mindustry"]);
    expect(chosen.allowedRecipeIds).toEqual(["rcp_paper", "rcp_mindustry"]);
    expect(withAllowed(chosen, "all", []).allowedRecipeIds).toBeNull();
  });

  it("says plainly when it allows no recipe at all", () => {
    const none = toggled({ ...OPEN, allowedRecipeIds: ["rcp_paper"] }, "rcp_paper");
    expect(none.allowedRecipeIds).toEqual([]);
    expect(allowedWords(none, NAMES)).toBe("None: nobody can create a server from a recipe here.");
    expect(allowedWords(toggled(none, "rcp_mindustry"), NAMES)).toBe("Mindustry");
  });

  it("is unchanged by the order recipes were ticked in", () => {
    const one = { ...OPEN, allowedRecipeIds: ["rcp_paper", "rcp_mindustry"] };
    const two = { ...OPEN, allowedRecipeIds: ["rcp_mindustry", "rcp_paper"] };
    expect(samePolicy(one, two)).toBe(true);
    expect(samePolicy(one, OPEN)).toBe(false);
  });
});
