import { describe, expect, it, onTestFinished, vi } from "vitest";

import { expandLink, panelHref, shortLink } from "./links.ts";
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
  const popListeners = new Set<(event: { readonly hasUAVisualTransition?: boolean }) => void>();
  let swiped = false;
  const pendingPops: Array<() => void> = [];

  const currentUrl = () => new URL(entries[cursor]?.url ?? "/", "http://127.0.0.1");
  const dispatchPop = () => {
    for (const listener of popListeners) listener({ hasUAVisualTransition: swiped });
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
        const land = () => {
          const next = cursor + delta;
          if (next < 0 || next >= entries.length) return;
          cursor = next;
          dispatchPop();
        };
        // A browser queues its steps, and each starts from where the one before it landed.
        if (asyncPop) pendingPops.push(land);
        else land();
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
    /** Lands only the next queued step. */
    landNext: () => pendingPops.shift()?.(),
    /** The browser never lands the queued steps. */
    dropPops: () => pendingPops.splice(0),
    browserPath: () => currentUrl().pathname,
    browserUrl: () => entries[cursor]?.url ?? "/",
    browserState: () => entries[cursor]?.state ?? null,
    /** An edge swipe: the browser slides the page back itself. */
    swipeBack: () => {
      swiped = true;
      host.history.go(-1);
      swiped = false;
    },
    /** How many entries lie beneath the current one: 0 means Back leaves the panel. */
    beneath: () => cursor,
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
  it("updates the visible tab without losing other parameters or releasing a draft", () => {
    const fake = makeFakeHost("/recipes?order=new");
    const router = createHistoryRouter(fake.host);
    const blocker = makeBlocker();
    router.setBlocker(blocker.capture);
    router.replaceView("tab", "yaml");
    expect(router.getSnapshot()).toBe("/recipes?order=new&tab=yaml");
    router.replaceView("tab", null);
    expect(router.getSnapshot()).toBe("/recipes?order=new");
    expect(blocker.current()).toBeNull();
    router.navigate("/orgs");
    expect(blocker.current()).not.toBeNull();
  });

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

  it("drops a held Back once the page leaves unguarded, such as after a delete", () => {
    const fake = makeFakeHost("/o/org_1");
    const router = createHistoryRouter(fake.host);
    router.navigate("/o/org_1/settings");
    const blocker = makeBlocker();
    router.setBlocker(blocker.capture);

    fake.host.history.go(-1);
    expect(blocker.current()).not.toBeNull();
    router.navigate("/", { unguarded: true });
    blocker.run();
    expect(router.getSnapshot()).toBe("/");
    expect(fake.browserPath()).toBe("/");
  });
});

describe("a step undone while others are queued", () => {
  const ORG = "/o/org_1";
  const PROJECT = `${ORG}/projects/prj_1`;
  const FILES = `${ORG}/servers/unt_1/files`;

  const open = (url: string) => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const fake = makeFakeHost(url, true);
    const router = createHistoryRouter(fake.host);
    const settle = () => {
      for (let turn = 0; turn < 5; turn += 1) {
        fake.flushPops();
        vi.advanceTimersByTime(1_000);
      }
    };
    return { fake, router, settle };
  };

  const openFiles = () => {
    const opened = open(ORG);
    opened.router.navigate(PROJECT);
    opened.router.navigate(FILES);
    return opened;
  };

  it("closes the overlay and keeps the address in step through two quick Backs", () => {
    const { fake, router, settle } = openFiles();
    let closed = 0;
    router.holdBack(() => {
      closed += 1;
    });
    fake.host.history.go(-1);
    fake.host.history.go(-1);
    settle();
    expect(closed).toBe(1);
    expect(router.getSnapshot()).toBe(FILES);
    expect(fake.browserPath()).toBe(FILES);
  });

  it("asks once about a draft through two quick Backs, then goes where the first one led", () => {
    const { fake, router, settle } = openFiles();
    const blocker = makeBlocker();
    router.setBlocker(blocker.capture);
    fake.host.history.go(-1);
    fake.host.history.go(-1);
    settle();
    expect(fake.browserPath()).toBe(FILES);
    router.setBlocker(null);
    blocker.run();
    settle();
    expect(router.getSnapshot()).toBe(PROJECT);
    expect(fake.browserPath()).toBe(PROJECT);
  });

  it("leaves unguarded from the right entry while a held Back is still being undone", () => {
    const { fake, router, settle } = openFiles();
    const blocker = makeBlocker();
    router.setBlocker(blocker.capture);
    fake.host.history.go(-1);
    fake.landNext();
    router.navigate("/orgs", { unguarded: true });
    blocker.run();
    settle();
    expect(router.getSnapshot()).toBe("/orgs");
    expect(fake.browserPath()).toBe("/orgs");
    expect(fake.beneath()).toBe(3);
    router.setBlocker(null);
    fake.host.history.go(-1);
    settle();
    expect(router.getSnapshot()).toBe(FILES);
  });

  /** The browser drops every attempt to return to the page. */
  const never = (fake: ReturnType<typeof makeFakeHost>) => {
    for (let turn = 0; turn < 5; turn += 1) {
      fake.dropPops();
      vi.advanceTimersByTime(1_000);
    }
  };

  it("keeps the page on top of a browser that never comes back, without asking again", () => {
    const { fake, router, settle } = openFiles();
    const blocker = makeBlocker();
    router.setBlocker(blocker.capture);
    fake.host.history.go(-1);
    fake.landNext();
    blocker.clear();
    never(fake);
    expect(blocker.current()).toBeNull();
    expect(router.getSnapshot()).toBe(FILES);
    expect(fake.browserPath()).toBe(FILES);
    router.setBlocker(null);
    router.up(PROJECT);
    settle();
    expect(router.getSnapshot()).toBe(PROJECT);
    expect(fake.browserPath()).toBe(PROJECT);
  });

  it("goes where a held step led after the browser never came back", () => {
    const { fake, router, settle } = openFiles();
    const beneath = fake.beneath();
    const blocker = makeBlocker();
    router.setBlocker(blocker.capture);
    fake.host.history.go(-1);
    fake.landNext();
    never(fake);
    router.setBlocker(null);
    blocker.run();
    settle();
    expect(router.getSnapshot()).toBe(PROJECT);
    expect(fake.browserPath()).toBe(PROJECT);
    expect(fake.beneath()).toBe(beneath - 1);
  });

  it("keeps a navigation asked for while the browser fails to come back", () => {
    const { fake, router, settle } = openFiles();
    const release = router.holdBack(() => {});
    fake.host.history.go(-1);
    fake.landNext();
    release();
    router.navigate("/orgs", { unguarded: true });
    never(fake);
    settle();
    expect(router.getSnapshot()).toBe("/orgs");
    expect(fake.browserPath()).toBe("/orgs");
  });

  it("leaves a stack for home, and lets a later Back be when the browser drops that", () => {
    const { fake, router, settle } = open("/account");
    const within = (place: string) => place.startsWith("/account");
    router.navigate("/account/connect");
    router.leave(within, ORG);
    never(fake);
    router.navigate("/recipes");
    fake.host.history.go(-1);
    settle();
    expect(router.getSnapshot()).toBe("/account/connect");
    router.leave(within, ORG);
    settle();
    expect(router.getSnapshot()).toBe(ORG);
    expect(fake.beneath()).toBe(0);
  });

  it("asks about the draft beneath once the one over it is discarded", () => {
    const { fake, router, settle } = openFiles();
    const file = makeBlocker();
    const dialog = makeBlocker();
    router.setBlocker(dialog.capture);
    router.navigate("/orgs");
    router.setBlocker(file.capture);
    dialog.run();
    settle();
    expect(router.getSnapshot()).toBe(FILES);
    expect(file.current()).not.toBeNull();
    router.setBlocker(null);
    file.run();
    settle();
    expect(router.getSnapshot()).toBe("/orgs");
    expect(fake.browserPath()).toBe("/orgs");
  });

  it("resumes a held jump of several entries exactly once, however often it is let go", () => {
    const { fake, router, settle } = openFiles();
    router.navigate(`${FILES}?path=/data`);
    let release = () => {};
    router.setBlocker((proceed) => {
      release = proceed;
    });
    fake.host.history.go(-2);
    fake.landNext();
    // The save lands before the browser is back on the draft's entry.
    router.setBlocker(null);
    release();
    release();
    settle();
    expect(router.getSnapshot()).toBe(PROJECT);
    expect(fake.browserPath()).toBe(PROJECT);

    router.navigate(FILES);
    router.setBlocker((proceed) => {
      release = proceed;
    });
    router.up(PROJECT);
    router.setBlocker(null);
    release();
    release();
    settle();
    expect(router.getSnapshot()).toBe(PROJECT);
    expect(fake.beneath()).toBe(1);
  });
});

describe("places in history", () => {
  const ORG = "/o/org_1";
  const PROJECT = `${ORG}/projects/prj_1`;
  const SERVER = `${ORG}/servers/unt_1`;

  it("keeps a screen's sections in one entry, so one Back leaves the screen", () => {
    const fake = makeFakeHost(ORG);
    const router = createHistoryRouter(fake.host);
    router.navigate(SERVER);
    for (const tab of ["console", "files", "backups", "settings"])
      router.navigate(`${SERVER}/${tab}`, { replace: true });
    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe(ORG);
    expect(router.entry()).toMatchObject({ idx: 0, kind: "pop", animated: false });
  });

  it("goes Up by going back to the parent beneath, on the section it was left on", () => {
    const fake = makeFakeHost(ORG);
    const router = createHistoryRouter(fake.host);
    router.navigate(PROJECT);
    router.navigate(`${PROJECT}/builds`, { replace: true });
    router.navigate(`${SERVER}/console`);
    router.up(PROJECT);
    expect(router.getSnapshot()).toBe(`${PROJECT}/builds`);
    expect(router.entry().kind).toBe("pop");
    // Back from the project reaches Fleet, never the server Up left.
    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe(ORG);
    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe(ORG);
  });

  it("goes Up from a deep link in place, so Back then leaves the panel", () => {
    const fake = makeFakeHost(`${SERVER}/console`);
    const router = createHistoryRouter(fake.host);
    router.up(PROJECT);
    expect(router.getSnapshot()).toBe(PROJECT);
    expect(fake.beneath()).toBe(0);
    expect(router.entry()).toMatchObject({ idx: 0, kind: "pop", animated: false });
  });

  it("goes Up a folder by its address, since a server's folders are all one screen", () => {
    const files = `${SERVER}/files`;
    const fake = makeFakeHost(PROJECT);
    const router = createHistoryRouter(fake.host);
    router.navigate(files);
    router.navigate(`${files}?path=%2Fdata%2Fmods`);
    router.navigate(`${files}?file=%2Fdata%2Fmods%2Fa.json`);
    router.up(`${files}?path=%2Fdata%2Fmods`);
    expect(router.getSnapshot()).toBe(`${files}?path=%2Fdata%2Fmods`);
    expect(router.entry().idx).toBe(2);
    // Opened from the tree, a file's folder is not beneath it: it takes the file's place.
    router.navigate(`${files}?file=%2Fdata%2Flogs%2Flatest.log`);
    router.up(`${files}?path=%2Fdata%2Flogs`);
    expect(router.getSnapshot()).toBe(`${files}?path=%2Fdata%2Flogs`);
    expect(router.entry().idx).toBe(3);
    router.up(PROJECT);
    expect(router.getSnapshot()).toBe(PROJECT);
  });

  it("remembers the places beneath an entry through a reload, twenty at most", () => {
    const fake = makeFakeHost(ORG);
    const first = createHistoryRouter(fake.host);
    for (let index = 0; index < 25; index += 1) first.navigate(`${SERVER}?n=${index}`);
    first.navigate(SERVER);
    const reloaded = createHistoryRouter(fake.host);
    expect(reloaded.getSnapshot()).toBe(SERVER);
    expect(fake.browserState()).toMatchObject({
      idx: 26,
      trail: Array.from({ length: 20 }, (_, index) => `${SERVER}?n=${index + 5}`),
    });
    // Fleet fell off the trail, so Up to it replaces.
    reloaded.up(ORG);
    expect(fake.beneath()).toBe(26);
  });

  it("switches roots: back to one beneath, pushed from Fleet, swapped from another root", () => {
    const fake = makeFakeHost(ORG);
    const router = createHistoryRouter(fake.host);
    router.switchRoot(`${ORG}/history`);
    expect(fake.beneath()).toBe(1);
    router.switchRoot("/recipes");
    expect(fake.beneath()).toBe(1);
    router.navigate("/node/recipes/rcp_1");
    router.switchRoot(ORG);
    expect(router.getSnapshot()).toBe(ORG);
    expect(fake.beneath()).toBe(0);
  });

  it("closes an overlay on Back and stays, and Forward never reopens it", () => {
    const fake = makeFakeHost(ORG);
    const router = createHistoryRouter(fake.host);
    router.navigate(SERVER);
    let closed = 0;
    const release = router.holdBack(() => {
      closed += 1;
    });
    fake.host.history.go(-1);
    expect(closed).toBe(1);
    expect(router.getSnapshot()).toBe(SERVER);
    expect(fake.browserPath()).toBe(SERVER);
    release();
    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe(ORG);
    expect(closed).toBe(1);
  });

  it("says when the browser already animated the step back", () => {
    const fake = makeFakeHost(ORG);
    const router = createHistoryRouter(fake.host);
    router.navigate(SERVER);
    fake.swipeBack();
    expect(router.entry()).toMatchObject({ idx: 0, kind: "pop", animated: true });
    router.navigate(SERVER);
    expect(router.entry().animated).toBe(false);
  });

  it("names each screen kept in history, and tells which one is left", () => {
    const fake = makeFakeHost(ORG);
    const router = createHistoryRouter(fake.host);
    const left: Array<string> = [];
    router.onLeave((id) => left.push(id));
    const fleet = router.entry().id;
    router.navigate(SERVER);
    const server = router.entry().id;
    router.navigate(`${SERVER}/files`, { replace: true });
    expect(router.entry().id).toBe(server);
    fake.host.history.go(-1);
    expect(router.entry().id).toBe(fleet);
    expect(left).toEqual([fleet, server, server]);
    // Another load of the panel in this tab starts at the same index, and is another place.
    expect(createHistoryRouter(makeFakeHost(ORG).host).entry().id).not.toBe(fleet);
  });

  it("keeps nothing of the screen Up takes the place of", () => {
    const fake = makeFakeHost(SERVER);
    const router = createHistoryRouter(fake.host);
    const server = router.entry().id;
    router.up(PROJECT);
    expect(router.entry().id).not.toBe(server);
  });

  it("goes back Up to Fleet when it was opened at the root", () => {
    const fake = makeFakeHost("/");
    const router = createHistoryRouter(fake.host);
    router.navigate(PROJECT);
    router.up(ORG);
    expect(fake.beneath()).toBe(0);
    expect(router.getSnapshot()).toBe("/");
    router.navigate(`${ORG}/history`);
    router.switchRoot(ORG);
    expect(fake.beneath()).toBe(0);
    // Already there: nothing to stack.
    router.switchRoot(ORG);
    expect(fake.beneath()).toBe(0);
  });

  it("goes Up past an entry that was replaced after the ones above it", () => {
    const fake = makeFakeHost(PROJECT);
    const router = createHistoryRouter(fake.host);
    router.navigate(SERVER);
    fake.host.history.go(-1);
    router.up(ORG);
    fake.host.history.go(1);
    expect(router.getSnapshot()).toBe(SERVER);
    router.up(PROJECT);
    expect(router.getSnapshot()).toBe(PROJECT);
  });

  it("still goes Up past a replaced entry after a reload", () => {
    const fake = makeFakeHost(PROJECT);
    const router = createHistoryRouter(fake.host);
    router.navigate(SERVER);
    fake.host.history.go(-1);
    router.up(ORG);
    fake.host.history.go(1);
    const reloaded = createHistoryRouter(fake.host);
    reloaded.up(PROJECT);
    expect(reloaded.getSnapshot()).toBe(PROJECT);
  });

  it("goes Up once for a double tap", () => {
    const fake = makeFakeHost(ORG, true);
    const router = createHistoryRouter(fake.host);
    router.navigate(PROJECT);
    router.navigate(SERVER);
    router.up(PROJECT);
    router.up(PROJECT);
    fake.flushPops();
    expect(router.getSnapshot()).toBe(PROJECT);
  });

  it("goes back to a section left just beneath instead of keeping it twice", () => {
    const fake = makeFakeHost(ORG);
    const router = createHistoryRouter(fake.host);
    router.navigate(SERVER);
    router.navigate(`${SERVER}/history`);
    router.navigate(SERVER, { replace: true });
    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe(ORG);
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
    expect(fake.browserState()).toMatchObject({ idx: 0, trail: [] });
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
    const beneath = ["/bootstrap?view=review", "/sign-in", "/bootstrap?view=review"];
    expect(fake.browserState()).toMatchObject({ idx: 3, trail: beneath });

    router.navigate("/elsewhere");
    expect(fake.browserState()).toMatchObject({
      idx: 4,
      trail: [...beneath, "/bootstrap?view=review"],
    });
    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe("/bootstrap?view=review");
    fake.host.history.go(-2);
    expect(router.getSnapshot()).toBe("/sign-in");
  });
});

describe("short panel links", () => {
  const org = "org_01m83gn9e8ef7bz15dxksj99sv";
  const project = "prj_01m83gn9e8ef7bz1abcdefghjk";
  const unit = "unt_01m83gn9e8ef7bz10123456789";

  it("round-trips the resource and tab without exposing the organisation on child links", () => {
    for (const [full, href, kind, id] of [
      [paths.home(org), "/o/5dxksj99sv", "org", org],
      [paths.history(org), "/o/5dxksj99sv/history", "org", org],
      [paths.org(org, "members", "rol_1"), "/o/5dxksj99sv/members/rol_1", "org", org],
      [paths.project(org, project), "/projects/abcdefghjk", "project", project],
      [paths.newServer(org, project), "/projects/abcdefghjk/new", "project", project],
      [paths.server(org, unit), "/servers/0123456789", "unit", unit],
      [paths.server(org, unit, "console"), "/servers/0123456789/console", "unit", unit],
    ] as const) {
      expect(panelHref(full)).toBe(href);
      expect(panelHref(href)).toBe(href);
      const link = shortLink(href);
      expect(link).toMatchObject({ kind, code: id.slice(-10) });
      if (link !== null) expect(expandLink(link, { id, organisationId: org })).toBe(full);
    }
  });

  it("links a short ID by its whole suffix, of whatever length", () => {
    for (const [full, href, kind, id] of [
      [paths.home("org_k7m4t9"), "/o/k7m4t9", "org", "org_k7m4t9"],
      [paths.project(org, "prj_0k7m4t9k7m"), "/projects/0k7m4t9k7m", "project", "prj_0k7m4t9k7m"],
      [paths.server(org, "unt_k7m4t9k7m4t9"), "/servers/k7m4t9k7m4t9", "unit", "unt_k7m4t9k7m4t9"],
    ] as const) {
      expect(panelHref(full)).toBe(href);
      const link = shortLink(href);
      expect(link).toMatchObject({ kind, code: href.slice(href.lastIndexOf("/") + 1) });
      const organisationId = kind === "org" ? id : org;
      if (link !== null) expect(expandLink(link, { id, organisationId })).toBe(full);
    }
  });

  it("leaves unrelated paths, token grants and invalid codes alone", () => {
    for (const path of [
      "/",
      `/account/tokens/tok_01m83gn9e8ef7bz15dxksj99sv?add=power:write:${unit}`,
      "/servers/01234",
      "/projects/0123456789abc",
      "/o/abcdilou01",
    ]) {
      expect(panelHref(path)).toBe(path);
      expect(shortLink(path)).toBeNull();
    }
  });

  it("carries Back on past a place the shell does not stop at, but never out of the panel", () => {
    const { host, flushPops } = makeFakeHost("/recipes", true);
    const router = createHistoryRouter(host);
    router.navigate("/settings");
    router.navigate("/account");
    router.setPassed((location) => pathOf(location) === "/settings");
    host.history.go(-1);
    flushPops();
    expect(router.getSnapshot()).toBe("/recipes");
    expect(router.entry()).toMatchObject({ idx: 0, kind: "pop" });
    // Forward stops there, as does a Back with nothing of the panel beneath.
    host.history.go(1);
    flushPops();
    expect(router.getSnapshot()).toBe("/settings");

    const linked = makeFakeHost("/settings", true);
    const alone = createHistoryRouter(linked.host);
    alone.navigate("/account");
    alone.setPassed((location) => pathOf(location) === "/settings");
    linked.host.history.go(-1);
    linked.flushPops();
    expect(alone.getSnapshot()).toBe("/settings");
  });

  it("shortens an old bookmark in place and keeps full IDs through Back and Forward", () => {
    const full = paths.server(org, unit, "files");
    const query = "?path=%2Fdata%2Fworld";
    const fake = makeFakeHost(`${full}${query}#entry`);
    const router = createHistoryRouter(fake.host);
    expect(router.getSnapshot()).toBe(full + query);
    expect(fake.browserUrl()).toBe(`/servers/0123456789/files${query}#entry`);
    router.navigate(paths.newServer(org, project));
    expect(fake.browserPath()).toBe("/projects/abcdefghjk/new");
    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe(full + query);
    fake.host.history.go(1);
    expect(parseRoute(router.getSnapshot())).toEqual({ page: "new-server", org, project });
  });

  it("resolves a pasted link in place and ignores a late answer after navigation", () => {
    const path = "/servers/0123456789/files";
    const full = paths.server(org, unit, "files");
    const fake = makeFakeHost(`${path}?file=%2Fdata%2Fa#entry`);
    const router = createHistoryRouter(fake.host);
    expect(router.getSnapshot()).toBe(`${path}?file=%2Fdata%2Fa`);
    router.resolve(path, full);
    expect(router.getSnapshot()).toBe(`${full}?file=%2Fdata%2Fa`);
    expect(fake.browserUrl()).toBe(`${path}?file=%2Fdata%2Fa#entry`);
    expect(fake.browserState()).toMatchObject({ idx: 0 });
    router.navigate(paths.home(org));
    router.resolve(path, full);
    expect(router.getSnapshot()).toBe(paths.home(org));
    expect(fake.browserPath()).toBe("/o/5dxksj99sv");
  });
});

describe("organisation page routes", () => {
  it("opens each of the organisation's tabs one level under it", () => {
    for (const tab of ORG_TABS) {
      expect(parseRoute(`/o/org_1/${tab}`)).toEqual({ page: "org", org: "org_1", tab, role: null });
      expect(paths.org("org_1", tab)).toBe(`/o/org_1/${tab}`);
    }
  });

  it("narrows Members to one role's holders, and opens one role in Roles", () => {
    for (const tab of ["members", "roles"] as const) {
      expect(parseRoute(paths.org("org_1", tab, "rol_1"))).toEqual({
        page: "org",
        org: "org_1",
        tab,
        role: "rol_1",
      });
      expect(parseRoute(`/o/org_1/${tab}/rol_1/extra`)).toEqual({ page: "not-found" });
    }
    expect(parseRoute("/o/org_1/budget/rol_1")).toEqual({ page: "not-found" });
    expect(parseRoute(paths.node("roles", "rol_1"))).toEqual({
      page: "node",
      tab: "roles",
      role: "rol_1",
    });
    expect(parseRoute("/node/people/rol_1")).toEqual({ page: "not-found" });
  });

  it("opens one token of the account, and nothing deeper", () => {
    expect(parseRoute("/account")).toEqual({ page: "account" });
    expect(parseRoute(paths.token("tok_1"))).toEqual({ page: "token", token: "tok_1" });
    expect(parseRoute("/account/tokens")).toEqual({ page: "not-found" });
    expect(parseRoute("/account/tokens/tok_1/extra")).toEqual({ page: "not-found" });
  });

  it("opens the page that connects an agent, and nothing deeper", () => {
    expect(paths.connect).toBe("/account/connect");
    expect(parseRoute(paths.connect)).toEqual({ page: "connect" });
    expect(parseRoute("/account/connect/BCDF-GHJK")).toEqual({ page: "not-found" });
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
    expect(parseRoute(paths.node("history"))).toEqual({
      page: "node",
      tab: "history",
      role: null,
    });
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
