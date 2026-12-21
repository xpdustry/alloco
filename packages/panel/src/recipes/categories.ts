import type { Schemas } from "../api/client.ts";
import { matchesRecipe } from "./catalogue.ts";

export type Category = "game" | "database" | "web" | "auth" | "tooling";
export type Filter = Category | "all";

export const FILTERS: ReadonlyArray<{ readonly value: Filter; readonly label: string }> = [
  { value: "all", label: "All kinds" },
  { value: "game", label: "Games" },
  { value: "database", label: "Databases" },
  { value: "web", label: "Web" },
  { value: "auth", label: "Auth" },
  { value: "tooling", label: "Tooling" },
];

/** Words in a recipe's slug or name that place it; checked in this order, game when none match. */
const WORDS: ReadonlyArray<readonly [Category, ReadonlyArray<string>]> = [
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

export const recipeTerms = (recipe: Pick<Schemas["Recipe"], "slug" | "name">) =>
  new Set(`${recipe.slug} ${recipe.name}`.toLowerCase().split(/[^a-z0-9]+/u));

/** Recipe has no category field: one is read from its slug and name, game unless they say else. */
export const categoryOf = (recipe: { readonly slug: string; readonly name: string }): Category => {
  const terms = recipeTerms(recipe);
  return WORDS.find(([, words]) => words.some((word) => terms.has(word)))?.[0] ?? "game";
};

export const filterRecipes = (
  recipes: ReadonlyArray<Schemas["Recipe"]>,
  query: string,
  filter: Filter,
) =>
  recipes.filter(
    (recipe) => (filter === "all" || categoryOf(recipe) === filter) && matchesRecipe(recipe, query),
  );
