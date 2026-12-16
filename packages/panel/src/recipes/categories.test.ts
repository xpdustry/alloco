import { describe, expect, it } from "vitest";

import { categoryOf, filterRecipes } from "./categories.ts";

const recipe = (slug: string, name: string, yaml = "") => ({
  id: slug,
  slug,
  name,
  createdAt: "",
  revision: 1,
  shareGroups: [],
  builtIn: false,
  latestRevision: { number: 1, id: "rev", hash: "", recipeId: slug, createdAt: "", yaml },
});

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
    expect(categoryOf(recipe("claj", "CLaJ Node"))).toBe("game");
    expect(categoryOf(recipe("webbed", "Webbed"))).toBe("game");
    expect(categoryOf(recipe("factorio", "Factorio headless"))).toBe("game");
  });
});

describe("filterRecipes", () => {
  it("shows every recipe under All with no search", () => {
    expect(filterRecipes(CATALOG, "", "all")).toHaveLength(CATALOG.length);
  });

  it("finds variants by game without scanning shell scripts or default values", () => {
    const paper = recipe(
      "paper",
      "Paper",
      "description: Minecraft Java Edition\ninstall: [{shell: {script: echo hidden}}]\nvariables: {TOKEN: {secret: true, default: hidden}}",
    );
    expect(filterRecipes([paper], "MINECRAFT", "all")).toEqual([paper]);
    expect(filterRecipes([paper], "hidden", "all")).toEqual([]);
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
