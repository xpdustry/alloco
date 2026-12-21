import { paths, type Route } from "./router.ts";

/** The places the phone's dock switches between, and what belongs under each. */
type Root = "fleet" | "activity" | "recipes" | "settings";

/** Where a screen's back button goes. `label` names it: "Back to Fleet". */
export interface Up {
  readonly to: string;
  readonly label: string;
}

interface RouteMeta {
  /** How far down the stack the screen sits. Going deeper slides one way, coming back the other. */
  readonly depth: 0 | 1 | 2;
  /** The dock destination this screen is, or `null` when it is not one. */
  readonly root: Root | null;
  /** The screen above, as far as the address tells. A server names its project once it has loaded. */
  readonly parent: Up | null;
}

type RouteOf = { readonly [R in Route as R["page"]]: R };

const top = (root: Root | null): RouteMeta => ({ depth: 0, root, parent: null });
/** A settings page. Its parent is the settings screen, once there is one to go up to. */
const setting: RouteMeta = { depth: 1, root: null, parent: null };
const under = (depth: 1 | 2, to: string, label: string): RouteMeta => ({
  depth,
  root: null,
  parent: { to, label },
});

const ROUTES: { readonly [P in keyof RouteOf]: (route: RouteOf[P]) => RouteMeta } = {
  root: () => top("fleet"),
  home: () => top("fleet"),
  history: () => top("activity"),
  recipes: () => top("recipes"),
  project: (route) => under(1, paths.home(route.org), "Fleet"),
  "new-server": (route) => under(2, paths.project(route.org, route.project), "project"),
  server: (route) => under(2, paths.home(route.org), "Fleet"),
  org: (route) =>
    route.role === null ? setting : under(2, paths.org(route.org, "members"), "members"),
  shared: () => setting,
  orgs: () => setting,
  account: () => setting,
  node: () => setting,
  token: () => under(2, paths.account, "account"),
  connect: () => under(2, paths.account, "account"),
  recipe: () => under(1, paths.recipes, "recipes"),
  "new-recipe": () => under(1, paths.recipes, "recipes"),
  bootstrap: () => top(null),
  invite: () => top(null),
  "not-found": () => top(null),
};

const lookUp = <P extends keyof RouteOf>(page: P, route: RouteOf[P]) => ROUTES[page](route);

/** What the shell knows about a screen from its address alone. */
export const metaOf = (route: Route): RouteMeta => lookUp(route.page, route);
