import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { applyEvent } from "../api/events.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { json, press, typed, until } from "../test/dom.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import type { UnitNames } from "./Feed.tsx";
import { HistoryList } from "./HistoryList.tsx";

type Entry = Schemas["HistoryEntry"];
type Unit = UnitNames extends ReadonlyMap<string, infer U> ? U : never;

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";

/** Counts how often rows look a server up: how many of them were drawn. */
class Counted extends Map<string, Unit> {
  reads = 0;
  override get(key: string) {
    this.reads += 1;
    return super.get(key);
  }
  override has(key: string) {
    this.reads += 1;
    return super.has(key);
  }
}

/** In this machine's time zone, as the panel shows it, on 14 December. */
const local = (hour: number, minute: number, second = 0) =>
  new Date(2026, 11, 14, hour, minute, second).toISOString();

const exec = (minute: number, second = 0): Entry => ({
  id: `his_exec_${minute}_${second}`,
  at: local(10, minute, second),
  organisationId: ORG,
  projectId: "prj_1",
  unitId: UNIT,
  actor: "token:tok_claude",
  actorName: { name: "claude", ownerName: "alice" },
  verb: "unit.exec",
  detail: { program: "ls", args: 1 },
  operationId: null,
});
const outside: Entry = {
  ...exec(0),
  id: "his_outside",
  at: local(9, 0),
  actor: "system",
  actorName: null,
  verb: "unit.restarted.outside",
  detail: {},
};

interface Node {
  /** Newest first, served `page` at a time. */
  entries: ReadonlyArray<Entry>;
  page: number;
  /** Holds every page after the first until it settles. */
  held?: Promise<void>;
}

const serve = (node: Node) => {
  const asked: Array<URLSearchParams> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname !== "/v1/history") return json({}, 404);
    asked.push(url.searchParams);
    const search = url.searchParams.get("search");
    const before = url.searchParams.get("before");
    if (before !== null) await node.held;
    const listed =
      search === null
        ? node.entries
        : node.entries.filter((entry) => entry.detail["program"] === search);
    const from = before === null ? 0 : listed.findIndex((entry) => entry.id === before) + 1;
    const entries = listed.slice(from, from + node.page);
    const rest = from + node.page < listed.length;
    return json({ cursor: "c1", entries, nextBefore: rest ? (entries.at(-1)?.id ?? null) : null });
  });
  return asked;
};

const mount = async (units: UnitNames = new Counted([[UNIT, { name: "survival", org: ORG }]])) => {
  const client = createQueryClient({ retryDelay: 0 });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    client.clear();
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <HistoryList scope={`org:${ORG}`} units={units} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  return { client, host };
};

const appended = (client: ReturnType<typeof createQueryClient>, id = "c2") =>
  act(async () =>
    applyEvent(client, "history.appended", {
      id,
      type: "history.appended",
      at: local(10, 30),
      scope: `org:${ORG}`,
      resourceId: UNIT,
      revision: null,
      data: { entryId: `his_${id}` },
    }),
  );

const group = (host: HTMLElement) =>
  host.querySelector<HTMLButtonElement>('button[aria-label^="Ran "]');
const loadMore = (host: HTMLElement) =>
  [...host.querySelectorAll("button")].find((button) => button.textContent === "Load more");
const labelled = (host: HTMLElement, label: string) =>
  host.querySelectorAll(`[aria-label="${label}"]`).length;

describe("Activity groups", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("grows an open group from the next page and from live entries, keeping it open", async () => {
    const node: Node = { entries: [exec(9), exec(8), exec(7), exec(6), exec(5), outside], page: 3 };
    serve(node);
    const { client, host } = await mount();
    await until(() =>
      expect(group(host)?.getAttribute("aria-label")).toBe(
        "Ran 3+ commands in survival, 10:07 to 10:09, claude, agent of alice",
      ),
    );
    await press(group(host));
    expect(group(host)?.getAttribute("aria-expanded")).toBe("true");

    await press(loadMore(host));
    await until(() =>
      expect(group(host)?.getAttribute("aria-label")).toContain("Ran 5 commands in survival"),
    );
    expect(group(host)?.getAttribute("aria-expanded")).toBe("true");
    expect(loadMore(host)).toBeUndefined();

    node.entries = [exec(10), ...node.entries];
    const opened = group(host);
    opened?.focus();
    await appended(client);
    await until(() =>
      // The next page holds the oldest of its own: near that edge, it may hold more.
      expect(group(host)?.getAttribute("aria-label")).toContain("Ran 6+ commands in survival"),
    );
    // The same element: it neither closed nor moved, and keeps the focus.
    expect(group(host)).toBe(opened);
    expect(document.activeElement).toBe(opened);
    expect(group(host)?.getAttribute("aria-expanded")).toBe("true");
  });

  it("keeps an open group and its focus while new entries push its oldest off a full page", async () => {
    const node: Node = { entries: [exec(9), exec(8), exec(7), exec(6)], page: 4 };
    serve(node);
    const { client, host } = await mount();
    await until(() => expect(group(host)?.getAttribute("aria-label")).toContain("Ran 4 commands"));
    await press(group(host));
    const opened = group(host);
    opened?.focus();
    for (const minute of [10, 11, 12, 13, 14]) {
      node.entries = [exec(minute), ...node.entries];
      await appended(client, `c${minute}`);
      await until(() =>
        expect(group(host)?.getAttribute("aria-label")).toContain(
          `10:${String(minute - 3).padStart(2, "0")} to 10:${minute}`,
        ),
      );
      expect(group(host)).toBe(opened);
      expect(document.activeElement).toBe(opened);
      expect(opened?.getAttribute("aria-expanded")).toBe("true");
    }
  });

  it("says + by the oldest entry loaded, not by what the summary folded", async () => {
    // Elsewhere, a restart folds a stop nine minutes older: the page ends there, too far back.
    const elsewhere = { ...outside, unitId: "unt_other", actor: "person:alice" };
    const restart = { ...elsewhere, id: "his_start", verb: "unit.start", at: local(10, 7) };
    const stop = {
      ...elsewhere,
      id: "his_stop",
      verb: "unit.stop",
      detail: { reason: "Restarting." },
      at: local(9, 58),
    };
    serve({ entries: [exec(9), exec(8), restart, stop, outside], page: 4 });
    const { host } = await mount();
    await until(() => expect(loadMore(host)).not.toBeUndefined());
    expect(group(host)?.getAttribute("aria-label")).toContain("Ran 2 commands in survival");
  });

  it("shows a search's hits rather than a closed group", async () => {
    const asked = serve({ entries: [exec(9), exec(8), exec(7)], page: 30 });
    const { host } = await mount();
    await until(() => expect(group(host)).not.toBeNull());
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search activity"]');
    if (search === null) throw new Error("no search");
    // The search waits for typing to pause.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    await typed(search, "ls");
    await act(async () => vi.advanceTimersByTime(200));
    await until(() => expect(host.querySelectorAll("li p.text-sm")).toHaveLength(3));
    vi.useRealTimers();
    expect(asked.at(-1)?.get("search")).toBe("ls");
    expect(group(host)).toBeNull();
  });

  it("loads the page asked for while live entries come in, then refreshes once", async () => {
    let release = () => {};
    const node: Node = {
      entries: [exec(30), exec(20), outside],
      page: 2,
      held: new Promise<void>((resolve) => {
        release = resolve;
      }),
    };
    const asked = serve(node);
    const { client, host } = await mount();
    await until(() => expect(loadMore(host)).not.toBeUndefined());
    await press(loadMore(host));
    await until(() => expect(asked.some((query) => query.get("before") !== null)).toBe(true));
    const firstPages = () => asked.filter((query) => query.get("before") === null).length;
    const before = firstPages();
    node.entries = [exec(40), ...node.entries];
    for (const id of ["c1", "c2", "c3", "c4", "c5"]) await appended(client, id);
    expect(firstPages()).toBe(before);
    release();
    await until(() => expect(host.textContent).toContain("Restarted survival outside alloco"));
    // What came in meanwhile arrives with one refresh of the pages loaded.
    await until(() => expect(labelled(host, "Ran a command in survival")).toBeGreaterThan(0));
    expect(asked.filter((query) => query.get("before") !== null)).toHaveLength(2);
    expect(firstPages()).toBe(before + 1);
    expect(loadMore(host)).toBeUndefined();
  });

  it("draws the first 50 of a long group, and only what changed when an entry comes in", async () => {
    const entries = Array.from({ length: 120 }, (_, index) =>
      exec(29 - Math.floor(index / 4), 45 - (index % 4) * 15),
    );
    const node: Node = { entries, page: 200 };
    serve(node);
    const units = new Counted([[UNIT, { name: "survival", org: ORG }]]);
    const { client, host } = await mount(units);
    await until(() =>
      expect(group(host)?.getAttribute("aria-label")).toContain("Ran 120 commands"),
    );
    await press(group(host));
    const members = () => host.querySelectorAll('a[aria-label^="Ran a command in survival, "]');
    expect(members()).toHaveLength(50);
    // Each says only what differs, and its full sentence to a screen reader.
    expect(members()[0]?.parentElement?.textContent).toBe("10:29:45ls (1 argument)");
    expect(members()[0]?.getAttribute("aria-label")).toMatch(/^Ran a command in survival, /u);

    units.reads = 0;
    node.entries = [exec(30), ...entries];
    await appended(client);
    await until(() =>
      expect(group(host)?.getAttribute("aria-label")).toContain("Ran 121 commands"),
    );
    expect(members()).toHaveLength(50);
    // The header and the one new row; the other 49 rows were not drawn again.
    expect(units.reads).toBeLessThan(20);

    const all = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "Show all 121",
    );
    await press(all);
    expect(members()).toHaveLength(121);
  });
});
