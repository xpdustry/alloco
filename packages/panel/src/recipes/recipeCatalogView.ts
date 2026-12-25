import type { Catalog } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { revisionFacts } from "./recipeFacts.ts";

const RecipeCategory = Schema.Literals(["game", "database", "web", "auth", "tooling"]);
export type RecipeCategory = typeof RecipeCategory.Type;

export const RecipeFilter = Schema.Literals(["all", ...RecipeCategory.literals]);
export type RecipeFilter = typeof RecipeFilter.Type;

export const RECIPE_FILTERS: ReadonlyArray<{
  readonly value: RecipeFilter;
  readonly label: string;
}> = [
  { value: "all", label: "All kinds" },
  { value: "game", label: "Games" },
  { value: "database", label: "Databases" },
  { value: "web", label: "Web" },
  { value: "auth", label: "Auth" },
  { value: "tooling", label: "Tooling" },
];

const WORDS: ReadonlyArray<readonly [RecipeCategory, ReadonlyArray<string>]> = [
  [
    "database",
    [
      "postgres",
      "postgresql",
      "mongodb",
      "mysql",
      "mariadb",
      "mongo",
      "redis",
      "valkey",
      "keydb",
      "clickhouse",
      "cockroach",
      "database",
      "sql",
    ],
  ],
  ["auth", ["keycloak", "authentik", "authelia", "zitadel", "oidc", "sso", "auth", "ldap"]],
  [
    "tooling",
    ["kuma", "uptime", "grafana", "prometheus", "loki", "gitea", "forgejo", "runner", "monitor"],
  ],
  ["web", ["website", "web", "site", "caddy", "nginx", "wordpress", "ghost", "static", "blog"]],
];

type Named = Pick<Catalog.Recipe, "slug" | "name">;

export const recipeTerms = ({ slug, name }: Named): ReadonlySet<string> =>
  new Set(`${slug} ${name}`.toLowerCase().split(/[^a-z0-9]+/u));

export const recipeCategory = (recipe: Named): RecipeCategory => {
  const terms = recipeTerms(recipe);
  return WORDS.find(([, words]) => words.some((word) => terms.has(word)))?.[0] ?? "game";
};

export const filterRecipes = (
  recipes: ReadonlyArray<Catalog.Recipe>,
  search: string,
  filter: RecipeFilter = "all",
) => {
  const needle = search.trim().toLowerCase();
  return recipes.filter((recipe) => {
    if (filter !== "all" && recipeCategory(recipe) !== filter) return false;
    if (needle === "") return true;
    const facts = revisionFacts(recipe.latestRevision);
    return [recipe.name, recipe.slug, facts?.description, facts?.version, facts?.image].some(
      (text) => text?.toLowerCase().includes(needle) === true,
    );
  });
};
