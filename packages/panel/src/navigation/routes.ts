import { paths, type Route } from "./router.ts";

/** The places the phone's dock switches between. Every screen belongs under one of them. */
export type Root = "fleet" | "activity" | "recipes" | "settings";

/** Where a screen's back button goes. `label` names it: "Back to Fleet". */
export interface Up {
  readonly to: string;
  readonly label: string;
}

interface RouteMeta {
  /** How far down the stack the screen sits. Going deeper slides one way, coming back the other. */
  readonly depth: 0 | 1 | 2;
  /** The dock destination this screen is or belongs under, or `null` when it is under none. */
  readonly root: Root | null;
  /** The screen above, as far as the address tells. A server names its project once it has loaded. */
  readonly parent: Up | null;
}

type RouteOf = { readonly [R in Route as R["page"]]: R };

const top = (root: Root | null): RouteMeta => ({ depth: 0, root, parent: null });
const under = (depth: 1 | 2, root: Root, to: string, label: string): RouteMeta => ({
  depth,
  root,
  parent: { to, label },
});
const setting = under(1, "settings", paths.settings, "Settings");

const ROUTES: { readonly [P in keyof RouteOf]: (route: RouteOf[P]) => RouteMeta } = {
  root: () => top("fleet"),
  home: () => top("fleet"),
  history: () => top("activity"),
  recipes: () => top("recipes"),
  settings: () => top("settings"),
  project: (route) => under(1, "fleet", paths.home(route.org), "Fleet"),
  "new-server": (route) => under(2, "fleet", paths.project(route.org, route.project), "project"),
  server: (route) => under(2, "fleet", paths.home(route.org), "Fleet"),
  org: (route) =>
    route.role === null
      ? setting
      : under(2, "settings", paths.org(route.org, route.tab), route.tab),
  shared: () => setting,
  orgs: () => setting,
  account: () => setting,
  node: (route) =>
    route.role === null ? setting : under(2, "settings", paths.node("roles"), "roles"),
  token: () => under(2, "settings", paths.account, "account"),
  connect: () => under(2, "settings", paths.account, "account"),
  recipe: () => under(1, "recipes", paths.recipes, "recipes"),
  "new-recipe": () => under(1, "recipes", paths.recipes, "recipes"),
  bootstrap: () => top(null),
  invite: () => top(null),
  "not-found": () => top(null),
};

const lookUp = <P extends keyof RouteOf>(page: P, route: RouteOf[P]) => ROUTES[page](route);

/** What the shell knows about a screen from its address alone. */
export const metaOf = (route: Route): RouteMeta => lookUp(route.page, route);
