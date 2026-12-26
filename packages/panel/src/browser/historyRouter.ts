import {
  isRoot,
  panelHref,
  parseRoute,
  pathOf,
  sameScreen,
  searchOf,
} from "../navigation/routes.ts";

type Proceed = () => void;

interface NavigateOptions {
  readonly replace?: boolean;
  readonly unguarded?: boolean;
}
type Blocker = (proceed: Proceed) => void;

type NavigationKind = "push" | "replace" | "pop";

const TRAIL = 20;

const RETURNS = 3;

interface HistoryEntry {
  readonly idx: number;
  readonly id: string;
  /** The full path, where the address bar shows a short link. */
  readonly path?: string;
  readonly trail: ReadonlyArray<string>;
}

/** A step back that the browser has not taken yet. It can drop one without a `popstate`. */
interface Popping {
  readonly idx: number;
  /** The place to show instead of the one the step leads to. */
  readonly land: string | null;
  /** Whether it passes what holds a step. Not what came after someone let the step go. */
  readonly passes: boolean;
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

const locationOf = ({ location: { pathname, search }, history: { state } }: RouterHost) => {
  const path = typeof state === "object" && state !== null && "path" in state ? state.path : null;
  return (typeof path === "string" && panelHref(path) === pathname ? path : pathname) + search;
};

export const createHistoryRouter = (host: RouterHost) => {
  const listeners = new Set<() => void>();
  const leaving = new Set<(id: string) => void>();
  const dropping = new Set<() => void>();
  const dismissers: Array<Proceed> = [];
  let blocker: Blocker | null = null;
  let passed: ((location: string) => boolean) | null = null;
  let currentLocation = locationOf(host);
  let currentIdx = 0;
  let currentId = newId();
  const places = new Map<number, string>();
  let currentTrail: ReadonlyArray<string> = [];
  let currentKind: NavigationKind = "push";
  /** Safari animates an edge swipe itself. */
  let animated = false;
  let initialized = false;
  let returning: Array<Proceed> | null = null;
  let returns = 0;
  let recheck: ReturnType<typeof setTimeout> | undefined;
  let popping: Popping | null = null;
  let voided = 0;

  const readLocation = () => locationOf(host);
  const readHref = () => `${host.location.pathname}${host.location.search}${host.location.hash}`;
  const notifyAll = () => {
    for (const notify of listeners) notify();
  };

  const write = (to: string, replace: boolean) => {
    const url = panelHref(to);
    const entry: HistoryEntry = {
      idx: currentIdx,
      id: currentId,
      trail: currentTrail,
      ...(url === to ? {} : { path: to.split(/[?#]/u, 1)[0] ?? "" }),
    };
    if (replace) host.history.replaceState(entry, "", url);
    else host.history.pushState(entry, "", url);
  };

  const leave = () => {
    for (const listener of leaving) listener(currentId);
  };

  /**
   * `history.go` is asynchronous and other steps can be queued ahead of it, so the next `popstate` may
   * belong to another step.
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
      popping = null;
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
      if (blocker !== null && blocker !== activeBlocker) hold(blocker, proceed);
      else proceed();
    });
  };

  /** Goes back to `place`, or puts it here when asked again before the browser took the step. */
  const popBy = (steps: number, place: string, land: string | null = null) => {
    if (popping !== null) return goNow(place, { replace: true, kind: "pop" });
    popping = { idx: currentIdx - steps, land, passes: true };
    host.history.go(-steps);
  };

  const endPass = () => {
    if (popping !== null) popping = { ...popping, passes: false };
  };

  const popTo = (match: (location: string) => boolean) => {
    ensureInitialized();
    const at = currentTrail.findLastIndex(match);
    const place = currentTrail[at];
    if (place === undefined) return false;
    popBy(currentTrail.length - at, place);
    return true;
  };

  const holdPop = (nextIdx: number | null, activeBlocker: Blocker, landed: string | null) => {
    const target = landed ?? readLocation() + host.location.hash;
    if (nextIdx === null || nextIdx === currentIdx) {
      write(currentLocation, false);
      hold(activeBlocker, () => go(target));
      return;
    }
    returnHere();
    hold(activeBlocker, () =>
      whenHere(() => {
        if (nextIdx === currentIdx) goNow(target, {});
        else popBy(currentIdx - nextIdx, target, landed);
      }),
    );
  };

  const arrive = (moving: boolean) => {
    const moved = readLocation() !== currentLocation;
    if (moved) leave();
    const { state } = host.history;
    currentIdx = indexOf(state) ?? currentIdx;
    currentId = idOf(state) ?? newId();
    const trail = trailOf(state);
    currentTrail = trail.map((place, at) => places.get(currentIdx - trail.length + at) ?? place);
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
    const nextIdx = indexOf(host.history.state);
    const landed = popping?.land ?? null;
    const released = popping?.passes === true && (landed !== null || popping.idx === nextIdx);
    popping = null;
    if (returning !== null) {
      if (nextIdx === null || nextIdx === currentIdx) returnHere();
      else {
        clearTimeout(recheck);
        recheck = setTimeout(returnHere, 250);
      }
      return;
    }
    const dismiss = dismissers.at(-1);
    if (!released && dismiss !== undefined && nextIdx !== null && nextIdx !== currentIdx) {
      returnHere();
      dismiss();
      return;
    }
    const moved = readLocation() !== currentLocation;
    if (!released && moved && blocker !== null) {
      holdPop(nextIdx, blocker, landed);
      return;
    }
    // Typing a fragment pushes an entry without state.
    if (!moved && nextIdx === null) return;
    const goesBack = nextIdx !== null && nextIdx < currentIdx;
    if (goesBack && passed?.(readLocation()) === true && trailOf(host.history.state).length > 0) {
      popBy(1, readLocation(), landed);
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

  const dropHeld = () => {
    voided += 1;
    returning?.splice(0);
    for (const listener of dropping) listener();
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
            const twice = options.replace === true && currentTrail.at(-1) === to;
            if (!twice || !popTo((place) => place === to)) goNow(to, options);
          }),
        );
      dropHeld();
      go(to, options);
    },
    isBeneath: (place: string) => currentTrail.includes(place),
    up: (parent: string) =>
      guarded(() =>
        whenHere(() => {
          const within = sameScreen(parent)(currentLocation);
          const isParent = within ? (place: string) => place === parent : sameScreen(parent);
          if (!popTo(isParent)) goNow(parent, { replace: true, kind: "pop" });
        }),
      ),
    leave: (
      within: (location: string) => boolean,
      home: string,
      { unguarded = false }: Pick<NavigateOptions, "unguarded"> = {},
    ) => {
      if (!within(currentLocation)) return;
      const go = () =>
        whenHere(() => {
          if (popTo((place) => !within(place))) return;
          if (currentTrail.length > 0) popBy(currentTrail.length, home, home);
          else goNow(home, { replace: true, kind: "pop" });
        });
      if (!unguarded) return guarded(go);
      dropHeld();
      go();
    },
    /** Completes a pasted short link, only while the browser is still on that address. */
    resolve: (source: string, expanded: string) => {
      if (source !== host.location.pathname || source !== pathOf(currentLocation)) return;
      go(expanded + host.location.search + host.location.hash, { replace: true });
    },
    switchRoot: (to: string) =>
      guarded(() =>
        whenHere(() => {
          const already = sameScreen(to)(currentLocation);
          if (!already && popTo(sameScreen(to))) return;
          const here = parseRoute(currentLocation);
          goNow(to, { replace: already || (isRoot(here) && here._tag !== "Fleet") });
        }),
      ),
    entry: () => {
      ensureInitialized();
      return { idx: currentIdx, id: currentId, kind: currentKind, animated };
    },
    onLeave: (listener: (id: string) => void) => {
      leaving.add(listener);
      return () => {
        leaving.delete(listener);
      };
    },
    onDrop: (listener: () => void) => {
      dropping.add(listener);
    },
    holdBack: (dismiss: Proceed) => {
      ensureInitialized();
      endPass();
      dismissers.push(dismiss);
      return () => {
        const at = dismissers.lastIndexOf(dismiss);
        if (at >= 0) dismissers.splice(at, 1);
      };
    },
    replaceView: (name: string, value: string | null) => {
      ensureInitialized();
      const query = new URLSearchParams(searchOf(currentLocation));
      if (value === null) query.delete(name);
      else query.set(name, value);
      go(pathOf(currentLocation) + (query.size ? `?${query}` : "") + host.location.hash, {
        replace: true,
      });
    },
    setBlocker: (next: Blocker | null) => {
      if (next !== null) endPass();
      blocker = next;
    },
    setPassed: (next: typeof passed) => {
      passed = next;
    },
    /** Typing a fragment pushes an entry without state. */
    dropHash: () => {
      ensureInitialized();
      const { state } = host.history;
      const known = indexOf(state);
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
