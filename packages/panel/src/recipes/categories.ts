import type { BadgeTone } from "../ui/Badge.tsx";

export type Category = "game" | "database" | "web" | "auth" | "tooling";
export type Filter = Category | "all";

export const FILTERS: ReadonlyArray<{ readonly value: Filter; readonly label: string }> = [
  { value: "all", label: "All" },
  { value: "game", label: "Game" },
  { value: "database", label: "Database" },
  { value: "web", label: "Web" },
  { value: "auth", label: "Auth" },
  { value: "tooling", label: "Tooling" },
];

export const CATEGORY_LABELS: Readonly<Record<Category, string>> = {
  game: "Game",
  database: "Database",
  web: "Web",
  auth: "Auth",
  tooling: "Tooling",
};

export const CATEGORY_TONES: Readonly<Record<Category, BadgeTone>> = {
  game: "game",
  database: "database",
  web: "web",
  auth: "service",
  tooling: "service",
};

/** Words in a recipe's slug or name that place it; checked in this order, game when none match. */
const WORDS: ReadonlyArray<readonly [Category, ReadonlyArray<string>]> = [
  [
    "database",
    [
      "postgres",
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
  [
    "web",
    ["website", "web", "site", "caddy", "nginx", "wordpress", "ghost", "static", "blog", "node"],
  ],
];

/** Recipe has no category field: one is read from its slug and name, game unless they say else. */
export const categoryOf = (recipe: { readonly slug: string; readonly name: string }): Category => {
  const text = `${recipe.slug} ${recipe.name}`.toLowerCase();
  return WORDS.find(([, words]) => words.some((word) => text.includes(word)))?.[0] ?? "game";
};

/** Recipes in `filter` whose name or slug holds `query`, case aside. */
export const filterRecipes = <R extends { readonly slug: string; readonly name: string }>(
  recipes: ReadonlyArray<R>,
  query: string,
  filter: Filter,
): ReadonlyArray<R> => {
  const needle = query.trim().toLowerCase();
  return recipes.filter(
    (recipe) =>
      (filter === "all" || categoryOf(recipe) === filter) &&
      (needle === "" ||
        recipe.name.toLowerCase().includes(needle) ||
        recipe.slug.toLowerCase().includes(needle)),
  );
};
