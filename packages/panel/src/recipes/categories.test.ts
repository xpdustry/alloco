import { describe, expect, it } from "vitest";

import { categoryOf, filterRecipes } from "./categories.ts";

const recipe = (slug: string, name: string) => ({ slug, name });

const CATALOG = [
  recipe("mindustry", "Mindustry"),
  recipe("paper", "Paper"),
  recipe("postgres", "PostgreSQL"),
  recipe("valkey", "Valkey"),
  recipe("static-site", "Static site"),
  recipe("keycloak", "Keycloak"),
  recipe("uptime-kuma", "Uptime Kuma"),
];

describe("categoryOf", () => {
  it("reads a category from the slug or the name", () => {
    expect(CATALOG.map(categoryOf)).toEqual([
      "game",
      "game",
      "database",
      "database",
      "web",
      "auth",
      "tooling",
    ]);
  });

  it("falls back to game, since recipes make game servers", () => {
    expect(categoryOf(recipe("factorio", "Factorio headless"))).toBe("game");
  });
});

describe("filterRecipes", () => {
  it("shows every recipe under All with no search", () => {
    expect(filterRecipes(CATALOG, "", "all")).toHaveLength(CATALOG.length);
  });

  it("keeps a category's recipes", () => {
    expect(filterRecipes(CATALOG, "", "database").map((each) => each.slug)).toEqual([
      "postgres",
      "valkey",
    ]);
  });

  it("searches names and slugs, case aside, within the category", () => {
    expect(filterRecipes(CATALOG, " KUMA ", "all").map((each) => each.slug)).toEqual([
      "uptime-kuma",
    ]);
    expect(filterRecipes(CATALOG, "paper", "database")).toEqual([]);
  });
});
