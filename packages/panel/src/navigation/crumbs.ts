import { useQuery } from "@tanstack/react-query";

import { tokensQuery } from "../api/auth.ts";
import { projectQuery, unitQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { recipeQuery } from "../api/orgAdmin.ts";
import { nodeTabFor, useMe } from "./me.ts";
import { paths, type Route } from "./router.ts";
import { inSettings, settingsCrumbs } from "./SettingsNav.tsx";

export interface Crumb {
  readonly label: string;
  readonly to?: string;
}

const projectOfRoute = (route: Route) =>
  route.page === "project" || route.page === "new-server" ? route.project : undefined;

const useUnit = (route: Route) => {
  const id = route.page === "server" ? route.unit : "";
  return useQuery({ ...unitQuery(id), enabled: id !== "" }).data?.unit;
};

const useProject = (id: string | undefined) =>
  useQuery({ ...projectQuery(id ?? ""), enabled: id !== undefined }).data?.project;

const useRecipe = (route: Route) => {
  const id = route.page === "recipe" ? route.recipe : "";
  return useQuery({ ...recipeQuery(id), enabled: id !== "" }).data?.recipe;
};

const recipeCrumbs = (
  recipe: Pick<Schemas["Recipe"], "name"> | undefined,
): ReadonlyArray<Crumb> => [
  { label: "Recipes", to: paths.recipes },
  ...(recipe === undefined ? [] : [{ label: recipe.name }]),
];

const placeCrumbs = (
  route: Route,
  project: Pick<Schemas["Project"], "id" | "name"> | undefined,
  unit: Pick<Schemas["Unit"], "name"> | undefined,
): ReadonlyArray<Crumb> => {
  if (!("org" in route) || project === undefined) return [];
  if (route.page === "project") return [{ label: project.name }];
  const inProject = { label: project.name, to: paths.project(route.org, project.id) };
  if (route.page === "new-server") return [inProject, { label: "New server" }];
  return [inProject, ...(unit === undefined ? [] : [{ label: unit.name }])];
};

const useTokenName = (route: Route) => {
  const id = route.page === "token" ? route.token : "";
  return useQuery({ ...tokensQuery, enabled: id !== "" }).data?.tokens.find(
    (token) => token.id === id,
  )?.name;
};

export const usePlaceCrumbs = (route: Route): ReadonlyArray<Crumb> => {
  const token = useTokenName(route);
  const unit = useUnit(route);
  const project = useProject(projectOfRoute(route) ?? unit?.projectId);
  const recipe = useRecipe(route);
  const me = useMe();
  if (route.page === "node") {
    const shown = nodeTabFor(me, route.tab);
    return shown === undefined ? [] : settingsCrumbs({ ...route, tab: shown }, token);
  }
  if (inSettings(route)) return settingsCrumbs(route, token);
  if (route.page === "new-recipe") return [...recipeCrumbs(undefined), { label: "New recipe" }];
  return route.page === "recipe" ? recipeCrumbs(recipe) : placeCrumbs(route, project, unit);
};
