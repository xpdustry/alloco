import { describe, expect, it } from "vitest";

import {
  homeOf,
  createHistoryRouter,
  ORG_TABS,
  parseRoute,
  pathOf,
  paths,
  searchOf,
  type RouterHost,
} from "./router.ts";

interface Entry {
  readonly url: string;
  readonly state: unknown;
}

const makeFakeHost = (initialUrl: string, asyncPop = false) => {
  const entries: Entry[] = [{ url: initialUrl, state: null }];
  let cursor = 0;
  const popListeners = new Set<() => void>();
  const pendingPops: Array<() => void> = [];

  const currentUrl = () => new URL(entries[cursor]?.url ?? "/", "http://127.0.0.1");
  const dispatchPop = () => {
    for (const listener of popListeners) listener();
  };

  const host: RouterHost = {
    location: {
      get pathname() {
        return currentUrl().pathname;
      },
      get search() {
        return currentUrl().search;
      },
      get hash() {
        return currentUrl().hash;
      },
    },
    history: {
      get state() {
        return entries[cursor]?.state ?? null;
      },
      replaceState(data, _unused, url) {
        entries[cursor] = { url: String(url ?? entries[cursor]?.url ?? "/"), state: data };
      },
      pushState(data, _unused, url) {
        entries.splice(cursor + 1);
        entries.push({ url: String(url ?? "/"), state: data });
        cursor = entries.length - 1;
      },
      go(delta = 0) {
        const next = cursor + delta;
        if (next < 0 || next >= entries.length) return;
        cursor = next;
        if (asyncPop) pendingPops.push(dispatchPop);
        else dispatchPop();
      },
    },
    addEventListener(_type, listener) {
      popListeners.add(listener);
    },
  };

  return {
    host,
    flushPops: () => {
      while (pendingPops.length > 0) {
        pendingPops.shift()?.();
      }
    },
    browserPath: () => currentUrl().pathname,
    browserUrl: () => entries[cursor]?.url ?? "/",
    browserState: () => entries[cursor]?.state ?? null,
  };
};

const makeBlocker = () => {
  let proceed: (() => void) | null = null;
  return {
    capture: (next: () => void) => {
      proceed = next;
    },
    current: () => proceed,
    clear: () => {
      proceed = null;
    },
    run: () => {
      const next = proceed;
      proceed = null;
      next?.();
    },
  };
};

describe("history router leave guard", () => {
  it("guards browser Back and Forward when unsaved work is active", () => {
    const fake = makeFakeHost("/o/org_1");
    const router = createHistoryRouter(fake.host);
    const seen: string[] = [];
    const unsubscribe = router.subscribe(() => seen.push(router.getSnapshot()));

    router.navigate("/o/org_1/servers/unt_1");
    router.navigate("/o/org_1/servers/unt_1/files");
    expect(router.getSnapshot()).toBe("/o/org_1/servers/unt_1/files");

    const blocker = makeBlocker();
    router.setBlocker(blocker.capture);

    // User clicks browser Back: route stays on files and URL bounces back.
    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe("/o/org_1/servers/unt_1/files");
    expect(fake.browserPath()).toBe("/o/org_1/servers/unt_1/files");
    expect(blocker.current()).not.toBeNull();

    // User clicks "Keep editing": stays on files.
    blocker.clear();
    expect(router.getSnapshot()).toBe("/o/org_1/servers/unt_1/files");

    // User clicks Back again and chooses "Discard changes".
    fake.host.history.go(-1);
    expect(blocker.current()).not.toBeNull();
    router.setBlocker(null);
    blocker.run();
    expect(router.getSnapshot()).toBe("/o/org_1/servers/unt_1");
    expect(fake.browserPath()).toBe("/o/org_1/servers/unt_1");

    // Forward button is preserved and also guarded when a blocker is active.
    router.setBlocker(blocker.capture);
    fake.host.history.go(1);
    expect(router.getSnapshot()).toBe("/o/org_1/servers/unt_1");
    expect(fake.browserPath()).toBe("/o/org_1/servers/unt_1");
    router.setBlocker(null);
    blocker.run();
    expect(router.getSnapshot()).toBe("/o/org_1/servers/unt_1/files");
    expect(fake.browserPath()).toBe("/o/org_1/servers/unt_1/files");

    unsubscribe();
  });

  it("replays discard cleanly even if confirmed before an async bounce popstate settles", () => {
    const fake = makeFakeHost("/o/org_1", true);
    const router = createHistoryRouter(fake.host);
    router.navigate("/o/org_1/servers/unt_1/files");

    const blocker = makeBlocker();
    router.setBlocker(blocker.capture);

    // Trigger Back (async popstate).
    fake.host.history.go(-1);
    fake.flushPops();
    // Note: bounce history.go(+1) queued a second popstate; do not flush yet!
    expect(router.getSnapshot()).toBe("/o/org_1/servers/unt_1/files");
    expect(blocker.current()).not.toBeNull();

    // Confirm discard before the bounce popstate has been delivered.
    router.setBlocker(null);
    blocker.run();
    fake.flushPops();

    expect(router.getSnapshot()).toBe("/o/org_1");
    expect(fake.browserPath()).toBe("/o/org_1");
  });
});

describe("navigating by query alone", () => {
  const files = "/o/org_1/servers/unt_1/files";

  it("changes the snapshot when only `?path=` changes, and reads path and query apart", () => {
    const fake = makeFakeHost(files);
    const router = createHistoryRouter(fake.host);
    const seen: string[] = [];
    const unsubscribe = router.subscribe(() => seen.push(router.getSnapshot()));

    router.navigate(`${files}?path=%2Fdata`);
    router.navigate(`${files}?path=%2Fdata%2Fworld`);
    expect(seen).toEqual([`${files}?path=%2Fdata`, `${files}?path=%2Fdata%2Fworld`]);
    expect(pathOf(router.getSnapshot())).toBe(files);
    expect(new URLSearchParams(searchOf(router.getSnapshot())).get("path")).toBe("/data/world");

    // Navigating to where the router already is changes nothing.
    router.navigate(`${files}?path=%2Fdata%2Fworld`);
    expect(seen).toHaveLength(2);

    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe(`${files}?path=%2Fdata`);
    unsubscribe();
  });

  it("guards Back across a change of query alone", () => {
    const fake = makeFakeHost(files);
    const router = createHistoryRouter(fake.host);
    router.navigate(`${files}?path=%2Fdata`);

    const blocker = makeBlocker();
    router.setBlocker(blocker.capture);
    fake.host.history.go(-1);
    expect(blocker.current()).not.toBeNull();
    expect(router.getSnapshot()).toBe(`${files}?path=%2Fdata`);
    expect(fake.browserUrl()).toBe(`${files}?path=%2Fdata`);

    router.setBlocker(null);
    blocker.run();
    expect(router.getSnapshot()).toBe(files);
    expect(fake.browserUrl()).toBe(files);
  });
});

describe("dropping a setup link's fragment", () => {
  it("keeps the query and the entry's place in history", () => {
    const fake = makeFakeHost("/bootstrap?view=review#code=boot.abc");
    const router = createHistoryRouter(fake.host);
    router.getSnapshot();
    router.dropHash();
    expect(fake.browserUrl()).toBe("/bootstrap?view=review");
    expect(fake.browserState()).toEqual({ idx: 0 });
  });

  it("numbers a fragment pasted into an open tab after the entry before it, so Back still works", () => {
    const fake = makeFakeHost("/bootstrap?view=review");
    const router = createHistoryRouter(fake.host);
    router.navigate("/sign-in");
    router.navigate("/bootstrap?view=review");
    // The browser opens a new, stateless entry for a fragment typed into the address bar.
    fake.host.history.pushState(null, "", "/bootstrap?view=review#code=boot.new");
    router.dropHash();
    expect(fake.browserUrl()).toBe("/bootstrap?view=review");
    expect(fake.browserState()).toEqual({ idx: 3 });

    router.navigate("/elsewhere");
    expect(fake.browserState()).toEqual({ idx: 4 });
    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe("/bootstrap?view=review");
    fake.host.history.go(-2);
    expect(router.getSnapshot()).toBe("/sign-in");
  });
});

describe("organisation page routes", () => {
  it("opens each of the organisation's tabs one level under it", () => {
    for (const tab of ORG_TABS) {
      expect(parseRoute(`/o/org_1/${tab}`)).toEqual({ page: "org", org: "org_1", tab, role: null });
      expect(paths.org("org_1", tab)).toBe(`/o/org_1/${tab}`);
    }
  });

  it("narrows Members to one role's holders, and only Members", () => {
    expect(parseRoute(paths.org("org_1", "members", "rol_1"))).toEqual({
      page: "org",
      org: "org_1",
      tab: "members",
      role: "rol_1",
    });
    expect(parseRoute("/o/org_1/roles/rol_1")).toEqual({ page: "not-found" });
    expect(parseRoute("/o/org_1/members/rol_1/extra")).toEqual({ page: "not-found" });
  });

  it("opens one token of the account, and nothing deeper", () => {
    expect(parseRoute("/account")).toEqual({ page: "account" });
    expect(parseRoute(paths.token("tok_1"))).toEqual({ page: "token", token: "tok_1" });
    expect(parseRoute("/account/tokens")).toEqual({ page: "not-found" });
    expect(parseRoute("/account/tokens/tok_1/extra")).toEqual({ page: "not-found" });
  });

  it("reads a malformed percent-encoding as a page that does not exist", () => {
    expect(parseRoute("/%E0%A4%A")).toEqual({ page: "not-found" });
    expect(parseRoute("/%ZZ")).toEqual({ page: "not-found" });
    expect(parseRoute("/o/org_1/servers/%ZZ")).toEqual({ page: "not-found" });
    expect(parseRoute("/o/org%5F1")).toEqual({ page: "home", org: "org_1" });
  });

  it("opens an unknown server tab on the overview", () => {
    expect(parseRoute("/o/org_1/servers/unt_1/backup")).toMatchObject({ tab: "overview" });
    expect(parseRoute("/o/org_1/servers/unt_1/nope")).toMatchObject({ tab: "overview" });
  });

  it("lands an invite on its organisation, on its project or server once their organisation is known, or at the root for the node", () => {
    expect(homeOf("org:org_1")).toBe("/o/org_1");
    expect(homeOf("unit:unt_1", "org_1")).toBe("/o/org_1/servers/unt_1");
    expect(homeOf("project:prj_1", "org_1")).toBe("/o/org_1/projects/prj_1");
    expect(homeOf("unit:unt_1")).toBe("/");
    expect(homeOf("node")).toBe("/");
  });

  it("opens Shared, but no shared server of its own", () => {
    expect(parseRoute(paths.shared("org_1"))).toEqual({ page: "shared", org: "org_1" });
    expect(parseRoute("/o/org_1/shared/unt_1")).toEqual({ page: "not-found" });
    expect(parseRoute("/o/org_1/shares")).toEqual({ page: "not-found" });
  });

  it("lists every organisation, and the node's history, outside any organisation", () => {
    expect(parseRoute(paths.orgs)).toEqual({ page: "orgs" });
    expect(parseRoute("/orgs/org_1")).toEqual({ page: "not-found" });
    expect(paths.node("history")).toBe("/node/history");
    expect(parseRoute(paths.node("history"))).toEqual({ page: "node", tab: "history" });
  });

  it("keeps the node's recipes outside any organisation", () => {
    expect(parseRoute(paths.recipes)).toEqual({ page: "recipes" });
    expect(parseRoute("/recipes/rcp_1")).toEqual({ page: "not-found" });
    expect(paths.recipe("rcp_1")).toBe("/node/recipes/rcp_1");
    expect(parseRoute(paths.recipe("rcp_1"))).toEqual({ page: "recipe", recipe: "rcp_1" });
    expect(parseRoute("/node/recipes")).toEqual({ page: "recipes" });
    expect(parseRoute("/node/recipes/rcp_1/history")).toEqual({ page: "not-found" });
    expect(parseRoute("/o/org_1/settings/team")).toEqual({ page: "not-found" });
  });
});
