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
 *   /o/:org/roles[/:role]                 its roles, one of them open
 *   /o/:org/budget|integrations|settings  …and its other tabs
 *   /o/:org/shared                        what it shares and what is shared with it
 *   /account                              the person's own page
 *   /account/tokens/:token[?add=…]        one of their tokens, or a link asking to extend it
 *   /account/connect                      where an agent's setup code is approved
 *   /settings                             a phone's list of every setting; the desktop goes on to the first
 *   /orgs                                 every organisation the person sees
 *   /node[/:tab]                          the node's page: health, people, roles, logs, history
 *   /node/roles/:role                     one of the node's roles open
 *   /recipes                              the node's recipes
 *   /node/recipes/new[?from=…|copy=…]     a recipe not saved yet: empty, from a server or a copy
 *   /node/recipes/:recipe                 one recipe: its outline, YAML and every revision
 *   /bootstrap  /invite?code=…            ways in, shown signed out too
 */
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";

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
  | { readonly page: "settings" }
  | { readonly page: "orgs" }
  | { readonly page: "node"; readonly tab: NodeTab; readonly role: string | null }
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

/** A tab that names one role: Members narrowed to its holders, or Roles with it open. */
const withRole =
  (tab: "members" | "roles") =>
  (org: string, role: string | undefined, extra: string | undefined): Route =>
    extra === undefined ? { page: "org", org, tab, role: role ?? null } : NOT_FOUND;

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
  ["members", withRole("members")],
  ["roles", withRole("roles")],
  ["shared", parseShared],
  ...ORG_TABS.filter((tab) => tab !== "members" && tab !== "roles").map(
    (tab) => [tab, orgTab(tab)] as const,
  ),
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
  const [role, ...more] = extra;
  if (tab === "roles" && role !== undefined && more.length === 0) {
    return { page: "node", tab, role };
  }
  return isNodeTab(tab) && extra.length === 0 ? { page: "node", tab, role: null } : NOT_FOUND;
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
  ["settings", alone({ page: "settings" })],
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
  settings: "/settings",
  orgs: "/orgs",
  node: (tab: NodeTab = "health", role: string | null = null) =>
    role !== null ? `/node/${tab}/${segment(role)}` : tab === "health" ? "/node" : `/node/${tab}`,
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

/** Routes differing only by tab are one screen: its sections share a place in history. */
export const screenKey = (route: Route) =>
  Object.entries(route)
    .filter(([key]) => key !== "tab")
    .join("|");

/** Whether a location shows the screen `target` does. `/` is Fleet, of the organisation last visited. */
const sameScreen = (target: string) => {
  const wanted = parseRoute(pathOf(target));
  return (location: string) => {
    const route = parseRoute(pathOf(location));
    return (
      screenKey(route) === screenKey(wanted) || (wanted.page === "home" && route.page === "root")
    );
  };
};

/** Fleet, Activity, Recipes and Settings: the places the phone's dock switches between. */
const isRoot = (route: Route) =>
  route.page === "root" ||
  route.page === "home" ||
  route.page === "history" ||
  route.page === "recipes" ||
  route.page === "settings";

const isFleet = (route: Route) => route.page === "root" || route.page === "home";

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

/** How the current entry was reached: Back and Forward are a pop, and so is Up. */
type NavigationKind = "push" | "replace" | "pop";

/** How many in-app places beneath it an entry remembers. */
const TRAIL = 20;

/** How many times the router asks the browser to undo a step before it follows it instead. */
const RETURNS = 3;

interface HistoryEntry {
  readonly idx: number;
  /** Names the screen kept here, for the state it is left in. An index comes back with a new page load. */
  readonly id: string;
  readonly path?: string;
  /** The in-app locations beneath this entry, nearest last, so Up can pop to one of them. */
  readonly trail: ReadonlyArray<string>;
}

interface PopEvent {
  readonly hasUAVisualTransition?: boolean;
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
  addEventListener: (type: "popstate", listener: (event: PopEvent) => void) => void;
}

const trailOf = (state: unknown): ReadonlyArray<string> => {
  if (typeof state !== "object" || state === null || !("trail" in state)) return [];
  const { trail } = state;
  return Array.isArray(trail) ? trail.filter((place) => typeof place === "string") : [];
};

const newId = () => Math.random().toString(36).slice(2);

const idOf = (state: unknown) =>
  typeof state === "object" && state !== null && "id" in state && typeof state.id === "string"
    ? state.id
    : null;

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
  const leaving = new Set<(id: string) => void>();
  /** Overlays Back closes before it leaves the page, latest last. */
  const dismissers: Array<Proceed> = [];
  let blocker: Blocker | null = null;
  /** Places Back carries on past, to what is beneath them. */
  let passed: ((location: string) => boolean) | null = null;
  let currentLocation = locationOf(host);
  let currentIdx = 0;
  let currentId = newId();
  /** Where each entry seen by this page is now: one replaced since outdates the trails above it. */
  const places = new Map<number, string>();
  let currentTrail: ReadonlyArray<string> = [];
  let currentKind: NavigationKind = "push";
  /** Whether the browser already animated the step here, as Safari does for an edge swipe. */
  let animated = false;
  let initialized = false;
  /** While the browser returns from a step the page undid: what waits for it to be back here. */
  let returning: Array<Proceed> | null = null;
  let returns = 0;
  let recheck: ReturnType<typeof setTimeout> | undefined;
  /** Whether a pop this router asked for is on its way, so a double tap goes up once. */
  let popping = false;
  /** What takes the place of the entry that pop lands on. */
  let landing: string | null = null;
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
      url === to
        ? { idx: currentIdx, id: currentId, trail: currentTrail }
        : {
            idx: currentIdx,
            id: currentId,
            path: to.split(/[?#]/u, 1)[0] ?? "",
            trail: currentTrail,
          };
    if (replace) host.history.replaceState(entry, "", url);
    else host.history.pushState(entry, "", url);
  };

  const leave = () => {
    for (const listener of leaving) listener(currentId);
  };

  /**
   * Brings the browser back to this entry, then runs what waited. Other steps can be queued ahead
   * of ours, so it looks where the browser landed rather than trust the next pop to be its own.
   * If the browser will not come back, the page is put on top of wherever it stands.
   */
  const returnHere = () => {
    clearTimeout(recheck);
    const at = indexOf(host.history.state);
    if (at !== null && at !== currentIdx) {
      if (returns < RETURNS) {
        returning ??= [];
        returns += 1;
        recheck = setTimeout(returnHere, 1000);
        host.history.go(currentIdx - at);
        return;
      }
      // Forward of this entry, which stays below: the copy on top keeps a state of its own.
      if (at > currentIdx) currentId = newId();
      currentTrail = [...trailOf(host.history.state), readLocation()].slice(-TRAIL);
      currentIdx = at + 1;
      write(currentLocation, false);
      places.set(currentIdx, currentLocation);
    }
    const waited = returning ?? [];
    returning = null;
    returns = 0;
    for (const proceed of waited) proceed();
  };

  const whenHere = (proceed: Proceed) => {
    if (returning === null) proceed();
    else returning.push(proceed);
  };

  const goNow = (
    to: string,
    options: { readonly replace?: boolean; readonly kind?: NavigationKind },
  ) => {
    ensureInitialized();
    if (to === currentLocation && to === readLocation()) return;
    const replace = options.replace === true;
    leave();
    if (!replace || !sameScreen(to)(currentLocation)) currentId = newId();
    if (!replace) {
      currentTrail = [...currentTrail, currentLocation].slice(-TRAIL);
      currentIdx += 1;
    }
    currentKind = options.kind ?? (replace ? "replace" : "push");
    animated = false;
    write(to, replace);
    currentLocation = readLocation();
    places.set(currentIdx, currentLocation);
    notifyAll();
  };

  const go = (to: string, options: Parameters<typeof goNow>[1] = {}) =>
    whenHere(() => goNow(to, options));

  const hold = (activeBlocker: Blocker, proceed: Proceed) => {
    const since = voided;
    let held = true;
    activeBlocker(() => {
      if (!held || since !== voided) return;
      held = false;
      // What was let go can lie over something else unsaved, which gets its say too.
      if (blocker !== null && blocker !== activeBlocker) hold(blocker, proceed);
      else proceed();
    });
  };

  const popBy = (steps: number, land: string | null = null) => {
    if (popping) return;
    popping = true;
    landing = land;
    // A pop the browser drops must not hold up the next tap, nor claim a later one.
    setTimeout(() => {
      popping = false;
      landing = null;
    }, 1000);
    host.history.go(-steps);
  };

  /** Goes back to the nearest place beneath this one that `match` accepts. */
  const popTo = (match: (location: string) => boolean) => {
    ensureInitialized();
    const at = currentTrail.findLastIndex(match);
    if (at < 0) return false;
    popBy(currentTrail.length - at);
    return true;
  };

  const holdPop = (nextIdx: number | null, activeBlocker: Blocker) => {
    const target = readLocation() + host.location.hash;
    if (nextIdx === null || nextIdx === currentIdx) {
      write(currentLocation, false);
      hold(activeBlocker, () => go(target));
      return;
    }
    returnHere();
    hold(activeBlocker, () =>
      whenHere(() => {
        // Counted once back here, which can be another entry than the one left.
        if (nextIdx === currentIdx) goNow(target, {});
        else host.history.go(nextIdx - currentIdx);
      }),
    );
  };

  /** Takes in the entry the browser stands on. */
  const arrive = (moving: boolean) => {
    const moved = readLocation() !== currentLocation;
    if (moved) leave();
    const { state } = host.history;
    currentIdx = indexOf(state) ?? currentIdx;
    currentId = idOf(state) ?? newId();
    const trail = trailOf(state);
    currentTrail = trail.map((place, at) => places.get(currentIdx - trail.length + at) ?? place);
    // Kept for a reload, which forgets the places seen.
    if (typeof state === "object" && currentTrail.some((place, at) => place !== trail[at]))
      host.history.replaceState({ ...state, trail: currentTrail }, "", readHref());
    currentLocation = readLocation();
    places.set(currentIdx, currentLocation);
    if (!moved) return;
    currentKind = "pop";
    animated = moving;
    notifyAll();
  };

  const onPopState = (event: PopEvent) => {
    popping = false;
    const landed = landing;
    landing = null;
    const nextIdx = indexOf(host.history.state);
    if (returning !== null) {
      if (nextIdx === null || nextIdx === currentIdx) returnHere();
      else {
        // A step queued before ours: let ours land before asking again.
        clearTimeout(recheck);
        recheck = setTimeout(returnHere, 250);
      }
      return;
    }
    // Back closes the open overlay instead: undo the step and keep the page.
    const dismiss = dismissers.at(-1);
    if (dismiss !== undefined && nextIdx !== null && nextIdx !== currentIdx) {
      returnHere();
      dismiss();
      return;
    }
    const moved = readLocation() !== currentLocation;
    if (moved && blocker !== null) {
      holdPop(nextIdx, blocker);
      return;
    }
    // A fragment typed on this page: dropHash numbers its entry.
    if (!moved && nextIdx === null) return;
    const goesBack = nextIdx !== null && nextIdx < currentIdx;
    if (goesBack && passed?.(readLocation()) === true && trailOf(host.history.state).length > 0) {
      host.history.go(-1);
      return;
    }
    arrive(event.hasUAVisualTransition === true);
    if (landed !== null) goNow(landed, { replace: true, kind: "pop" });
  };

  const ensureInitialized = () => {
    if (initialized) return;
    initialized = true;
    currentLocation = readLocation();
    const existing = indexOf(host.history.state);
    currentIdx = existing ?? 0;
    currentId = idOf(host.history.state) ?? currentId;
    currentTrail = trailOf(host.history.state);
    const href = readHref();
    if (existing === null || panelHref(href) !== href) write(href, true);
    currentLocation = readLocation();
    places.set(currentIdx, currentLocation);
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
      if (options.unguarded !== true)
        return guarded(() =>
          whenHere(() => {
            // Swapping into the place just beneath would leave it twice: go back to it.
            const twice = options.replace === true && currentTrail.at(-1) === to;
            if (!twice || !popTo((place) => place === to)) goNow(to, options);
          }),
        );
      voided += 1;
      returning?.splice(0);
      go(to, options);
    },
    isBeneath: (place: string) => currentTrail.includes(place),
    /** Up to `parent`: back to it if it is beneath this place, else in its place, so Back never returns here. */
    up: (parent: string) =>
      guarded(() =>
        whenHere(() => {
          // Folders share a screen, so among them only the address tells one from another.
          const within = sameScreen(parent)(currentLocation);
          const isParent = within ? (place: string) => place === parent : sameScreen(parent);
          if (!popTo(isParent)) goNow(parent, { replace: true, kind: "pop" });
        }),
      ),
    /** Back to the nearest place beneath that isn't `within`, or `home` instead of a history that all is. */
    leave: (within: (location: string) => boolean, home: string) =>
      guarded(() =>
        whenHere(() => {
          if (popTo((place) => !within(place))) return;
          if (currentTrail.length > 0) popBy(currentTrail.length, home);
          else goNow(home, { replace: true, kind: "pop" });
        }),
      ),
    /** A dock destination: back to it if it is beneath, else pushed from Fleet and swapped in from another root. */
    switchRoot: (to: string) =>
      guarded(() =>
        whenHere(() => {
          const already = sameScreen(to)(currentLocation);
          if (!already && popTo(sameScreen(to))) return;
          const here = parseRoute(pathOf(currentLocation));
          goNow(to, { replace: already || (isRoot(here) && !isFleet(here)) });
        }),
      ),
    /** The current entry's place in this tab's history, and how it was reached. `animated`: the browser moved it in. */
    entry: () => {
      ensureInitialized();
      return { idx: currentIdx, id: currentId, kind: currentKind, animated };
    },
    /** Called before each navigation with the entry being left. */
    onLeave: (listener: (id: string) => void) => {
      leaving.add(listener);
      return () => {
        leaving.delete(listener);
      };
    },
    /** Lets Back close an overlay instead of leaving the page beneath it. */
    holdBack: (dismiss: Proceed) => {
      ensureInitialized();
      dismissers.push(dismiss);
      return () => {
        const at = dismissers.lastIndexOf(dismiss);
        if (at >= 0) dismissers.splice(at, 1);
      };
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
    setPassed: (next: typeof passed) => {
      passed = next;
    },
    /** Strips the URL #fragment while preserving path, query, and history index (manual fragment edits push a stateless entry). */
    dropHash: () => {
      ensureInitialized();
      const { state } = host.history;
      const known = indexOf(state);
      // A stateless entry is new, one above the place the router last saw.
      if (known === null) {
        currentTrail = [...currentTrail, currentLocation].slice(-TRAIL);
        currentId = newId();
      }
      currentIdx = known ?? currentIdx + 1;
      const kept = typeof state === "object" && state !== null ? state : {};
      host.history.replaceState(
        { ...kept, idx: currentIdx, id: currentId, trail: currentTrail } satisfies HistoryEntry,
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

/** Everything unsaved on the page, latest last: a dialog's draft can lie over a file's. */
const guards: Array<Blocker> = [];

const standGuard = () => {
  browser?.setBlocker(guards.at(-1) ?? null);
  if (guards.length > 0) globalThis.addEventListener("beforeunload", warnBeforeUnload);
  else globalThis.removeEventListener("beforeunload", warnBeforeUnload);
};

const dropGuard = (guard: Blocker) => {
  const at = guards.indexOf(guard);
  if (at >= 0) guards.splice(at, 1);
  standGuard();
};

/** Blocks in-app navigation, browser Back/Forward, guarded callbacks, and beforeunload while active. */
export const useLeaveGuard = (active: boolean) => {
  const [pending, setPending] = useState<{ readonly proceed: Proceed } | null>(null);
  const [guard] = useState(() => (proceed: Proceed) => setPending({ proceed }));
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- registers the page-wide leave guard and the browser's beforeunload prompt while work is unsaved.
  useEffect(() => {
    if (!active) return;
    guards.push(guard);
    standGuard();
    return () => dropGuard(guard);
  }, [active, guard]);
  return {
    asking: active && pending !== null,
    /** A navigation is held, even once nothing is left to guard: discard lets it go on. */
    waiting: pending !== null,
    keep: () => setPending(null),
    discard: () => {
      const next = pending?.proceed;
      dropGuard(guard);
      setPending(null);
      next?.();
    },
    release: () => dropGuard(guard),
  };
};

/** While `active`, Back carries on past the places `match` accepts instead of stopping there. */
export const useBackPasses = (active: boolean, match: (location: string) => boolean) => {
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- tells the router, outside React, which places this shell does not stop at.
  useEffect(() => {
    if (!active) return;
    browser?.setPassed(match);
    return () => browser?.setPassed(null);
  }, [active, match]);
};

export const dropHash = () => browser?.dropHash();

export const navigate = (to: string, options: NavigateOptions = {}) =>
  browser?.navigate(to, options);

/** Whether `place`, address and all, is among those Back leads to. */
export const isBeneath = (place: string) => browser?.isBeneath(place) ?? false;

export const up = (parent: string) => browser?.up(parent);

export const leave = (within: (location: string) => boolean, home: string) =>
  browser?.leave(within, home);

export const switchRoot = (to: string) => browser?.switchRoot(to);

export const currentEntry = () =>
  browser?.entry() ?? { idx: 0, id: "", kind: "push" as const, animated: false };

export const onLeave = (listener: (id: string) => void) => browser?.onLeave(listener) ?? (() => {});

/** Whether this Escape keydown is still being handled: its close request is Base UI's to answer. */
let escaping = false;
const markEscape = (event: KeyboardEvent) => {
  if (event.key !== "Escape") return;
  escaping = true;
  setTimeout(() => {
    escaping = false;
  });
};

/**
 * Closes on Android's Back with a CloseWatcher, leaving Escape to the overlay itself. A watcher ends
 * with its first request, so another takes over: the overlay may ask first, and stay.
 */
const watchClose = (close: Proceed) => {
  document.addEventListener("keydown", markEscape, true);
  let watcher = new CloseWatcher();
  const arm = () => {
    watcher = new CloseWatcher();
    watcher.addEventListener("close", onClose);
  };
  const onClose = () => {
    if (!escaping) close();
    arm();
  };
  watcher.addEventListener("close", onClose);
  return () => {
    watcher.destroy();
    document.removeEventListener("keydown", markEscape, true);
  };
};

/**
 * Back closes an open sheet, dialog or menu and keeps the page. A CloseWatcher answers Android's Back
 * where the browser has one; the router undoes any step through history, such as a desktop's Back
 * button. No history entry is added, so Forward never reopens it.
 */
export const useBackDismiss = (open: boolean, onClose: () => void) => {
  const close = useEffectEvent(onClose);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- listens for the browser's Back while the overlay is open, outside React.
  useEffect(() => {
    if (!open) return;
    const release = browser?.holdBack(() => close());
    const unwatch =
      typeof globalThis.CloseWatcher === "function" ? watchClose(() => close()) : undefined;
    return () => {
      release?.();
      unwatch?.();
    };
  }, [open]);
};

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
