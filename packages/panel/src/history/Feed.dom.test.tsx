import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";

import type { Schemas } from "../api/client.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { Feed, RecentActivity, type UnitNames } from "./Feed.tsx";
import { summarize } from "./timeline.ts";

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
