import { describe, expect, it } from "vitest";

import { recipeProfileOf } from "../projects/recipeFacts.ts";
import { artOf, RECIPE_ICONS, suggestedArt } from "./icons.ts";

const shipped = import.meta.glob<string>("../../../../recipes/*.yaml", {
  query: "?raw",
  import: "default",
  eager: true,
});

describe("artOf", () => {
  it("has the icon each built-in recipe names", () => {
    const named = Object.values(shipped).map((yaml) => recipeProfileOf(yaml).icon);
    // Found at all: an empty glob would pass the check below with nothing in it.
    expect(named.length).toBeGreaterThan(0);
    expect(RECIPE_ICONS.map((each) => each.id)).toEqual(expect.arrayContaining(named));
  });

  it("shows the icon named over the guess, and the guess for a name it does not have", () => {
    const recipe = { slug: "postgres", name: "Postgres" };
    expect(artOf("terraria", recipe)).toMatchObject({ id: "terraria" });
    expect(artOf("from-a-newer-panel", recipe)).toEqual(suggestedArt(recipe));
    expect(artOf(null, recipe)).toEqual(suggestedArt(recipe));
  });
});
