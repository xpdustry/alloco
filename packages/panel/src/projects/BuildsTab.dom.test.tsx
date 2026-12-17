import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildQuery, buildsKey } from "../api/builds.ts";
import type { Schemas } from "../api/client.ts";
import { keys, roots } from "../api/keys.ts";
import { createQueryClient } from "../api/queryClient.ts";
import {
  answerChecks,
  json,
  press,
  rooted,
  setMobile,
  typed,
  unmountRoots,
  until,
} from "../test/dom.ts";
import { ADA } from "../test/fixtures.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { BuildsTab } from "./BuildsTab.tsx";

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";
const EPOCH = Date.parse("2026-12-09T12:00:00.000Z");

const idOf = (n: number) => `bld_${String(n).padStart(26, "0")}`;

/** Build `n`, made `n` minutes after the first; its ref says which it is. */
const build = (n: number, state: Schemas["BuildState"] = "failed"): Schemas["Build"] => ({
  id: idOf(n),
  projectId: PROJECT,
  repository: "https://github.com/acme/app",
  ref: `r${n}`,
  context: ".",
  dockerfile: "Dockerfile",
  integrationId: null,
  args: {},
  commit: null,
  imageId: null,
  imageBytes: null,
  imageAvailable: false,
  state,
  error: state === "failed" ? "exit 1" : null,
  operationId: `op_${String(n).padStart(26, "0")}`,
  actor: "system",
  createdAt: new Date(EPOCH + n * 60_000).toISOString(),
  finishedAt: state === "running" ? null : new Date(EPOCH + n * 60_000 + 1_000).toISOString(),
});

afterEach(async () => {
  await unmountRoots();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const builds = (count: number) => Array.from({ length: count }, (_, i) => build(count - i));

/** One page of `newestFirst`, as alloco answers a read of the list. */
const pageOf = (newestFirst: ReadonlyArray<Schemas["Build"]>, url: URL) => {
  const before = url.searchParams.get("before");
  const limit = Number(url.searchParams.get("limit") ?? 50);
  const from = before === null ? 0 : newestFirst.findIndex((each) => each.id === before) + 1;
  const page = from === 0 && before !== null ? [] : newestFirst.slice(from, from + limit);
  const more = from + limit < newestFirst.length;
  return { cursor: "c1", builds: page, nextBefore: more ? (page.at(-1)?.id ?? null) : null };
};

/** Holds that delay one answer each until they resolve. */
interface Holds {
  list: Promise<void> | null;
  build: Promise<void> | null;
}

const waited = async (holds: Holds, which: keyof Holds) => {
  const waiting = holds[which];
  holds[which] = null;
  if (waiting !== null) await waiting;
};

const renderTab = async () => {
  const client = createQueryClient({ retryDelay: 0 });
  const host = document.body.appendChild(document.createElement("div"));
  const root = rooted(host);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <BuildsTab org={ORG} project={PROJECT} />
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  return { host, client };
};

const mount = async (newestFirst: Array<Schemas["Build"]>) => {
  const sent: Array<string> = [];
  const holds: Holds = { list: null, build: null };
  let failing = 0;
  let limited = false;
  const list = async (url: URL) => {
    sent.push(`list ${url.search}`);
    if (failing > 0) {
      failing--;
      return json({ title: "Unavailable", status: 503 }, 503);
    }
    // Taken now, delivered once let go: as a slow answer would be.
    const answer = json(pageOf(newestFirst, url));
    if (!url.searchParams.has("before")) await waited(holds, "list");
    return answer;
  };
  const one = async (id: string) => {
    sent.push(`build ${id}`);
    await waited(holds, "build");
    if (limited) return json({ title: "Too many requests", status: 429 }, 429);
    const found = newestFirst.find((each) => each.id === id);
    return found === undefined
      ? json({ title: "Not found", status: 404 }, 404)
      : json({ cursor: "c1", build: found });
  };
  const rebuild = () => {
    const made = build(Number(newestFirst[0]?.ref.slice(1)) + 1, "running");
    newestFirst.unshift(made);
    return json({ operationId: made.operationId, buildId: made.id }, 202);
  };
  vi.stubGlobal("fetch", async (request: Request) => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/v1/checks") return answerChecks(request, () => true);
    if (path === `/v1/projects/${PROJECT}/builds`)
      return request.method === "POST" ? rebuild() : list(url);
    const read = /^\/v1\/builds\/([^/]+)(\/log)?$/u.exec(path);
    if (read?.[1] === undefined) return json({ cursor: "c1", integrations: [] });
    return read[2] === undefined
      ? one(read[1])
      : json({ entries: [], next: 0, epoch: "e1", reset: false, done: true });
  });
  const { host, client } = await renderTab();
  const rows = () => [...host.querySelectorAll('[aria-label="Build history"] > li')];
  const refs = () =>
    rows().map(
      (row) => /@ (r\d+)/u.exec(row.querySelector("button")?.getAttribute("aria-label") ?? "")?.[1],
    );
  const states = () =>
    rows().map((row) =>
      row.querySelector("button")?.getAttribute("aria-label")?.split(", ").at(-1),
    );
  const button = (name: string, within: ParentNode = document.body) =>
    [...within.querySelectorAll("button")].find((each) => each.textContent?.trim() === name);
  const more = () => button("Load more", host);
  const count = () => host.querySelector('[data-slot="card-title"]')?.parentElement?.textContent;
  const sheets = () => [...document.body.querySelectorAll('[role="dialog"]')];
  const open = (ref: string) =>
    press(
      rows()
        .find((row) =>
          row.querySelector("button")?.getAttribute("aria-label")?.includes(`@ ${ref},`),
        )
        ?.querySelector("button"),
    );
  return {
    client,
    refs,
    states,
    lists: () => sent.filter((each) => each.startsWith("list")).length,
    reads: (id: string) => sent.filter((each) => each === `build ${id}`).length,
    /** Whether a build's own read is refused for being asked too often. */
    limitBuilds: (on: boolean) => {
      limited = on;
    },
    failLists: (count: number) => {
      failing = count;
    },
    holdBuild: () => {
      const gate = Promise.withResolvers<void>();
      holds.build = gate.promise;
      return gate.resolve;
    },
    more,
    count,
    sheets,
    open,
    button,
    host,
    hold: () => {
      const gate = Promise.withResolvers<void>();
      holds.list = gate.promise;
      return gate.resolve;
    },
  };
};

const newest = (count: number, from: number) =>
  Array.from({ length: count }, (_, index) => `r${from - index}`);

const poll = () => act(() => vi.advanceTimersByTimeAsync(2_000));

describe("BuildsTab", () => {
  it("loads older builds a page at a time, the running one first", async () => {
    const node = [build(60, "running"), ...builds(59)];
    const tab = await mount(node);
    await until(() => expect(tab.refs()).toEqual(newest(25, 60)));
    expect(tab.count()).toContain("25+");
    await press(tab.more());
    await until(() => expect(tab.refs()).toEqual(newest(50, 60)));
    await press(tab.more());
    await until(() => expect(tab.refs()).toEqual(newest(60, 60)));
    expect(tab.more()).toBeUndefined();
    expect(tab.count()).toContain("60");
    expect(tab.count()).not.toContain("+");
  });

  it("takes in a new build without dropping or repeating the pages it holds", async () => {
    const node = builds(80);
    const tab = await mount(node);
    await until(() => expect(tab.refs()).toHaveLength(25));
    await press(tab.more());
    await until(() => expect(tab.refs()).toEqual(newest(50, 80)));
    node.unshift(build(81));
    await act(() => tab.client.invalidateQueries({ queryKey: roots.builds }));
    await until(() => expect(tab.refs()).toEqual(newest(50, 81)));
    await press(tab.more());
    await until(() => expect(tab.refs()).toEqual(newest(75, 81)));
  });

  it("keeps a refresh under way when Load more is pressed meanwhile", async () => {
    const node = builds(80);
    const tab = await mount(node);
    await until(() => expect(tab.refs()).toHaveLength(25));
    const release = tab.hold();
    node.unshift(build(81));
    const refreshing = tab.client.invalidateQueries({ queryKey: roots.builds });
    await until(() => expect(tab.more()?.disabled).toBe(true));
    await press(tab.more());
    release();
    await act(() => refreshing);
    await until(() => expect(tab.refs()).toEqual(newest(25, 81)));
    await press(tab.more());
    await until(() => expect(tab.refs()).toEqual(newest(50, 81)));
  });

  it("keeps a log open by its build as rows move, and never reopens one by itself", async () => {
    const node = builds(80);
    const tab = await mount(node);
    await until(() => expect(tab.refs()).toHaveLength(25));
    await tab.open("r56");
    await until(() => expect(tab.sheets()).toHaveLength(1));
    // A new build pushes r56 onto the unloaded second page, while its own read is slow.
    const release = tab.holdBuild();
    node.unshift(build(81));
    await act(() => tab.client.invalidateQueries({ queryKey: roots.builds }));
    await until(() => expect(tab.refs()).toEqual(newest(25, 81)));
    expect(tab.sheets()).toHaveLength(1);
    expect(tab.sheets()[0]?.textContent).toContain("r56");
    // Read alone now, it shows what the node says of it since.
    Object.assign(node.find((each) => each.ref === "r56") ?? {}, { error: "out of disk" });
    release();
    await until(() => expect(tab.sheets()[0]?.textContent).toContain("out of disk"));
    await press(tab.button("Close"));
    await until(() => expect(tab.sheets()).toHaveLength(0));
    await press(tab.more());
    await until(() => expect(tab.refs()).toEqual(newest(50, 81)));
    expect(tab.sheets()).toHaveLength(0);
  });

  it("opens the log of a build a rebuild started", async () => {
    const node = builds(30);
    const tab = await mount(node);
    await until(() => expect(tab.refs()).toHaveLength(25));
    await tab.open("r30");
    await until(() => expect(tab.sheets()).toHaveLength(1));
    const sheet = tab.sheets()[0];
    if (sheet === undefined) throw new Error("no sheet");
    await until(() => expect(tab.button("Rebuild", sheet)?.disabled).toBe(false));
    await press(tab.button("Rebuild", sheet));
    await until(() => expect(tab.sheets()[0]?.textContent).toContain("r31"));
    // Nothing of the build rebuilt stays beside the new one.
    expect(tab.sheets()[0]?.textContent).not.toContain("r30");
    expect(tab.sheets()[0]?.textContent).not.toContain("exit 1");
    node.shift();
    await act(() => tab.client.invalidateQueries({ queryKey: buildsKey(PROJECT) }));
    await until(() => expect(tab.sheets()[0]?.textContent).toContain("This build is gone"));
  });

  it("polls only the build still going, wherever it is loaded, and refreshes once it ends", async () => {
    vi.useFakeTimers();
    const node = builds(40);
    const stuck = node[30];
    if (stuck === undefined) throw new Error("no build");
    Object.assign(stuck, { state: "needs_attention", finishedAt: null, error: null });
    const tab = await mount(node);
    await until(() => expect(tab.refs()).toHaveLength(25));
    await press(tab.more());
    await until(() => expect(tab.refs()).toHaveLength(40));
    const listed = tab.lists();
    await poll();
    expect(tab.reads(stuck.id)).toBe(2);
    expect(tab.lists()).toBe(listed);
    Object.assign(stuck, { state: "cancelled", finishedAt: new Date(EPOCH).toISOString() });
    await poll();
    await until(() => expect(tab.host.textContent).not.toContain("Needs attention"));
    expect(tab.refs()).toEqual(newest(40, 40));
  });

  it("lets a refresh under way finish when Load more is pressed before it shows", async () => {
    const node = builds(80);
    const tab = await mount(node);
    await until(() => expect(tab.refs()).toHaveLength(25));
    const release = tab.hold();
    node.unshift(build(81));
    const refreshing = tab.client.invalidateQueries({ queryKey: roots.builds });
    // Pressed in the same tick: the button has not been told yet.
    expect(tab.more()?.disabled).toBe(false);
    await press(tab.more());
    release();
    await act(() => refreshing);
    await until(() => expect(tab.refs()).toEqual(newest(25, 81)));
  });

  it("catches up with a build that moved on while its list was refreshing", async () => {
    vi.useFakeTimers();
    const node = [build(1, "running")];
    const tab = await mount(node);
    await until(() => expect(tab.states()).toEqual(["Building"]));
    const release = tab.hold();
    // The builder resolves the commit: the next read of the build sees it, the list refreshes…
    Object.assign(node[0] ?? {}, { commit: "a".repeat(40) });
    await poll();
    await until(() => expect(tab.lists()).toBe(2));
    // …slowly, and the build fails meanwhile: that refresh brings an answer already old.
    const read = tab.reads(idOf(1));
    Object.assign(node[0] ?? {}, {
      state: "failed",
      error: "exit 1",
      finishedAt: new Date(EPOCH).toISOString(),
    });
    await poll();
    expect(tab.reads(idOf(1))).toBeGreaterThan(read);
    await act(async () => release());
    await poll();
    await until(() => expect(tab.states()).toEqual(["Failed"]));
  });

  it("catches up with a build that ended while its list could not be read", async () => {
    vi.useFakeTimers();
    const node = [build(1, "running")];
    const tab = await mount(node);
    await until(() => expect(tab.states()).toEqual(["Building"]));
    // The refresh and both its retries fail; the list answers again after.
    tab.failLists(3);
    Object.assign(node[0] ?? {}, {
      state: "failed",
      error: "exit 1",
      finishedAt: new Date(EPOCH).toISOString(),
    });
    await poll();
    await until(() => expect(tab.lists()).toBe(4));
    await poll();
    await until(() => expect(tab.states()).toEqual(["Failed"]));
  });

  it("stops offering actions on a build the node no longer shows", async () => {
    const node = builds(80);
    const tab = await mount(node);
    await until(() => expect(tab.refs()).toHaveLength(25));
    await tab.open("r56");
    await until(() => expect(tab.sheets()).toHaveLength(1));
    node.splice(
      node.findIndex((each) => each.ref === "r56"),
      1,
    );
    // As one build ending refreshes the list: no build's own read is asked again for it.
    await act(() => tab.client.invalidateQueries({ queryKey: buildsKey(PROJECT) }));
    const sheet = () => tab.sheets()[0];
    await until(() =>
      expect(sheet()?.textContent).toContain("This build is gone, or no longer yours to see."),
    );
    expect(tab.button("Rebuild", sheet())).toBeUndefined();
  });

  it("keeps a build's actions when the node only says it was asked too often", async () => {
    const node = builds(80);
    const tab = await mount(node);
    await until(() => expect(tab.refs()).toHaveLength(25));
    await tab.open("r56");
    await until(() => expect(tab.sheets()).toHaveLength(1));
    node.unshift(build(81));
    tab.limitBuilds(true);
    await act(() => tab.client.invalidateQueries({ queryKey: roots.builds }));
    await until(() => expect(tab.refs()).not.toContain("r56"));
    const asked = () => tab.client.getQueryState(buildQuery(idOf(56)).queryKey)?.status;
    await until(() => expect(asked()).toBe("error"));
    const [sheet] = tab.sheets();
    expect(sheet?.textContent).not.toContain("This build is gone");
    expect(tab.button("Rebuild", sheet)).toBeDefined();
  });

  it("shows a running build's commit, then its call for attention, as each comes", async () => {
    vi.useFakeTimers();
    const node = [build(1, "running")];
    const tab = await mount(node);
    await until(() => expect(tab.states()).toEqual(["Building"]));
    Object.assign(node[0] ?? {}, { commit: "a".repeat(40) });
    await poll();
    await until(() => expect(tab.host.textContent).toContain("aaaaaaa"));
    Object.assign(node[0] ?? {}, { state: "needs_attention" });
    await poll();
    await until(() => expect(tab.states()).toEqual(["Needs attention"]));
  });

  it("says a search covers only the builds loaded so far", async () => {
    const tab = await mount(builds(40));
    await until(() => expect(tab.refs()).toHaveLength(25));
    const input = tab.host.querySelector<HTMLInputElement>('input[aria-label="Filter builds"]');
    if (input === null) throw new Error("no filter");
    expect(input.placeholder).toBe("Filter loaded builds");
    await typed(input, "r3");
    await until(() => expect(tab.refs()).toEqual(newest(10, 39)));
    await typed(input, "r10");
    await until(() => expect(tab.refs()).toEqual([]));
    expect(tab.host.textContent).not.toContain("No matching builds");
    expect(tab.host.textContent).toContain("No match in the 25 builds loaded");
    expect(tab.host.textContent).toContain("Load more to search older ones.");
    await press(tab.more());
    await until(() => expect(tab.refs()).toEqual(["r10"]));
  });
});

const RUNNING_OP = "op_01kbx6z1yq8wqz3y3m2v9n4t5a";
const DONE_OP = "op_01kbx6z1yq8wqz3y3m2v9n4t5b";

const stagedBuild = (
  id: string,
  operationId: string,
  state: Schemas["BuildState"],
): Schemas["Build"] => ({
  id,
  projectId: PROJECT,
  repository: "https://github.com/acme/web",
  ref: "main",
  context: ".",
  dockerfile: "Dockerfile",
  integrationId: null,
  args: {},
  commit: null,
  imageId: null,
  imageBytes: state === "succeeded" ? 1024 : null,
  imageAvailable: state === "succeeded",
  state,
  error: null,
  operationId,
  actor: `person:${ADA.person.id}`,
  createdAt: "2026-12-15T12:00:00.000Z",
  finishedAt: state === "running" ? null : "2026-12-15T12:01:00.000Z",
});

const STEP_TAGS = ["build.prepare", "build.fetch", "build.buildkit", "build.load", "build.cleanup"];

/** The build's steps with the first `done` finished and the next one `now`. */
const stepsAt = (done: number, now: Schemas["StepState"] = "running") =>
  STEP_TAGS.map((tag, index) => ({
    index,
    tag,
    state: index < done ? "done" : index === done ? now : "waiting",
    attempts: index <= done ? 1 : 0,
    startedAt: null,
    finishedAt: null,
  }));

const FAILED_OP = "op_01kbx6z1yq8wqz3y3m2v9n4t5c";

/** `operationHeld` holds the first read of the running build's operation until it settles. */
const mountRunning = async ({ operationHeld }: { readonly operationHeld?: Promise<void> } = {}) => {
  let steps = stepsAt(0, "waiting");
  let held = operationHeld;
  const read: Array<string> = [];
  const listed = (): ReadonlyArray<Schemas["Build"]> => [
    // Its image size is known once BuildKit finishes, before the image is loaded.
    {
      ...stagedBuild("bld_01kbx6z1yq8wqz3y3m2v9n4t5a", RUNNING_OP, "running"),
      imageBytes: 117_000_000,
    },
    stagedBuild("bld_01kbx6z1yq8wqz3y3m2v9n4t5b", DONE_OP, "succeeded"),
    stagedBuild("bld_01kbx6z1yq8wqz3y3m2v9n4t5c", FAILED_OP, "failed"),
  ];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    const one = /^\/v1\/builds\/([^/]+)$/u.exec(path)?.[1];
    if (one !== undefined) {
      const found = listed().find((each) => each.id === one);
      return found === undefined ? json({}, 404) : json({ cursor: "c1", build: found });
    }
    if (path === `/v1/projects/${PROJECT}/builds`) {
      return json({
        cursor: "c1",
        builds: listed(),
        nextBefore: null,
      });
    }
    if (path.endsWith("/log")) {
      const entries = ["#1 load build definition", "#2 build", "#3 export"].map((text, at) => ({
        seq: at + 1,
        text,
      }));
      return json({ entries, next: 4, done: true, epoch: "e1", reset: false });
    }
    if (path.startsWith("/v1/operations/")) {
      read.push(path);
      const waiting = held;
      held = undefined;
      await waiting;
      return json({
        cursor: "c1",
        operation: {
          id: RUNNING_OP,
          kind: "build",
          actor: `person:${ADA.person.id}`,
          state: "running",
          scope: `project:${PROJECT}`,
          error: null,
          problem: null,
          steps,
          outputCursor: null,
          createdAt: "2026-12-15T12:00:00.000Z",
          finishedAt: null,
        },
      });
    }
    if (path === "/v1/checks") return answerChecks(request, () => true);
    return json({ cursor: "c1", lines: [] });
  });
  const { host, client } = await renderTab();
  const row = () => host.querySelector("[aria-label='Build history'] li");
  /** The step words shown in `within`. */
  const shown = (within: Element | null | undefined) =>
    [...(within?.querySelectorAll("[data-slot=build-stage]") ?? [])].map(
      (each) => each.textContent,
    );
  const step = async (next: ReturnType<typeof stepsAt>) => {
    steps = next;
    await act(async () => client.invalidateQueries({ queryKey: keys.operation(RUNNING_OP) }));
  };
  return { host, client, read, row, shown, step };
};

describe("BuildsTab step words", () => {
  it("says which step a running build is on, reading only that build's operation", async () => {
    setMobile(false);
    const tab = await mountRunning();
    await until(() => expect(tab.shown(tab.row())).toEqual(["Queued", "Queued"]));
    const button = tab.row()?.querySelector("button");
    expect(button?.getAttribute("aria-label")).toMatch(/, Building$/u);

    for (const [done, word] of [
      [0, "Preparing"],
      [1, "Fetching"],
      [2, "Building"],
      [3, "Loading"],
      [4, "Finishing"],
    ] as const) {
      await tab.step(stepsAt(done));
      await until(() => expect(tab.shown(tab.row())).toEqual([word, word]));
    }
    // Between two steps the word moves on rather than falling back to Queued.
    await tab.step(stepsAt(2, "waiting"));
    await until(() => expect(tab.shown(tab.row())).toEqual(["Building", "Building"]));
    expect(button?.getAttribute("aria-label")).toMatch(/, Building$/u);
    expect(new Set(tab.read)).toEqual(new Set([`/v1/operations/${RUNNING_OP}`]));
    // A finished build reads no operation, and keeps none in the cache either.
    expect(tab.client.getQueryCache().find({ queryKey: keys.operation(DONE_OP) })).toBeUndefined();
    expect(
      tab.client.getQueryCache().find({ queryKey: keys.operation(FAILED_OP) }),
    ).toBeUndefined();
    const failed = tab.host.querySelectorAll("[aria-label='Build history'] li")[2];
    expect(failed?.textContent).toContain("Failed");
    expect(tab.shown(failed)).toEqual([]);
  });

  it("shows the step in the log sheet, read by the word alone, and announces only the end", async () => {
    setMobile(false);
    const tab = await mountRunning();
    await tab.step(stepsAt(1));
    await until(() => expect(tab.shown(tab.row())).toEqual(["Fetching", "Fetching"]));
    await act(async () => tab.row()?.querySelector("button")?.click());
    const sheet = () => document.body.querySelector("[role=dialog]");
    await until(() => expect(sheet()?.textContent).toContain("#3 export"));
    const badge = () => sheet()?.querySelector("[role=status]")?.parentElement;
    expect(tab.shown(badge())).toEqual(["Fetching"]);
    // Read out, the badge keeps one word while the build runs: the step is for the eye.
    expect(sheet()?.querySelector("[role=status]")?.textContent).toBe("Building");
    expect(
      badge()?.querySelector("[data-slot=build-stage]")?.closest("[aria-hidden]"),
    ).not.toBeNull();

    // Whatever reads the operation picks the step word out of it, so a new answer re-renders only
    // that word, never the sheet and its log.
    const operation = tab.client.getQueryCache().find({ queryKey: keys.operation(RUNNING_OP) });
    expect(operation?.observers.length).toBeGreaterThan(0);
    expect(operation?.observers.every((each) => each.options.select !== undefined)).toBe(true);
    await tab.step(stepsAt(3));
    await until(() => expect(tab.shown(badge())).toEqual(["Loading"]));
    expect(sheet()?.querySelector("[role=status]")?.textContent).toBe("Building");
  });

  it("says Building until the operation answers", async () => {
    setMobile(false);
    const answered = Promise.withResolvers<void>();
    const tab = await mountRunning({ operationHeld: answered.promise });
    await until(() => expect(tab.shown(tab.row())).toEqual(["Building", "Building"]));
    await act(async () => answered.resolve());
    await until(() => expect(tab.shown(tab.row())).toEqual(["Queued", "Queued"]));
  });
});
