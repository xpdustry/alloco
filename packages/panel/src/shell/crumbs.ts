import type { Access, Catalog, Ids } from "@alloco/contract";

import { paths, Route } from "../navigation/routes.ts";
import { SCOPES, settingsPlace } from "./settingsPages.ts";

export interface Crumb {
  readonly label: string;
  readonly to?: string;
}

/** The names of what is on screen, as far as they are known. */
export interface Names {
  readonly project: Pick<Catalog.Project, "id" | "name"> | null;
  readonly unit: string | null;
  readonly recipe: string | null;
  readonly token: string | null;
}

const LABELS: { readonly [Tag in Route["_tag"]]: string } = {
  Fleet: "Fleet",
  Feed: "Activity",
  Project: "Projects",
  NewServer: "New server",
  Server: "Servers",
  Organisation: "Organisation",
  Organisations: "Organisations",
  Settings: "Settings",
  Account: "Account",
  AgentToken: "Account",
  AgentPairing: "Connect an agent",
  Node: "Node",
  Recipes: "Recipes",
  NewRecipe: "New recipe",
  Recipe: "Recipe",
  NodeSetup: "Setup",
  AcceptInvite: "Invite",
  ShortLink: "Loading",
  NotFound: "Not found",
};

const FEEDS = {
  history: "Activity",
  operations: "Operations",
  alerts: "Notifications",
  backups: "Backups",
} as const;

const inProject = (
  { project }: Names,
  orgId: Ids.OrgId | null,
  below: ReadonlyArray<Crumb>,
): ReadonlyArray<Crumb> =>
  project === null
    ? below
    : [
        below.length === 0
          ? { label: project.name }
          : { label: project.name, to: paths.project(project.id, "servers", orgId) },
        ...below,
      ];

/** The way down to the screen on show, without the organisation. */
export const crumbsOf = (
  route: Route,
  me: Pick<typeof Access.Me.Type, "node">,
  names: Names,
): ReadonlyArray<Crumb> => {
  const place = settingsPlace(route, me);
  if (place !== null) {
    const above = [{ label: "Settings" }, { label: SCOPES[place.scope].label }];
    return route._tag === "AgentToken"
      ? [
          ...above,
          { label: place.label, to: paths.account },
          { label: names.token ?? "Agent token" },
        ]
      : [...above, { label: place.label }];
  }
  if (route._tag === "Project") return inProject(names, route.orgId, []);
  if (route._tag === "NewServer") return inProject(names, route.orgId, [{ label: "New server" }]);
  if (route._tag === "Server")
    return names.unit === null ? [] : inProject(names, route.orgId, [{ label: names.unit }]);
  if (route._tag === "Feed") return [{ label: FEEDS[route.feed] }];
  if (route._tag === "NewRecipe")
    return [{ label: "Recipes", to: paths.recipes }, { label: "New recipe" }];
  if (route._tag === "Recipe" && names.recipe !== null)
    return [{ label: "Recipes", to: paths.recipes }, { label: names.recipe }];
  return [];
};

/** What the browser's tab says. */
export const titleOf = (
  route: Route,
  me: Pick<typeof Access.Me.Type, "node">,
  crumbs: ReadonlyArray<Crumb>,
) => {
  const label = crumbs.at(-1)?.label ?? LABELS[route._tag];
  const place = settingsPlace(route, me);
  return `${place === null ? label : `${label} - ${SCOPES[place.scope].label}`} - Alloco`;
};

export const labelOf = (route: Route) => LABELS[route._tag];
