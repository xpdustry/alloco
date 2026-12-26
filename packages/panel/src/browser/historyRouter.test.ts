import { Ids } from "@alloco/contract";
import { describe, expect, it, onTestFinished, vi } from "@effect/vitest";

import { pathOf, paths } from "../navigation/routes.ts";
import { createHistoryRouter, type RouterHost } from "./historyRouter.ts";

const FLEET = paths.fleet;
const SETTINGS = paths.settings;
const LOBBY = paths.server(Ids.UnitId.make("unt_3rjwbb"));
const ARENA = paths.server(Ids.UnitId.make("unt_9kzmcc"));

const shortened = (path: string) => path.replace("unt_", "");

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
    const fake = makeFakeHost("/settings?order=new");
    const router = createHistoryRouter(fake.host);
    const blocker = makeBlocker();
    router.setBlocker(blocker.capture);
    router.replaceView("tab", "yaml");
    expect(router.getSnapshot()).toBe("/settings?order=new&tab=yaml");
    router.replaceView("tab", null);
    expect(router.getSnapshot()).toBe("/settings?order=new");
    expect(blocker.current()).toBeNull();
    router.navigate(SETTINGS);
    expect(blocker.current()).not.toBeNull();
  });

  it("guards browser Back and Forward when unsaved work is active", () => {
    const fake = makeFakeHost(FLEET);
    const router = createHistoryRouter(fake.host);
    const seen: string[] = [];
    const unsubscribe = router.subscribe(() => seen.push(router.getSnapshot()));

    router.navigate(ARENA);
    router.navigate(`${ARENA}/files`);
    expect(router.getSnapshot()).toBe(`${ARENA}/files`);

    const blocker = makeBlocker();
    router.setBlocker(blocker.capture);

    // User clicks browser Back: route stays on files and URL bounces back.
    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe(`${ARENA}/files`);
    expect(fake.browserPath()).toBe(shortened(`${ARENA}/files`));
    expect(blocker.current()).not.toBeNull();

    // User clicks "Keep editing": stays on files.
    blocker.clear();
    expect(router.getSnapshot()).toBe(`${ARENA}/files`);

    // User clicks Back again and chooses "Discard changes".
    fake.host.history.go(-1);
    expect(blocker.current()).not.toBeNull();
    router.setBlocker(null);
    blocker.run();
    expect(router.getSnapshot()).toBe(ARENA);
    expect(fake.browserPath()).toBe(shortened(ARENA));

    // Forward button is preserved and also guarded when a blocker is active.
    router.setBlocker(blocker.capture);
    fake.host.history.go(1);
    expect(router.getSnapshot()).toBe(ARENA);
    expect(fake.browserPath()).toBe(shortened(ARENA));
    router.setBlocker(null);
    blocker.run();
    expect(router.getSnapshot()).toBe(`${ARENA}/files`);
    expect(fake.browserPath()).toBe(shortened(`${ARENA}/files`));

    unsubscribe();
  });

  it("replays discard cleanly even if confirmed before an async bounce popstate settles", () => {
    const fake = makeFakeHost(FLEET, true);
    const router = createHistoryRouter(fake.host);
    router.navigate(`${ARENA}/files`);

    const blocker = makeBlocker();
    router.setBlocker(blocker.capture);

    // Trigger Back (async popstate).
    fake.host.history.go(-1);
    fake.flushPops();
    // Note: bounce history.go(+1) queued a second popstate; do not flush yet!
    expect(router.getSnapshot()).toBe(`${ARENA}/files`);
    expect(blocker.current()).not.toBeNull();

    // Confirm discard before the bounce popstate has been delivered.
    router.setBlocker(null);
    blocker.run();
    fake.flushPops();

    expect(router.getSnapshot()).toBe(FLEET);
    expect(fake.browserPath()).toBe(FLEET);
  });

  it("drops a held Back once the page leaves unguarded, such as after a delete", () => {
    const fake = makeFakeHost(FLEET);
    const router = createHistoryRouter(fake.host);
    router.navigate(SETTINGS);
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
  const FILES = `${ARENA}/files`;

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
    const opened = open(FLEET);
    opened.router.navigate(LOBBY);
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
    expect(fake.browserPath()).toBe(shortened(FILES));
  });

  it("asks once about a draft through two quick Backs, then goes where the first one led", () => {
    const { fake, router, settle } = openFiles();
    const blocker = makeBlocker();
    router.setBlocker(blocker.capture);
    fake.host.history.go(-1);
    fake.host.history.go(-1);
    settle();
    expect(fake.browserPath()).toBe(shortened(FILES));
    router.setBlocker(null);
    blocker.run();
    settle();
    expect(router.getSnapshot()).toBe(LOBBY);
    expect(fake.browserPath()).toBe(shortened(LOBBY));
  });

  it("leaves unguarded from the right entry while a held Back is still being undone", () => {
    const { fake, router, settle } = openFiles();
    const blocker = makeBlocker();
    router.setBlocker(blocker.capture);
    fake.host.history.go(-1);
    fake.landNext();
    router.navigate(SETTINGS, { unguarded: true });
    blocker.run();
    settle();
    expect(router.getSnapshot()).toBe(SETTINGS);
    expect(fake.browserPath()).toBe(SETTINGS);
    expect(fake.beneath()).toBe(3);
    router.setBlocker(null);
    fake.host.history.go(-1);
    settle();
    expect(router.getSnapshot()).toBe(FILES);
  });

  it("asks about a draft begun after the browser dropped a step that was let go", () => {
    const { fake, router, settle } = openFiles();
    router.up(LOBBY);
    fake.dropPops();
    const blocker = makeBlocker();
    router.setBlocker(blocker.capture);
    fake.host.history.go(-1);
    settle();
    expect(blocker.current()).not.toBeNull();
    expect(router.getSnapshot()).toBe(FILES);
  });

  it("asks about a draft begun while leaving a deleted server, and still never lands on it", () => {
    const { router, settle } = open(LOBBY);
    router.navigate(`${LOBBY}/files`);
    router.leave((place) => place.startsWith(LOBBY), FLEET, { unguarded: true });
    const blocker = makeBlocker();
    router.setBlocker(blocker.capture);
    settle();
    expect(blocker.current()).not.toBeNull();
    blocker.run();
    settle();
    expect(router.getSnapshot()).toBe(FLEET);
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
    expect(fake.browserPath()).toBe(shortened(FILES));
    router.setBlocker(null);
    router.up(LOBBY);
    settle();
    expect(router.getSnapshot()).toBe(LOBBY);
    expect(fake.browserPath()).toBe(shortened(LOBBY));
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
    expect(router.getSnapshot()).toBe(LOBBY);
    expect(fake.browserPath()).toBe(shortened(LOBBY));
    expect(fake.beneath()).toBe(beneath - 1);
  });

  it("keeps a navigation asked for while the browser fails to come back", () => {
    const { fake, router, settle } = openFiles();
    const release = router.holdBack(() => {});
    fake.host.history.go(-1);
    fake.landNext();
    release();
    router.navigate(SETTINGS, { unguarded: true });
    never(fake);
    settle();
    expect(router.getSnapshot()).toBe(SETTINGS);
    expect(fake.browserPath()).toBe(SETTINGS);
  });

  it("leaves a stack for home, and lets a later Back be when the browser drops that", () => {
    const { fake, router, settle } = open(LOBBY);
    const within = (place: string) => place.startsWith(LOBBY);
    router.navigate(`${LOBBY}/files`);
    router.leave(within, FLEET, { unguarded: true });
    never(fake);
    router.navigate(SETTINGS);
    fake.host.history.go(-1);
    settle();
    expect(router.getSnapshot()).toBe(`${LOBBY}/files`);
    router.leave(within, FLEET, { unguarded: true });
    settle();
    expect(router.getSnapshot()).toBe(FLEET);
    expect(fake.beneath()).toBe(0);
  });

  it("still leaves for home when the browser takes a second to step back", () => {
    const { fake, router } = open(LOBBY);
    router.navigate(`${LOBBY}/files`);
    router.leave((place) => place.startsWith(LOBBY), FLEET, { unguarded: true });
    vi.advanceTimersByTime(1_100);
    fake.flushPops();
    expect(router.getSnapshot()).toBe(FLEET);
  });

  it("asks about the draft beneath once the one over it is discarded", () => {
    const { fake, router, settle } = openFiles();
    const file = makeBlocker();
    const dialog = makeBlocker();
    router.setBlocker(dialog.capture);
    router.navigate(SETTINGS);
    router.setBlocker(file.capture);
    dialog.run();
    settle();
    expect(router.getSnapshot()).toBe(FILES);
    expect(file.current()).not.toBeNull();
    router.setBlocker(null);
    file.run();
    settle();
    expect(router.getSnapshot()).toBe(SETTINGS);
    expect(fake.browserPath()).toBe(SETTINGS);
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
    expect(router.getSnapshot()).toBe(LOBBY);
    expect(fake.browserPath()).toBe(shortened(LOBBY));

    router.navigate(FILES);
    router.setBlocker((proceed) => {
      release = proceed;
    });
    router.up(LOBBY);
    router.setBlocker(null);
    release();
    release();
    settle();
    expect(router.getSnapshot()).toBe(LOBBY);
    expect(fake.beneath()).toBe(1);
  });
});

describe("places in history", () => {
  it("keeps a screen's sections in one entry, so one Back leaves the screen", () => {
    const fake = makeFakeHost(FLEET);
    const router = createHistoryRouter(fake.host);
    router.navigate(ARENA);
    for (const tab of ["console", "files", "console"])
      router.navigate(`${ARENA}/${tab}`, { replace: true });
    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe(FLEET);
    expect(router.entry()).toMatchObject({ idx: 0, kind: "pop", animated: false });
  });

  it("goes Up by going back to the parent beneath, on the section it was left on", () => {
    const fake = makeFakeHost(FLEET);
    const router = createHistoryRouter(fake.host);
    router.navigate(LOBBY);
    router.navigate(`${LOBBY}/console`, { replace: true });
    router.navigate(`${ARENA}/console`);
    router.up(LOBBY);
    expect(router.getSnapshot()).toBe(`${LOBBY}/console`);
    expect(router.entry().kind).toBe("pop");
    // Back from the parent reaches Fleet, never the server Up left.
    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe(FLEET);
    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe(FLEET);
  });

  it("goes Up from a deep link in place, so Back then leaves the panel", () => {
    const fake = makeFakeHost(`${ARENA}/console`);
    const router = createHistoryRouter(fake.host);
    router.up(LOBBY);
    expect(router.getSnapshot()).toBe(LOBBY);
    expect(fake.beneath()).toBe(0);
    expect(router.entry()).toMatchObject({ idx: 0, kind: "pop", animated: false });
  });

  it("goes Up a folder by its address, since a server's folders are all one screen", () => {
    const files = `${ARENA}/files`;
    const fake = makeFakeHost(LOBBY);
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
    router.up(LOBBY);
    expect(router.getSnapshot()).toBe(LOBBY);
  });

  it("remembers the places beneath an entry through a reload, twenty at most", () => {
    const fake = makeFakeHost(FLEET);
    const first = createHistoryRouter(fake.host);
    for (let index = 0; index < 25; index += 1) first.navigate(`${ARENA}?n=${index}`);
    first.navigate(ARENA);
    const reloaded = createHistoryRouter(fake.host);
    expect(reloaded.getSnapshot()).toBe(ARENA);
    expect(fake.browserState()).toMatchObject({
      idx: 26,
      trail: Array.from({ length: 20 }, (_, index) => `${ARENA}?n=${index + 5}`),
    });
    // Fleet fell off the trail, so Up to it replaces.
    reloaded.up(FLEET);
    expect(fake.beneath()).toBe(26);
  });

  it("switches roots: pushed from Fleet, kept when already there, back to one beneath", () => {
    const fake = makeFakeHost(FLEET);
    const router = createHistoryRouter(fake.host);
    router.switchRoot(SETTINGS);
    expect(fake.beneath()).toBe(1);
    router.switchRoot(SETTINGS);
    expect(fake.beneath()).toBe(1);
    router.navigate(ARENA);
    router.switchRoot(FLEET);
    expect(router.getSnapshot()).toBe(FLEET);
    expect(fake.beneath()).toBe(0);
  });

  it("closes an overlay on Back and stays, and Forward never reopens it", () => {
    const fake = makeFakeHost(FLEET);
    const router = createHistoryRouter(fake.host);
    router.navigate(ARENA);
    let closed = 0;
    const release = router.holdBack(() => {
      closed += 1;
    });
    fake.host.history.go(-1);
    expect(closed).toBe(1);
    expect(router.getSnapshot()).toBe(ARENA);
    expect(fake.browserPath()).toBe(shortened(ARENA));
    release();
    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe(FLEET);
    expect(closed).toBe(1);
  });

  it("says when the browser already animated the step back", () => {
    const fake = makeFakeHost(FLEET);
    const router = createHistoryRouter(fake.host);
    router.navigate(ARENA);
    fake.swipeBack();
    expect(router.entry()).toMatchObject({ idx: 0, kind: "pop", animated: true });
    router.navigate(ARENA);
    expect(router.entry().animated).toBe(false);
  });

  it("names each screen kept in history, and tells which one is left", () => {
    const fake = makeFakeHost(FLEET);
    const router = createHistoryRouter(fake.host);
    const left: Array<string> = [];
    router.onLeave((id) => left.push(id));
    const fleet = router.entry().id;
    router.navigate(ARENA);
    const server = router.entry().id;
    router.navigate(`${ARENA}/files`, { replace: true });
    expect(router.entry().id).toBe(server);
    fake.host.history.go(-1);
    expect(router.entry().id).toBe(fleet);
    expect(left).toEqual([fleet, server, server]);
    // Another load of the panel in this tab starts at the same index, and is another place.
    expect(createHistoryRouter(makeFakeHost(FLEET).host).entry().id).not.toBe(fleet);
  });

  it("keeps nothing of the screen Up takes the place of", () => {
    const fake = makeFakeHost(ARENA);
    const router = createHistoryRouter(fake.host);
    const server = router.entry().id;
    router.up(LOBBY);
    expect(router.entry().id).not.toBe(server);
  });

  it("goes back Up to Fleet when it was opened at the root", () => {
    const fake = makeFakeHost("/");
    const router = createHistoryRouter(fake.host);
    router.navigate(LOBBY);
    router.up(FLEET);
    expect(fake.beneath()).toBe(0);
    expect(router.getSnapshot()).toBe("/");
    router.navigate(SETTINGS);
    router.switchRoot(FLEET);
    expect(fake.beneath()).toBe(0);
    // Already there: nothing to stack.
    router.switchRoot(FLEET);
    expect(fake.beneath()).toBe(0);
  });

  it("goes Up past an entry that was replaced after the ones above it", () => {
    const fake = makeFakeHost(LOBBY);
    const router = createHistoryRouter(fake.host);
    router.navigate(ARENA);
    fake.host.history.go(-1);
    router.up(FLEET);
    fake.host.history.go(1);
    expect(router.getSnapshot()).toBe(ARENA);
    router.up(LOBBY);
    expect(router.getSnapshot()).toBe(LOBBY);
  });

  it("still goes Up past a replaced entry after a reload", () => {
    const fake = makeFakeHost(LOBBY);
    const router = createHistoryRouter(fake.host);
    router.navigate(ARENA);
    fake.host.history.go(-1);
    router.up(FLEET);
    fake.host.history.go(1);
    const reloaded = createHistoryRouter(fake.host);
    reloaded.up(LOBBY);
    expect(reloaded.getSnapshot()).toBe(LOBBY);
  });

  it("goes Up once for a double tap", () => {
    const fake = makeFakeHost(FLEET, true);
    const router = createHistoryRouter(fake.host);
    router.navigate(LOBBY);
    router.navigate(ARENA);
    router.up(LOBBY);
    router.up(LOBBY);
    fake.flushPops();
    expect(router.getSnapshot()).toBe(LOBBY);
  });

  it("goes back to a section left just beneath instead of keeping it twice", () => {
    const fake = makeFakeHost(FLEET);
    const router = createHistoryRouter(fake.host);
    router.navigate(ARENA);
    router.navigate(`${ARENA}/console`);
    router.navigate(ARENA, { replace: true });
    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe(FLEET);
  });
});

describe("navigating by query alone", () => {
  const files = `${ARENA}/files`;

  it("changes the snapshot when only `?path=` changes, and reads path and query apart", () => {
    const fake = makeFakeHost(files);
    const router = createHistoryRouter(fake.host);
    const seen: string[] = [];
    const unsubscribe = router.subscribe(() => seen.push(router.getSnapshot()));

    router.navigate(`${files}?path=%2Fdata`);
    router.navigate(`${files}?path=%2Fdata%2Fworld`);
    expect(seen).toEqual([`${files}?path=%2Fdata`, `${files}?path=%2Fdata%2Fworld`]);
    expect(pathOf(router.getSnapshot())).toBe(files);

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
    expect(fake.browserUrl()).toBe(shortened(`${files}?path=%2Fdata`));

    router.setBlocker(null);
    blocker.run();
    expect(router.getSnapshot()).toBe(files);
    expect(fake.browserUrl()).toBe(shortened(files));
  });
});

describe("dropping a setup link's fragment", () => {
  it("keeps the query and the entry's place in history", () => {
    const fake = makeFakeHost("/settings?view=review#code=boot.abc");
    const router = createHistoryRouter(fake.host);
    router.getSnapshot();
    router.dropHash();
    expect(fake.browserUrl()).toBe("/settings?view=review");
    expect(fake.browserState()).toMatchObject({ idx: 0, trail: [] });
  });

  it("numbers a fragment pasted into an open tab after the entry before it, so Back still works", () => {
    const fake = makeFakeHost("/settings?view=review");
    const router = createHistoryRouter(fake.host);
    router.navigate(LOBBY);
    router.navigate("/settings?view=review");
    // The browser opens a new, stateless entry for a fragment typed into the address bar.
    fake.host.history.pushState(null, "", "/settings?view=review#code=boot.new");
    router.dropHash();
    expect(fake.browserUrl()).toBe("/settings?view=review");
    const beneath = ["/settings?view=review", LOBBY, "/settings?view=review"];
    expect(fake.browserState()).toMatchObject({ idx: 3, trail: beneath });

    router.navigate(ARENA);
    expect(fake.browserState()).toMatchObject({
      idx: 4,
      trail: [...beneath, "/settings?view=review"],
    });
    fake.host.history.go(-1);
    expect(router.getSnapshot()).toBe("/settings?view=review");
    fake.host.history.go(-2);
    expect(router.getSnapshot()).toBe(LOBBY);
  });
});

describe("a place that Back passes", () => {
  it("carries Back on past a place the shell does not stop at, but never out of the panel", () => {
    const { host, flushPops } = makeFakeHost(FLEET, true);
    const router = createHistoryRouter(host);
    router.navigate(SETTINGS);
    router.navigate(LOBBY);
    router.setPassed((location) => pathOf(location) === SETTINGS);
    host.history.go(-1);
    flushPops();
    expect(router.getSnapshot()).toBe(FLEET);
    expect(router.entry()).toMatchObject({ idx: 0, kind: "pop" });
    // Forward stops there, as does a Back with nothing of the panel beneath.
    host.history.go(1);
    flushPops();
    expect(router.getSnapshot()).toBe(SETTINGS);

    const linked = makeFakeHost(SETTINGS, true);
    const alone = createHistoryRouter(linked.host);
    alone.navigate(LOBBY);
    alone.setPassed((location) => pathOf(location) === SETTINGS);
    linked.host.history.go(-1);
    linked.flushPops();
    expect(alone.getSnapshot()).toBe(SETTINGS);
  });
});
