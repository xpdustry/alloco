/**
 * History API router. Addresses use /o/:code, /projects/:code and /servers/:code.
 * Screens and navigation targets use the expanded paths below, with the full IDs for API calls.
 *
 *   /                                     the first organisation's home
 *   /o/:org                               home
 *   /o/:org/projects[/:project[/:tab|/new]]  home redirect, one project and its tabs, its new-server wizard
 *   /o/:org/servers/:unit[/:tab]          one server
 *   /o/:org/history                       what happened in the organisation
 *   /o/:org/members[/:role]               the organisation's page: Members, one role's holders
 *   /o/:org/roles|budget|integrations|settings   …and its other tabs
 *   /o/:org/shared                        what it shares and what is shared with it
 *   /account                              the person's own page
 *   /account/tokens/:token[?add=…]        one of their tokens, or a link asking to extend it
 *   /account/connect                      where an agent's setup code is approved
 *   /orgs                                 every organisation the person sees
 *   /node[/:tab]                          the node's page: health, people, roles, logs, history
 *   /recipes                              the node's recipes
 *   /node/recipes/new[?from=…|copy=…]     a recipe not saved yet: empty, from a server or a copy
 *   /node/recipes/:recipe                 one recipe: its outline, YAML and every revision
 *   /bootstrap  /invite?code=…            ways in, shown signed out too
 */
import { useEffect, useState, useSyncExternalStore } from "react";

import { panelHref } from "./links.ts";

export const SERVER_TABS = [
  "overview",
  "console",
  "files",
  "backups",
  "variables",
  "volumes",
  "settings",
  "network",
  "access",
  "history",
] as const;
export type ServerTab = (typeof SERVER_TABS)[number];

export const PROJECT_TABS = [
  "servers",
  "builds",
  "volumes",
  "variables",
  "network",
  "access",
  "history",
] as const;
export type ProjectTab = (typeof PROJECT_TABS)[number];

export const NODE_TABS = ["health", "people", "roles", "system", "logs", "history"] as const;
export type NodeTab = (typeof NODE_TABS)[number];
export const NODE_TAB_LABELS: Readonly<Record<NodeTab, string>> = {
  health: "Health & gateway",
  people: "People",
  roles: "Roles",
  system: "System",
  logs: "Logs",
  history: "Activity",
};

export const ORG_TABS = ["members", "roles", "budget", "integrations", "settings"] as const;
export type OrgTab = (typeof ORG_TABS)[number];

export type Route =
  | { readonly page: "root" }
  | { readonly page: "home"; readonly org: string }
  | { readonly page: "history"; readonly org: string }
  | {
      readonly page: "project";
      readonly org: string;
      readonly project: string;
      readonly tab: ProjectTab;
    }
  | { readonly page: "new-server"; readonly org: string; readonly project: string }
  | {
      readonly page: "server";
      readonly org: string;
      readonly unit: string;
      readonly tab: ServerTab;
    }
  | {
      readonly page: "org";
      readonly org: string;
      readonly tab: OrgTab;
      readonly role: string | null;
    }
  | { readonly page: "shared"; readonly org: string }
  | { readonly page: "account" }
  | { readonly page: "token"; readonly token: string }
  | { readonly page: "connect" }
  | { readonly page: "orgs" }
  | { readonly page: "node"; readonly tab: NodeTab }
  | { readonly page: "recipes" }
  | { readonly page: "new-recipe" }
  | { readonly page: "recipe"; readonly recipe: string }
  | { readonly page: "bootstrap" }
  | { readonly page: "invite" }
  | { readonly page: "not-found" };

const TABS: ReadonlySet<string> = new Set(SERVER_TABS);
const isServerTab = (value: string | undefined): value is ServerTab =>
  value !== undefined && TABS.has(value);

const serverTabOf = (tab: string | undefined): ServerTab => (isServerTab(tab) ? tab : "overview");

const PROJECT_TAB_SET: ReadonlySet<string> = new Set(PROJECT_TABS);
const isProjectTab = (value: string): value is ProjectTab => PROJECT_TAB_SET.has(value);

const NODE_TAB_SET: ReadonlySet<string> = new Set(NODE_TABS);
const isNodeTab = (value: string): value is NodeTab => NODE_TAB_SET.has(value);

const NOT_FOUND: Route = { page: "not-found" };

const parseProjects = (
  org: string,
  project: string | undefined,
  extra: string | undefined,
): Route => {
  if (project === undefined) return { page: "home", org };
  if (extra === "new") return { page: "new-server", org, project };
  if (extra === undefined) return { page: "project", org, project, tab: "servers" };
  return isProjectTab(extra) ? { page: "project", org, project, tab: extra } : NOT_FOUND;
};

type Parts = ReadonlyArray<string | undefined>;

const parseServer = (org: string, unit: string | undefined, tab: string | undefined): Route =>
  unit === undefined ? NOT_FOUND : { page: "server", org, unit, tab: serverTabOf(tab) };

const parseMembers = (org: string, role: string | undefined, extra: string | undefined): Route =>
  extra === undefined ? { page: "org", org, tab: "members", role: role ?? null } : NOT_FOUND;

const parseShared = (org: string, id: string | undefined): Route =>
  id === undefined ? { page: "shared", org } : NOT_FOUND;

const orgTab =
  (tab: OrgTab) =>
  (org: string, id: string | undefined): Route =>
    id === undefined ? { page: "org", org, tab, role: null } : NOT_FOUND;

const SECTIONS = new Map<
  string,
  (org: string, id: string | undefined, extra: string | undefined) => Route
>([
  ["", (org, id) => (id === undefined ? { page: "home", org } : NOT_FOUND)],
  ["projects", parseProjects],
  ["history", (org, id) => (id === undefined ? { page: "history", org } : NOT_FOUND)],
  ["servers", parseServer],
  ["members", parseMembers],
  ["shared", parseShared],
  ...ORG_TABS.filter((tab) => tab !== "members").map((tab) => [tab, orgTab(tab)] as const),
]);

const parseOrg = ([org, section, id, extra]: Parts): Route => {
  const parse = SECTIONS.get(section ?? "");
  return org === undefined || parse === undefined ? NOT_FOUND : parse(org, id, extra);
};

const alone = (route: Route) => (parts: Parts) => (parts.length === 0 ? route : NOT_FOUND);

const parseRecipes = ([recipe, ...extra]: Parts): Route => {
  if (recipe === undefined) return { page: "recipes" };
  if (extra.length > 0) return NOT_FOUND;
  return recipe === "new" ? { page: "new-recipe" } : { page: "recipe", recipe };
};

const parseNode = ([tab = "health", ...extra]: Parts): Route => {
  if (tab === "recipes") return parseRecipes(extra);
  return isNodeTab(tab) && extra.length === 0 ? { page: "node", tab } : NOT_FOUND;
};

const parseAccount = ([section, token, ...extra]: Parts): Route => {
  if (section === undefined) return { page: "account" };
  if (section === "connect" && token === undefined) return { page: "connect" };
  return section === "tokens" && token !== undefined && extra.length === 0
    ? { page: "token", token }
    : NOT_FOUND;
};

const PAGES = new Map<string, (rest: Parts) => Route>([
  ["", alone({ page: "root" })],
  ["o", parseOrg],
  ["account", parseAccount],
  ["orgs", alone({ page: "orgs" })],
  ["node", parseNode],
  ["recipes", alone({ page: "recipes" })],
  ["bootstrap", alone({ page: "bootstrap" })],
  ["invite", alone({ page: "invite" })],
]);

const decodeSegment = (part: string) => {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
};

export const parseRoute = (pathname: string): Route => {
  const parts = pathname
    .split("/")
    .filter((part) => part !== "")
    .map(decodeSegment);
  if (parts.includes(undefined)) return NOT_FOUND;
  const [first, ...rest] = parts;
  return (PAGES.get(first ?? "") ?? (() => NOT_FOUND))(rest);
};

const segment = encodeURIComponent;

export const paths = {
  home: (org: string) => `/o/${segment(org)}`,
  history: (org: string) => `/o/${segment(org)}/history`,
  project: (org: string, project: string, tab: ProjectTab = "servers") =>
    `/o/${segment(org)}/projects/${segment(project)}${tab === "servers" ? "" : `/${tab}`}`,
  newServer: (org: string, project: string) =>
    `/o/${segment(org)}/projects/${segment(project)}/new`,
  server: (org: string, unit: string, tab: ServerTab = "overview") =>
    `/o/${segment(org)}/servers/${segment(unit)}${tab === "overview" ? "" : `/${tab}`}`,
  org: (org: string, tab: OrgTab, role: string | null = null) =>
    `/o/${segment(org)}/${tab}${role === null ? "" : `/${segment(role)}`}`,
  shared: (org: string) => `/o/${segment(org)}/shared`,
  account: "/account",
  token: (token: string) => `/account/tokens/${segment(token)}`,
  connect: "/account/connect",
  orgs: "/orgs",
  node: (tab: NodeTab = "health") => (tab === "health" ? "/node" : `/node/${tab}`),
  recipes: "/recipes",
  recipe: (recipe: string) => `/node/recipes/${segment(recipe)}`,
  /** A new recipe: empty, drafted from a server, or a copy of another recipe. */
  newRecipe: (from: { readonly unit: string } | { readonly copy: string } | null = null) =>
    from === null
      ? "/node/recipes/new"
      : "unit" in from
        ? `/node/recipes/new?from=${segment(from.unit)}`
        : `/node/recipes/new?copy=${segment(from.copy)}`,
  bootstrap: "/bootstrap",
  signIn: "/",
};

/** Where a membership lands: its organisation, or its project or server once their organisation is known. */
export const homeOf = (scope: string, org: string | null = null) => {
  const at = scope.indexOf(":");
  const kind = scope.slice(0, at);
  const id = scope.slice(at + 1);
  if (kind === "org") return paths.home(id);
  if (org === null) return "/";
  if (kind === "project") return paths.project(org, id);
  return kind === "unit" ? paths.server(org, id) : paths.home(org);
};

type Proceed = () => void;

interface NavigateOptions {
  readonly replace?: boolean;
  /**
   * Skips the leave prompt and drops any navigation it holds, for a page whose subject is gone, such
   * as after deleting it.
   */
  readonly unguarded?: boolean;
}
type Blocker = (proceed: Proceed) => void;

interface HistoryEntry {
  readonly idx: number;
  readonly path?: string;
}

export interface RouterHost {
  readonly location: {
    readonly pathname: string;
    readonly search: string;
    readonly hash: string;
  };
  readonly history: {
    readonly state: unknown;
    replaceState: (data: unknown, unused: string, url?: string | URL | null) => void;
    pushState: (data: unknown, unused: string, url?: string | URL | null) => void;
    go: (delta?: number) => void;
  };
  addEventListener: (type: "popstate", listener: () => void) => void;
}

const indexOf = (state: unknown): number | null => {
  if (typeof state !== "object" || state === null || !("idx" in state)) return null;
  const { idx } = state;
  return typeof idx === "number" && Number.isInteger(idx) ? idx : null;
};

/** Keep the full path in this history entry so following links and Back/Forward need no lookup. */
const locationOf = ({ location: { pathname, search }, history: { state } }: RouterHost) => {
  const path = typeof state === "object" && state !== null && "path" in state ? state.path : null;
  return (typeof path === "string" && panelHref(path) === pathname ? path : pathname) + search;
};

export const pathOf = (location: string) => {
  const query = location.indexOf("?");
  return query === -1 ? location : location.slice(0, query);
};

export const searchOf = (location: string) => {
  const query = location.indexOf("?");
  return query === -1 ? "" : location.slice(query);
};

export const createHistoryRouter = (host: RouterHost) => {
  const listeners = new Set<() => void>();
  let blocker: Blocker | null = null;
  let currentLocation = locationOf(host);
  let currentIdx = 0;
  let initialized = false;
  let bouncing = false;
  let replayAfterBounce: Proceed | null = null;
  /** Counts unguarded navigations: each voids whatever the guard held before it. */
  let voided = 0;

  const readLocation = () => locationOf(host);
  const readHref = () => `${host.location.pathname}${host.location.search}${host.location.hash}`;
  const notifyAll = () => {
    for (const notify of listeners) notify();
  };

  const write = (to: string, replace: boolean) => {
    const url = panelHref(to);
    const entry: HistoryEntry =
      url === to ? { idx: currentIdx } : { idx: currentIdx, path: to.split(/[?#]/u, 1)[0] ?? "" };
    if (replace) host.history.replaceState(entry, "", url);
    else host.history.pushState(entry, "", url);
  };

  const go = (to: string, options: { readonly replace?: boolean } = {}) => {
    ensureInitialized();
    if (to === currentLocation && to === readLocation()) return;
    if (options.replace !== true) currentIdx += 1;
    write(to, options.replace === true);
    currentLocation = readLocation();
    notifyAll();
  };

  const hold = (activeBlocker: Blocker, proceed: Proceed) => {
    const since = voided;
    activeBlocker(() => {
      if (since === voided) proceed();
    });
  };

  const holdPop = (nextIdx: number | null, activeBlocker: Blocker) => {
    const delta = nextIdx === null ? 0 : nextIdx - currentIdx;
    if (delta === 0) {
      const targetHref = readHref();
      write(currentLocation, false);
      hold(activeBlocker, () => go(targetHref));
      return;
    }
    bouncing = true;
    host.history.go(-delta);
    hold(activeBlocker, () => {
      const replay = () => host.history.go(delta);
      if (bouncing) replayAfterBounce = replay;
      else replay();
    });
  };

  const onPopState = () => {
    if (bouncing) {
      bouncing = false;
      const replay = replayAfterBounce;
      replayAfterBounce = null;
      replay?.();
      return;
    }
    const nextLocation = readLocation();
    const nextIdx = indexOf(host.history.state);
    if (nextLocation === currentLocation) {
      if (nextIdx !== null) currentIdx = nextIdx;
      return;
    }
    if (blocker !== null) {
      holdPop(nextIdx, blocker);
      return;
    }
    if (nextIdx !== null) currentIdx = nextIdx;
    currentLocation = readLocation();
    notifyAll();
  };

  const ensureInitialized = () => {
    if (initialized) return;
    initialized = true;
    currentLocation = readLocation();
    const existing = indexOf(host.history.state);
    currentIdx = existing ?? 0;
    const href = readHref();
    if (existing === null || panelHref(href) !== href) write(href, true);
    currentLocation = readLocation();
    host.addEventListener("popstate", onPopState);
  };

  const guarded = (proceed: Proceed) => (blocker === null ? proceed() : hold(blocker, proceed));

  return {
    subscribe: (listener: () => void) => {
      ensureInitialized();
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => {
      ensureInitialized();
      return currentLocation;
    },
    guarded,
    navigate: (to: string, options: NavigateOptions = {}) => {
      if (options.unguarded !== true) return guarded(() => go(to, options));
      voided += 1;
      replayAfterBounce = null;
      go(to, options);
    },
    /** Reflect a view within the mounted page. The draft stays mounted, so no leave prompt. */
    replaceView: (name: string, value: string | null) => {
      ensureInitialized();
      const query = new URLSearchParams(searchOf(currentLocation));
      if (value === null) query.delete(name);
      else query.set(name, value);
      go(pathOf(currentLocation) + (query.size ? `?${query}` : "") + host.location.hash, {
        replace: true,
      });
    },
    /** Complete a pasted link in place, only if the browser is still on that address. */
    resolve: (source: string, expanded: string) => {
      if (source !== host.location.pathname || source !== pathOf(currentLocation)) return;
      go(expanded + host.location.search + host.location.hash, { replace: true });
    },
    setBlocker: (next: Blocker | null) => {
      blocker = next;
    },
    /** Strips the URL #fragment while preserving path, query, and history index (manual fragment edits push a stateless entry). */
    dropHash: () => {
      ensureInitialized();
      const { state } = host.history;
      currentIdx = indexOf(state) ?? currentIdx + 1;
      const kept = typeof state === "object" && state !== null ? state : {};
      host.history.replaceState(
        { ...kept, idx: currentIdx } satisfies HistoryEntry,
        "",
        `${host.location.pathname}${host.location.search}`,
      );
    },
  };
};

const browser = typeof globalThis.history === "undefined" ? null : createHistoryRouter(globalThis);

export const guarded = (proceed: Proceed) =>
  browser === null ? proceed() : browser.guarded(proceed);

const warnBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();

/** Blocks in-app navigation, browser Back/Forward, guarded callbacks, and beforeunload while active. */
export const useLeaveGuard = (active: boolean) => {
  const [pending, setPending] = useState<{ readonly proceed: Proceed } | null>(null);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- registers the page-wide leave guard and the browser's beforeunload prompt while work is unsaved.
  useEffect(() => {
    if (!active || browser === null) return;
    browser.setBlocker((proceed) => setPending({ proceed }));
    globalThis.addEventListener("beforeunload", warnBeforeUnload);
    return () => {
      browser.setBlocker(null);
      globalThis.removeEventListener("beforeunload", warnBeforeUnload);
    };
  }, [active]);
  return {
    asking: active && pending !== null,
    /** A navigation is held, even once nothing is left to guard: discard lets it go on. */
    waiting: pending !== null,
    keep: () => setPending(null),
    discard: () => {
      const next = pending?.proceed;
      browser?.setBlocker(null);
      setPending(null);
      next?.();
    },
    release: () => browser?.setBlocker(null),
  };
};

export const dropHash = () => browser?.dropHash();

export const navigate = (to: string, options: NavigateOptions = {}) =>
  browser?.navigate(to, options);

export const replaceView = (name: string, value: string | null) =>
  browser?.replaceView(name, value);

export const resolvePath = (source: string, expanded: string) => browser?.resolve(source, expanded);

/** Checks whether the current path still references id so late delete responses do not navigate away from a new page. */
export const showing = (id: string) => browser?.getSnapshot().includes(id) ?? false;

const subscribeBrowser = (listener: () => void) =>
  browser === null ? () => {} : browser.subscribe(listener);

const snapshotBrowser = () => (browser === null ? "/" : browser.getSnapshot());

const useRouteLocation = (): string => useSyncExternalStore(subscribeBrowser, snapshotBrowser);

export const useRoutePath = (): string => pathOf(useRouteLocation());

export const useRoute = (): Route => parseRoute(useRoutePath());

export const useRouteSearch = (): string => searchOf(useRouteLocation());

export const useSearchParam = (name: string): string | null =>
  new URLSearchParams(searchOf(useRouteLocation())).get(name);
