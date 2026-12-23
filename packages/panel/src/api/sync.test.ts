/**
 * What the event stream promises a screen, checked against a fake node whose every read answers
 * with the cursor it was read at and data that depends on the events aimed at it: once the events,
 * reads and clicks stop, every query on screen holds what the node holds now (or a refusal read
 * after the newest event aimed at it), and no Load more is lost.
 */
import {
  InfiniteQueryObserver,
  QueryClient,
  QueryObserver,
  type QueryKey,
} from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "./client.ts";
import { applyEvent } from "./events.ts";
import { keys } from "./keys.ts";
import { ProblemError, refused } from "./problem.ts";
import { aimAt, SPELL_MS } from "./sync.ts";

const UNIT = "unt_01";
const PROJECT = "prj_01";
const PATH = { orgId: "org_01", projectId: PROJECT, unitId: UNIT };
const AT = "2026-12-20T00:00:00.000Z";

/** The views of one server a screen can hold, and whether each is a list of pages. */
const VIEWS = {
  unit: { key: keys.unit(UNIT), paged: false },
  list: { key: keys.units(PROJECT), paged: false },
  runs: { key: keys.unitRuns(UNIT), paged: true },
  operations: { key: [...keys.operations(`unit:${UNIT}`), "all"], paged: true },
  stuck: { key: [...keys.operations(`project:${PROJECT}`), "needs_attention"], paged: true },
  history: { key: [...keys.history(`unit:${UNIT}`), {}], paged: true },
  // A file listing says nothing of when it was read: only timing can keep it.
  files: { key: keys.files(UNIT, "/data"), paged: false },
} as const satisfies Record<string, { readonly key: QueryKey; readonly paged: boolean }>;
type View = keyof typeof VIEWS;
const NAMES: ReadonlyArray<View> = [
  "unit",
  "list",
  "runs",
  "operations",
  "stuck",
  "history",
  "files",
];
const CURSORLESS: ReadonlySet<View> = new Set(["files"]);

const PAGES = 3;

const KINDS = ["unit.state", "operation.changed", "operation.failed", "history.appended"] as const;
type Kind = (typeof KINDS)[number];

/** The views each event changes on the node: what the panel must show at or past it. */
const AIMED: Readonly<Record<Kind, ReadonlyArray<View>>> = {
  "unit.state": ["unit", "list", "runs"],
  "operation.changed": ["unit", "list", "operations", "stuck", "files"],
  "operation.failed": ["unit", "list", "operations", "stuck", "files"],
  "history.appended": ["history"],
};

/** `pathed`: from a node that names the event's path, so the panel can aim at exact queries. */
const eventOf = (
  kind: Kind,
  seq: number,
  pathed = true,
  epoch = 1,
): Extract<Schemas["Event"], { readonly id: string }> => {
  const common = {
    id: `b${epoch}:${seq}`,
    at: AT,
    revision: null,
    ...(pathed ? { path: PATH } : {}),
  };
  switch (kind) {
    case "unit.state":
      return {
        ...common,
        type: "unit.state",
        resourceId: UNIT,
        scope: `unit:${UNIT}`,
        data: { state: "running", cause: null },
      };
    case "operation.changed":
    case "operation.failed":
      return {
        ...common,
        type: "operation.changed",
        resourceId: "op_01",
        scope: `unit:${UNIT}`,
        data: {
          state: kind === "operation.failed" ? "failed" : "done",
          currentStep: null,
          steps: [],
        },
      };
    case "history.appended":
      return {
        ...common,
        type: "history.appended",
        resourceId: null,
        scope: `unit:${UNIT}`,
        data: { entryId: "his_01" },
      };
  }
};

interface Read {
  readonly view: View;
  readonly page: number;
  /** The node's newest event when the request left: its answer is read at or after it. */
  readonly from: number;
  readonly answer: (at: number) => void;
  /** Fails it as read at `at`: 0 for a cut connection, 503 for a node in trouble, 404 for a refusal. */
  readonly fail: (status: number, at: number) => void;
}

/** A failed read, which says when the node read it. */
class Failed extends ProblemError {
  readonly readAt: number;
  constructor(status: number, readAt: number) {
    super(undefined, status);
    this.readAt = readAt;
  }
}

interface Page {
  readonly cursor?: string;
  /** When the fake node read it, whether or not the answer says so. */
  readonly readAt: number;
  /** How many of the events aimed at the view it holds: what a screen would show. */
  readonly version: number;
  readonly page: number;
  readonly nextBefore: number | null;
}

/** A node, a panel's query cache and the observers of the views on its screen. */
const panel = () => {
  // As the panel's client: a refusal is final, anything else is tried twice more.
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: (count, error) => !refused(error) && count < 2,
        retryDelay: 10,
        staleTime: 15_000,
      },
    },
  });
  /**
   * `clicked`: reads Load more cut short, as it does a refetch in flight to read its page. `left`:
   * reads cut short by leaving their view. Every other abort would be the stream's doing.
   */
  const node = { seq: 1, epoch: 1, aborted: 0, clicked: 0, left: 0, requests: 0 };
  const waiting: Array<Read> = [];
  const newest = new Map<View, number>();
  /** The events aimed at each view, by sequence: what its data depends on. */
  const changes = new Map<View, Array<number>>();
  const versionOf = (view: View, at: number) =>
    (changes.get(view) ?? []).filter((seq) => seq <= at).length;
  const clicks = new Map<View, number>();
  const observers = new Map<View, QueryObserver<Page>>();
  const lists = new Map<
    View,
    InfiniteQueryObserver<Page, Error, { pages: Array<Page> }, QueryKey, number>
  >();
  const stops = new Map<View, () => void>();

  const drop = (read: Read) => {
    const at = waiting.indexOf(read);
    if (at !== -1) waiting.splice(at, 1);
    return at !== -1;
  };

  const ask =
    (view: View) =>
    ({ signal, pageParam }: { signal: AbortSignal; pageParam?: unknown }) =>
      new Promise<Page>((resolve, reject) => {
        node.requests += 1;
        const page = typeof pageParam === "number" ? pageParam : 1;
        const read: Read = {
          view,
          page,
          from: node.seq,
          answer: (at) =>
            resolve({
              ...(CURSORLESS.has(view) ? {} : { cursor: `b${node.epoch}:${at}` }),
              readAt: at,
              version: versionOf(view, at),
              page,
              nextBefore: page < PAGES ? page + 1 : null,
            }),
          fail: (status, at) => reject(new Failed(status, at)),
        };
        waiting.push(read);
        // A list's pages share one signal: only a read still out is cut short.
        signal.addEventListener("abort", () => {
          if (drop(read)) node.aborted += 1;
          reject(signal.reason);
        });
      });

  const mount = (view: View) => {
    if (observers.has(view) || lists.has(view)) return;
    const { key, paged } = VIEWS[view];
    if (paged) {
      const list = new InfiniteQueryObserver<Page, Error, { pages: Array<Page> }, QueryKey, number>(
        client,
        {
          queryKey: key,
          initialPageParam: 1,
          getNextPageParam: (last) => last.nextBefore ?? undefined,
          queryFn: ask(view),
        },
      );
      lists.set(view, list);
      stops.set(
        view,
        list.subscribe(() => undefined),
      );
    } else {
      const observer = new QueryObserver<Page>(client, { queryKey: key, queryFn: ask(view) });
      observers.set(view, observer);
      stops.set(
        view,
        observer.subscribe(() => undefined),
      );
    }
  };

  /** Leaves the view, as switching filters or screens does: its fetch is cut short. */
  const unmount = (view: View) => {
    // Leaving drops a page still loading: the click is gone with the view.
    clicks.delete(view);
    const before = node.aborted;
    stops.get(view)?.();
    node.left += node.aborted - before;
    stops.delete(view);
    observers.delete(view);
    lists.delete(view);
  };

  /** The node stops and starts again: reads out are cut, a new boot numbers on, the stream resets. */
  const reboot = () => {
    for (const read of waiting.slice()) {
      drop(read);
      read.fail(0, read.from);
    }
    node.epoch += 1;
    for (const view of NAMES) newest.set(view, node.seq);
    applyEvent(
      client,
      "reset",
      { type: "reset", data: { reason: "boot_epoch_mismatch", buildId: "same" } },
      () => false,
    );
  };

  /** `heard`: the event of a commit the node already made, rather than of a new one. */
  const emit = (kind: Kind, pathed = true, heard = false) => {
    if (!heard) node.seq += 1;
    for (const view of AIMED[kind]) {
      newest.set(view, node.seq);
      changes.set(view, [...(changes.get(view) ?? []), node.seq]);
    }
    const event = eventOf(kind, node.seq, pathed, node.epoch);
    applyEvent(client, event.type, event);
  };

  /** Load more on a list that shows the button, as the screen does: it hides while a page loads. */
  const click = (view: View) => {
    const list = lists.get(view);
    if (list === undefined) return false;
    const result = list.getCurrentResult();
    if (!result.hasNextPage || result.isFetchingNextPage || result.data === undefined) return false;
    clicks.set(view, Math.max(clicks.get(view) ?? 1, result.data.pages.length + 1));
    // What the click itself cuts short, as it does a refetch in flight.
    const before = node.aborted;
    void list.fetchNextPage();
    node.clicked += node.aborted - before;
    return true;
  };

  const land = async (read: Read, at: number) => {
    drop(read);
    read.answer(at);
    await vi.advanceTimersByTimeAsync(0);
  };

  const fail = async (read: Read, status: number, at: number) => {
    // A page that fails shows its failure, not the page asked for.
    if (read.page > 1) clicks.delete(read.view);
    drop(read);
    read.fail(status, at);
    await vi.advanceTimersByTimeAsync(0);
  };

  /** Answers everything still asked, read now, and lets every timer run, until nothing moves. */
  const settle = async () => {
    for (let round = 0; round < 200; round += 1) {
      await vi.advanceTimersByTimeAsync(1000);
      if (waiting.length === 0) return;
      // Landing a read takes it off the list, so walk a copy.
      for (const read of waiting.slice()) await land(read, node.seq);
    }
    throw new Error("the panel never stops reading");
  };

  const pagesOf = (view: View): ReadonlyArray<Page> => {
    const list = lists.get(view)?.getCurrentResult().data;
    const one = observers.get(view)?.getCurrentResult().data;
    return list === undefined ? (one === undefined ? [] : [one]) : list.pages;
  };
  const cursorsOf = (view: View) => pagesOf(view).map((page) => page.readAt);
  const versionsOf = (view: View) => pagesOf(view).map((page) => page.version);

  /** Every view on screen read at or past the newest event aimed at it, with every page asked for. */
  const problems = () => {
    const found: Array<string> = [];
    for (const view of mounted()) {
      const wantedAt = newest.get(view) ?? 0;
      const result = (lists.get(view) ?? observers.get(view))?.getCurrentResult();
      // A refusal is the node's word only if it was read after the newest event aimed at the view.
      if (result?.status === "error") {
        const readAt = result.error instanceof Failed ? result.error.readAt : -1;
        if (readAt < wantedAt) found.push(`${view} refused at ${readAt}, behind event ${wantedAt}`);
        continue;
      }
      const shown = versionsOf(view);
      const now = versionOf(view, node.seq);
      if (shown.some((version) => version !== now)) {
        found.push(`${view} shows changes ${shown.join(",")} of ${now}`);
      }
      const cursors = cursorsOf(view);
      const oldest = Math.min(...cursors);
      const wanted = newest.get(view) ?? 0;
      if (cursors.length === 0) found.push(`${view} holds nothing`);
      else if (oldest < wanted) found.push(`${view} read at ${oldest}, behind event ${wanted}`);
      const asked = clicks.get(view) ?? 1;
      if (cursors.length < Math.min(asked, PAGES)) {
        found.push(`${view} shows ${cursors.length} pages of the ${asked} asked for`);
      }
    }
    return found;
  };

  const mounted = () => [...observers.keys(), ...lists.keys()];

  const end = () => {
    for (const stop of stops.values()) stop();
    client.clear();
  };

  return {
    client,
    node,
    waiting,
    mounted,
    mount,
    unmount,
    reboot,
    fail,
    emit,
    click,
    land,
    settle,
    cursorsOf,
    problems,
    end,
  };
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a screen kept by the stream", () => {
  it("reads a server's list again for an operation whatever its kind, as a backup that clears a failed setup", async () => {
    const screen = panel();
    screen.mount("list");
    await screen.settle();
    screen.emit("operation.changed");
    await screen.settle();
    expect(screen.problems()).toEqual([]);
    screen.end();
  });

  it("reads again a filtered operation list whose first read was out when the operation changed", async () => {
    const screen = panel();
    screen.mount("stuck");
    const first = screen.waiting[0];
    screen.emit("operation.changed");
    if (first !== undefined) await screen.land(first, first.from);
    await screen.settle();
    expect(screen.problems()).toEqual([]);
    screen.end();
  });

  it("reads a server's views again when its setup fails a second time, with another reason", async () => {
    const screen = panel();
    screen.mount("unit");
    screen.mount("list");
    await screen.settle();
    screen.emit("operation.failed");
    await screen.settle();
    screen.emit("operation.failed");
    await screen.settle();
    expect(screen.problems()).toEqual([]);
    screen.end();
  });

  it("reads again a first load that left before the event and answers after it", async () => {
    const screen = panel();
    screen.mount("unit");
    const first = screen.waiting[0];
    screen.emit("unit.state");
    if (first !== undefined) await screen.land(first, first.from);
    await screen.settle();
    expect(screen.problems()).toEqual([]);
    expect(screen.cursorsOf("unit")).toEqual([2]);
    screen.end();
  });

  it("keeps the page asked for and reads every page anew, for an event during Load more", async () => {
    const screen = panel();
    screen.mount("runs");
    await screen.settle();
    expect(screen.click("runs")).toBe(true);
    const more = screen.waiting[0];
    screen.emit("unit.state");
    if (more !== undefined) await screen.land(more, more.from);
    await screen.settle();
    expect(screen.problems()).toEqual([]);
    expect(screen.cursorsOf("runs")).toHaveLength(2);
    screen.end();
  });

  it("reads the first pages anew when Load more cuts short the refetch an event started", async () => {
    const screen = panel();
    screen.mount("runs");
    await screen.settle();
    screen.emit("unit.state");
    expect(screen.click("runs")).toBe(true);
    await screen.settle();
    expect(screen.problems()).toEqual([]);
    expect(screen.cursorsOf("runs")).toHaveLength(2);
    screen.end();
  });
});

/** Mulberry32: the same seed always plays the same story, so a failure names one to replay. */
const random = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
};

const pick = <T>(next: () => number, from: ReadonlyArray<T>): T | undefined =>
  from[Math.floor(next() * from.length)];

type Screen = ReturnType<typeof panel>;

/** A change made here: its answer and its event, in either order. */
const changeHere = (screen: Screen, kind: Kind, answerFirst: boolean) => {
  screen.node.seq += 1;
  const answered = () =>
    void aimAt(
      screen.client,
      AIMED[kind].map((view) => VIEWS[view].key),
      null,
    );
  if (answerFirst) answered();
  screen.emit(kind, true, true);
  if (!answerFirst) answered();
};

/** What may happen next, and how often, out of 100. */
const STEPS: ReadonlyArray<readonly [number, (screen: Screen, next: () => number) => unknown]> = [
  [15, (screen, next) => mapped(pick(next, NAMES), screen.mount)],
  // Now and then from a node too old to name the path.
  [20, (screen, next) => mapped(pick(next, KINDS), (kind) => screen.emit(kind, next() < 0.8))],
  [
    5,
    (screen, next) => mapped(pick(next, KINDS), (kind) => changeHere(screen, kind, next() < 0.5)),
  ],
  [
    35,
    (screen, next) =>
      mapped(pick(next, screen.waiting), (read) =>
        screen.land(read, read.from + Math.floor(next() * (screen.node.seq - read.from + 1))),
      ),
  ],
  [10, (screen, next) => mapped(pick(next, screen.mounted()), screen.click)],
  [15, (_, next) => vi.advanceTimersByTimeAsync(Math.floor(next() * 150))],
  // Leaving a view, as switching filters does: a mount later comes back to it.
  [5, (screen, next) => mapped(pick(next, screen.mounted()), screen.unmount)],
  // A read failing, read at any moment since its request: a node in trouble, or a refusal.
  [
    8,
    (screen, next) =>
      mapped(pick(next, screen.waiting), (read) =>
        screen.fail(
          read,
          next() < 0.5 ? 503 : 404,
          read.from + Math.floor(next() * (screen.node.seq - read.from + 1)),
        ),
      ),
  ],
  [1, (screen) => screen.reboot()],
];
const WEIGHT = STEPS.reduce((total, [weight]) => total + weight, 0);

const mapped = <T>(value: T | undefined, f: (value: T) => unknown) =>
  value === undefined ? undefined : f(value);

/**
 * One random story: mounts and leaves, events, answers and failures read at any moment since their
 * request, clicks, time, and now and then a reboot.
 */
const play = async (seed: number) => {
  const next = random(seed);
  const screen = panel();
  for (let step = 0; step < 60; step += 1) {
    let roll = next() * WEIGHT;
    const chosen = STEPS.find(([weight]) => (roll -= weight) < 0) ?? STEPS[0];
    if (chosen !== undefined) await chosen[1](screen, next);
  }
  await screen.settle();
  const found = screen.problems();
  const { aborted, clicked, left, requests } = screen.node;
  screen.end();
  return { found, aborted: aborted - clicked - left, requests };
};

describe("a view left or refused while an event is owed", () => {
  it("reads a list again when it comes back after being left during Load more and an event", async () => {
    const screen = panel();
    screen.mount("operations");
    await screen.settle();
    expect(screen.click("operations")).toBe(true);
    screen.emit("operation.changed");
    // Switching filters before the page lands cuts it short and puts the list back as it was.
    screen.unmount("operations");
    await vi.advanceTimersByTimeAsync(1000);
    screen.mount("operations");
    await screen.settle();
    expect(screen.problems()).toEqual([]);
    screen.end();
  });

  it("reads once more a refusal whose read predates the event that came while it was out", async () => {
    const screen = panel();
    screen.mount("files");
    const first = screen.waiting[0];
    // Another client creates the folder after the read and before its 404 arrives.
    screen.emit("operation.changed");
    if (first !== undefined) await screen.fail(first, 404, first.from);
    await screen.settle();
    expect(screen.problems()).toEqual([]);
    screen.end();
  });
});

describe("a change made here, then heard on the stream", () => {
  it("reads the list once when the change is answered before its event", async () => {
    const screen = panel();
    screen.mount("list");
    await screen.settle();
    const before = screen.node.requests;
    // The node commits the change and answers; its event follows on the stream.
    screen.node.seq += 1;
    void aimAt(screen.client, [keys.units(PROJECT)], null);
    screen.emit("unit.state", true, true);
    await screen.settle();
    expect(screen.problems()).toEqual([]);
    expect(screen.node.requests - before).toBe(1);
    expect(screen.node.aborted).toBe(0);
    screen.end();
  });

  it("reads the list twice, cutting neither short, when the event comes before the answer", async () => {
    const screen = panel();
    screen.mount("list");
    await screen.settle();
    const before = screen.node.requests;
    // The event's read is out when the answer comes; nothing in the answer says it saw the change.
    screen.node.seq += 1;
    screen.emit("unit.state", true, true);
    void aimAt(screen.client, [keys.units(PROJECT)], null);
    await screen.settle();
    expect(screen.problems()).toEqual([]);
    expect(screen.node.requests - before).toBe(2);
    expect(screen.node.aborted).toBe(0);
    screen.end();
  });

  it("answers a change made here only once a read that left after the answer has landed", async () => {
    const screen = panel();
    screen.mount("list");
    await screen.settle();
    // Events keep the list reading: one read is out when the change is answered.
    screen.emit("unit.state");
    const out = screen.waiting[0];
    screen.node.seq += 1;
    let shown: ReadonlyArray<number> | undefined;
    void aimAt(screen.client, [keys.units(PROJECT)], null).then(() => {
      shown = screen.cursorsOf("list");
    });
    if (out !== undefined) await screen.land(out, out.from);
    // What the change's caller looks for next is not in the read that left before it.
    expect(shown).toBeUndefined();
    const next = screen.waiting[0];
    if (next !== undefined) await screen.land(next, screen.node.seq);
    await vi.advanceTimersByTimeAsync(0);
    expect(shown).toEqual([screen.node.seq]);
    expect(screen.node.aborted).toBe(0);
    screen.end();
  });
});

describe("a node that changes something every few milliseconds", () => {
  it("reads a list about once per spell, the first events at once and the last one always", async () => {
    const screen = panel();
    screen.mount("list");
    await screen.settle();
    // Quiet for a while: the first event is read at once.
    await vi.advanceTimersByTimeAsync(SPELL_MS);
    const before = screen.node.requests;
    screen.emit("unit.state");
    expect(screen.node.requests - before).toBe(1);
    // Then an event every 20 ms for two seconds, on a node that answers within 5 ms.
    for (let tick = 0; tick < 100; tick += 1) {
      await vi.advanceTimersByTimeAsync(5);
      for (const read of screen.waiting.slice()) await screen.land(read, screen.node.seq);
      await vi.advanceTimersByTimeAsync(15);
      screen.emit("unit.state");
    }
    await screen.settle();
    expect(screen.problems()).toEqual([]);
    // A few at once after the quiet spell, then one per spell.
    expect(screen.node.requests - before).toBeLessThanOrEqual(2000 / SPELL_MS + 4);
    screen.end();
  });
});

describe("a wall clock stepped back while events keep coming", () => {
  it("keeps reading a list about once per spell", async () => {
    const screen = panel();
    screen.mount("list");
    await screen.settle();
    // A burst uses every read the list may start at once.
    for (let event = 0; event < 3; event += 1) {
      screen.emit("unit.state");
      for (const read of screen.waiting.slice()) await screen.land(read, screen.node.seq);
    }
    // The machine's clock is set ten minutes back, as a time sync does.
    vi.setSystemTime(Date.now() - 10 * 60_000);
    const before = screen.node.requests;
    screen.emit("unit.state");
    await vi.advanceTimersByTimeAsync(SPELL_MS);
    expect(screen.node.requests - before).toBe(1);
    screen.end();
  });
});

describe("a burst of events on a slow node", () => {
  it("reads each view once for the burst and once more for what came during it, aborting none", async () => {
    const screen = panel();
    screen.mount("list");
    await screen.settle();
    const before = screen.node.requests;
    // A node that takes 300 ms to answer, hearing an event every 150 ms: a reconcile starting servers.
    for (let event = 0; event < 6; event += 1) {
      screen.emit("unit.state");
      await vi.advanceTimersByTimeAsync(150);
      for (const read of screen.waiting.filter((each) => each.from <= screen.node.seq - 2)) {
        await screen.land(read, screen.node.seq);
      }
    }
    await screen.settle();
    expect(screen.problems()).toEqual([]);
    expect(screen.node.aborted).toBe(0);
    expect(screen.node.requests - before).toBeLessThanOrEqual(4);
    screen.end();
  });
});

describe("any interleaving of events, reads and clicks", () => {
  it("leaves every view on screen at or past the newest event aimed at it, and every page asked for", async () => {
    const failures: Array<string> = [];
    let aborts = 0;
    for (let seed = 1; seed <= 400; seed += 1) {
      const { found, aborted } = await play(seed);
      if (found.length > 0) failures.push(`seed ${seed}: ${found.join("; ")}`);
      aborts += aborted;
    }
    expect(failures.slice(0, 5)).toEqual([]);
    expect(aborts, "no read is cut short but by Load more or leaving").toBe(0);
  });
});
