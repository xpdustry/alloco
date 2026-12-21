import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";

import type { Schemas } from "../api/client.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { Feed, RecentActivity, type UnitNames } from "./Feed.tsx";
import { collapse, summarize } from "./timeline.ts";

type Entry = Schemas["HistoryEntry"];

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";

const entry = (over: Partial<Entry>): Entry => ({
  id: "his_1",
  at: "2026-12-14T10:00:00Z",
  organisationId: ORG,
  projectId: "prj_1",
  unitId: UNIT,
  actor: "person:alice",
  actorName: { name: "alice", ownerName: null },
  verb: "unit.start",
  detail: {},
  operationId: null,
  ...over,
});

const mount = async (node: ReactNode) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => root.unmount());
  });
  await act(async () => root.render(<TooltipProvider>{node}</TooltipProvider>));
  return host;
};

const sampleEntries = () =>
  summarize([
    entry({ id: "his_restart_start", at: "2026-12-14T10:01:00Z", verb: "unit.start" }),
    entry({
      id: "his_restart_stop",
      at: "2026-12-14T10:00:00Z",
      verb: "unit.stop",
      detail: { reason: "Restarting." },
    }),
    entry({
      id: "his_domain",
      at: "2026-12-13T09:00:00Z",
      verb: "domain.verified.approved",
      detail: { hostname: "www.xpdustry.com", approvedDomain: "*.xpdustry.com" },
    }),
    entry({
      id: "his_auto_start",
      at: "2026-12-12T08:01:00Z",
      actor: "system",
      actorName: null,
      verb: "unit.start",
      operationId: "op_setup",
    }),
    entry({
      id: "his_created",
      at: "2026-12-12T08:00:00Z",
      verb: "unit.created",
      operationId: "op_setup",
    }),
  ]);

const units: UnitNames = new Map([[UNIT, { name: "xpdustry-website", org: ORG }]]);

describe("Feed unit-scoped sentences", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("omits the server name on that server's own feed and accessible labels", async () => {
    const entries = sampleEntries();
    const host = await mount(<Feed entries={entries} units={units} here={UNIT} expand />);
    const sentences = [...host.querySelectorAll("li p.text-sm")].map((p) => p.textContent);
    expect(sentences).toEqual([
      "Requested restart",
      "Verified www.xpdustry.com",
      "Created with auto-start",
    ]);
    expect(host.textContent).not.toContain("xpdustry-website");
    expect(host.querySelector('a[aria-label="Verified www.xpdustry.com"]')).not.toBeNull();
    expect(
      host.querySelector('button[aria-label="Created with auto-start, details"]'),
    ).not.toBeNull();
  });

  it("omits the server name in RecentActivity on the server overview", async () => {
    const entries = sampleEntries();
    const host = await mount(
      <RecentActivity entries={entries} unit={{ id: UNIT, name: "xpdustry-website" }} org={ORG} />,
    );
    const sentences = [...host.querySelectorAll("li p.text-sm")].map((p) => p.textContent);
    expect(sentences).toEqual([
      "Requested restart",
      "Verified www.xpdustry.com",
      "Created with auto-start",
    ]);
    expect(host.textContent).not.toContain("xpdustry-website");
  });

  it("keeps the server name in broader feeds, with one anchor per LinkRow and linked server name in OperationRow", async () => {
    const entries = sampleEntries();
    const host = await mount(<Feed entries={entries} units={units} expand />);
    const items = [...host.querySelectorAll("li")];
    const sentences = items.map((li) => li.querySelector("p.text-sm")?.textContent);
    expect(sentences).toEqual([
      "Requested restart of xpdustry-website",
      "Verified www.xpdustry.com on xpdustry-website",
      "Created xpdustry-website with auto-start",
    ]);
    // LinkRows must render exactly one anchor (overlay link) and no duplicate sibling server link.
    expect(items[0]?.querySelectorAll("a")).toHaveLength(1);
    expect(items[1]?.querySelectorAll("a")).toHaveLength(1);
    expect(
      items[1]?.querySelector('a[aria-label="Verified www.xpdustry.com on xpdustry-website"]'),
    ).not.toBeNull();
    // OperationRows keep a clickable server link alongside the details button.
    expect(items[2]?.querySelectorAll("a")).toHaveLength(1);
    expect(items[2]?.querySelector("a")?.textContent).toBe("xpdustry-website");
    expect(
      items[2]?.querySelector(
        'button[aria-label="Created xpdustry-website with auto-start, details"]',
      ),
    ).not.toBeNull();
  });

  it("handles raw entries and failed setup locally without the server name", async () => {
    const raw: ReadonlyArray<Entry> = [
      entry({ id: "raw_start", at: "2026-12-14T10:02:00Z", verb: "unit.start" }),
      entry({ id: "raw_stop", at: "2026-12-14T10:01:00Z", verb: "unit.stop" }),
      entry({
        id: "raw_ready",
        at: "2026-12-14T10:00:00Z",
        verb: "unit.ready.timedOut",
        detail: { waitedMs: 120_000 },
      }),
    ];
    const failedSetup = summarize([
      entry({
        id: "fail_err",
        at: "2026-12-13T08:02:00Z",
        actor: "system",
        actorName: null,
        verb: "unit.start.failed",
        detail: { reason: "Out of memory" },
        operationId: "op_fail",
      }),
      entry({
        id: "fail_start",
        at: "2026-12-13T08:01:00Z",
        actor: "system",
        actorName: null,
        verb: "unit.start",
        operationId: "op_fail",
      }),
      entry({
        id: "fail_create",
        at: "2026-12-13T08:00:00Z",
        verb: "unit.created",
        operationId: "op_fail",
      }),
    ]);
    const host = await mount(<Feed entries={[...raw, ...failedSetup]} units={units} here={UNIT} />);
    const sentences = [...host.querySelectorAll("li p.text-sm")].map((p) => p.textContent);
    expect(sentences).toEqual([
      "Requested start",
      "Requested stop",
      "Stopped waiting for readiness (2 min)",
      "Created, but startup failed",
    ]);
    expect(host.textContent).not.toContain("xpdustry-website");
  });
});

describe("Feed groups", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  const agent = (at: Date, index: number) =>
    entry({
      id: `his_${index}`,
      at: at.toISOString(),
      actor: "token:tok_claude",
      actorName: { name: "claude", ownerName: "alice" },
      verb: "unit.exec",
      detail: { program: "ls", args: 0 },
    });
  const label = (host: HTMLElement) =>
    host.querySelector('button[aria-label^="Ran "]')?.getAttribute("aria-label");

  it("dates both ends of a group that spans days, and never says a day was one minute", async () => {
    const day = Array.from({ length: 361 }, (_, index) =>
      agent(new Date(2026, 11, 15, 10, 0 - index * 4), index),
    );
    const host = await mount(<Feed entries={collapse(day, null)} units={units} />);
    expect(label(host)).toBe(
      "Ran 361 commands in xpdustry-website, 14 Dec 10:00 to 15 Dec 10:00, claude, agent of alice",
    );
    const midnight = [
      agent(new Date(2026, 11, 15, 0, 2), 1),
      agent(new Date(2026, 11, 14, 23, 58), 2),
    ];
    const across = await mount(<Feed entries={collapse(midnight, null)} units={units} />);
    expect(label(across)).toContain("14 Dec 23:58 to 15 Dec 00:02");
  });

  it("names a group once to a screen reader", async () => {
    const rows = [agent(new Date(2026, 11, 15, 10, 2), 1), agent(new Date(2026, 11, 15, 10, 1), 2)];
    const host = await mount(<Feed entries={collapse(rows, null)} units={units} />);
    const row = host.querySelector("li");
    const said = [...(row?.querySelectorAll("p") ?? [])].filter(
      (p) => p.closest("[aria-hidden]") === null,
    );
    expect(said).toEqual([]);
    expect(label(host)).toBe(
      "Ran 2 commands in xpdustry-website, 10:01 to 10:02, claude, agent of alice",
    );
  });
});

describe("Feed notes", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  const lost = (holders: number) =>
    entry({
      id: "his_lost",
      organisationId: null,
      projectId: null,
      unitId: null,
      actor: "system",
      actorName: null,
      verb: "access.exec.lost",
      detail: {
        count: String(holders),
        people: Array.from({ length: holders }, (_, index) => `p${index + 1}: acme`).join("\n"),
        tokenCount: "0",
        tokens: "",
      },
    });
  /** The note's lines a reader sees: folded ones stay in the page, hidden until found. */
  const noteOf = (host: HTMLElement) =>
    [...host.querySelectorAll("li p.text-xs")]
      .filter((p) => p.closest("[hidden]") === null)
      .map((p) => p.textContent)
      .join("\n");
  const fold = (host: HTMLElement) => host.querySelector<HTMLButtonElement>("li button");

  it("shows a short note whole", async () => {
    const host = await mount(<Feed entries={[lost(3)]} units={units} />);
    expect(noteOf(host).split("\n")).toEqual([
      "Where listed, they can no longer run commands or give a role that holds it.",
      "Give these people a role that holds “Run commands in the container”:",
      "p1: acme",
      "p2: acme",
      "p3: acme",
    ]);
    expect(fold(host)).toBeNull();
  });

  it("folds a long note after its first lines, and opens and closes it as a disclosure", async () => {
    const host = await mount(<Feed entries={[lost(50)]} units={units} />);
    expect(noteOf(host).split("\n")).toEqual([
      "Where listed, they can no longer run commands or give a role that holds it.",
      "Give these people a role that holds “Run commands in the container”:",
      "p1: acme",
      "p2: acme",
      "p3: acme",
      "p4: acme",
    ]);
    const button = fold(host);
    // "52 lines" beside "50 people" would read as a count of something else.
    expect(button?.textContent).toBe("Show all");
    expect(button?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => button?.click());
    expect(noteOf(host).split("\n")).toHaveLength(52);
    expect(noteOf(host)).toContain("p50: acme");
    expect(button?.getAttribute("aria-expanded")).toBe("true");
    expect(button?.textContent).toBe("Show fewer");
    const panel = document.getElementById(button?.getAttribute("aria-controls") ?? "");
    expect(panel?.textContent).toContain("p50: acme");
    await act(async () => button?.click());
    expect(button?.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps the folded lines in the page for its find, after the button that opens them", async () => {
    const host = await mount(<Feed entries={[lost(50)]} units={units} />);
    const button = fold(host);
    // The button names what it controls only while it is open.
    const panel = host.querySelector("li [data-slot=disclosure-panel]");
    expect(panel?.getAttribute("hidden")).toBe("until-found");
    expect(panel?.textContent).toContain("p50: acme");
    // Opened from the button, a screen reader reads on into what it revealed.
    expect(
      (button?.compareDocumentPosition(panel ?? host) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("opens a folded note where the feed's search is found in its folded lines", async () => {
    const host = await mount(<Feed entries={[lost(50)]} units={units} search="P50 nobody" />);
    expect(fold(host)?.getAttribute("aria-expanded")).toBe("true");
    expect(noteOf(host)).toContain("p50: acme");
    const elsewhere = await mount(<Feed entries={[lost(50)]} units={units} search="Where" />);
    expect(fold(elsewhere)?.getAttribute("aria-expanded")).toBe("false");
  });
});
