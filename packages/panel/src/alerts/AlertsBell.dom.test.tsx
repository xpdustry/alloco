import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { MeContext } from "../navigation/me.ts";
import { answerChecks, json, until, press } from "../test/dom.ts";
import { ADA } from "../test/fixtures.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { AlertsBell } from "./AlertsBell.tsx";

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";
const UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";
const WEB = "unt_01m83gn9e8ef7bz15dxksj99sw";

const EPOCH = Date.parse("2026-12-09T12:00:00.000Z");
const at = (minutesAgo: number) => new Date(EPOCH - minutesAgo * 60_000).toISOString();

const alert = (overrides: Partial<Schemas["Alert"]>): Schemas["Alert"] => ({
  id: "alr_01m83gn9e8ef7bz15dxksj99s1",
  kind: "crash_loop_halted",
  severity: "critical",
  scope: `unit:${UNIT}`,
  subject: `unit:${UNIT}`,
  summary: "hub-eu-1 keeps crashing: alloco stopped restarting it.",
  detail: { unit: "hub-eu-1", crashes: 5 },
  occurrences: 1,
  raisedAt: at(4),
  lastRaisedAt: at(4),
  acknowledgedAt: null,
  acknowledgedBy: null,
  resolvedAt: null,
  ...overrides,
});

const HALTED = alert({});
const WAITED = alert({
  id: "alr_01m83gn9e8ef7bz15dxksj99s2",
  kind: "dependency_ready_timeout",
  severity: "warning",
  scope: `unit:${WEB}`,
  subject: `unit:${WEB}`,
  summary: "website started without keycloak: it was not ready in time.",
  detail: { unit: "website", dependencies: 1 },
  lastRaisedAt: at(11),
});
const BACKUP = alert({
  id: "alr_01m83gn9e8ef7bz15dxksj99s3",
  kind: "backup_failed",
  severity: "warning",
  scope: `project:${PROJECT}`,
  subject: "volume:vol_01m83gn9e8ef7bz15dxksj99sv",
  summary: "The backup of world failed.",
  detail: { volume: "world", kind: "scheduled" },
  lastRaisedAt: at(120),
});

const TOKEN = "tok_01m83gn9e8ef7bz15dxksj99sv";
const EXPIRING = alert({
  id: "alr_01m83gn9e8ef7bz15dxksj99s4",
  kind: "token_expiring",
  severity: "warning",
  scope: `person:${ADA.person.id}`,
  subject: `token:${TOKEN}`,
  summary: "Your API token deploy-bot expires on 2026-12-12.",
  detail: { token: "deploy-bot", tokenId: TOKEN, expiresAt: "2026-12-12T12:00:00.000Z" },
  lastRaisedAt: at(30),
});

interface Node {
  readonly alerts: ReadonlyArray<Schemas["Alert"]>;
  /** Those filed on the signed-in person's own account. */
  readonly own?: ReadonlyArray<Schemas["Alert"]>;
  readonly allowed: ReadonlyArray<string>;
  readonly runs?: ReadonlyArray<Partial<Schemas["UnitRun"]>>;
}

const mount = async ({ alerts, own = [], allowed, runs = [] }: Node) => {
  const posted: Array<string> = [];
  const requested: Array<string> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    requested.push(path);
    if (request.method === "POST" && path.startsWith("/v1/alerts/")) {
      posted.push(path);
      return json(alerts[0]);
    }
    if (path === "/v1/checks") {
      return answerChecks(
        request,
        (check) => allowed.includes(check.action),
        "Requires Start, stop, restart and resolve alerts.",
      );
    }
    if (path === "/v1/alerts") {
      const scope = new URL(request.url).searchParams.get("scope") ?? "";
      const listed = scope.startsWith("person:") ? own : alerts;
      return json({ cursor: "c1", alerts: listed, nextBefore: null });
    }
    if (path === "/v1/operations") return json({ cursor: "c1", operations: [], nextBefore: null });
    if (path.startsWith("/v1/operations/")) {
      return new Response(JSON.stringify({ title: "Not found", status: 404 }), {
        status: 404,
        headers: { "content-type": "application/problem+json" },
      });
    }
    if (path === `/v1/orgs/${ORG}/projects`)
      return json({ cursor: "c1", projects: [{ id: PROJECT, name: "mindustry-hub" }] });
    if (path === `/v1/projects/${PROJECT}/units`) {
      return json({
        cursor: "c1",
        units: [
          { id: UNIT, name: "hub-eu-1", projectId: PROJECT },
          { id: WEB, name: "website", projectId: PROJECT },
        ],
      });
    }
    if (path === `/v1/units/${UNIT}/runs`) return json({ cursor: "c1", runs, nextBefore: null });
    if (path === `/v1/units/${UNIT}`)
      return json({ cursor: "c1", unit: { id: UNIT, limits: { memoryMiB: 2048 } } });
    return json({ cursor: "c1", backups: [] });
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <MeContext value={ADA}>
          <TooltipProvider>
            <AlertsBell org={ORG} />
          </TooltipProvider>
        </MeContext>
      </QueryClientProvider>,
    );
  });
  const bell = () => host.querySelector<HTMLButtonElement>("button");
  const rows = () => [
    ...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] [aria-expanded]'),
  ];
  const row = (title: string) => rows().find((each) => each.textContent?.includes(title));
  const button = (name: string) =>
    [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
      (each) => each.textContent?.trim() === name,
    );
  await until(() => expect(bell()?.getAttribute("aria-label")).not.toBeNull());
  return {
    posted,
    requested,
    bell,
    rows,
    row,
    button,
    open: async () => {
      const trigger = bell();
      if (trigger === null) throw new Error("no bell");
      await press(trigger);
      await until(() => expect(document.body.querySelector('[role="dialog"]')).not.toBeNull());
    },
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
};

const OOM_RUN: Partial<Schemas["UnitRun"]> = {
  id: "run_1",
  exitedAt: at(4),
  exitCode: 137,
  cause: "oom",
};

describe("AlertsBell", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("shows no count and says all is clear without faults", async () => {
    const bell = await mount({ alerts: [], allowed: [] });
    await until(() => expect(bell.bell()?.getAttribute("aria-label")).toBe("Alerts"));
    expect(bell.bell()?.textContent).toBe("");
    await bell.open();
    await until(() => expect(document.body.textContent).toContain("All clear"));
    expect(document.body.textContent).toContain("No active faults.");
    expect(bell.rows()).toEqual([]);
    await bell.unmount();
  });

  it("counts the faults nobody has acknowledged yet", async () => {
    const seen = { ...WAITED, acknowledgedAt: at(1) };
    const bell = await mount({ alerts: [HALTED, seen, BACKUP], allowed: [] });
    await until(() => expect(bell.bell()?.getAttribute("aria-label")).toBe("2 active alerts"));
    expect(bell.bell()?.textContent).toBe("2");
    expect(bell.bell()?.dataset["urgent"]).toBe("true");
    await bell.unmount();
  });

  it("pulses only while a halted server waits for someone", async () => {
    const seen = { ...HALTED, acknowledgedAt: at(1) };
    const bell = await mount({ alerts: [seen, WAITED, BACKUP], allowed: [] });
    await until(() => expect(bell.bell()?.getAttribute("aria-label")).toBe("2 active alerts"));
    expect(bell.bell()?.dataset["urgent"]).toBeUndefined();
    await bell.unmount();
  });

  it("groups the faults most severe first, each row one collapsed button", async () => {
    const bell = await mount({ alerts: [WAITED, BACKUP, HALTED], allowed: [] });
    await bell.open();
    await until(() => expect(bell.rows()).toHaveLength(3));
    const groups = [...document.body.querySelectorAll("section h4")].map((each) =>
      each.textContent?.trim(),
    );
    expect(groups).toEqual(["Halted", "Failed", "Soft timeout"]);
    expect(bell.rows().map((each) => each.getAttribute("aria-expanded"))).toEqual([
      "false",
      "false",
      "false",
    ]);
    expect(bell.row("website")?.textContent).toContain("started without keycloak");
    expect(bell.button("Acknowledge")).toBeUndefined();
    await bell.unmount();
  });

  it("opens a row's drawer with the reason, the fix and Acknowledge, then acknowledges", async () => {
    const bell = await mount({
      alerts: [HALTED],
      allowed: ["alert.update", "config.write"],
      runs: [OOM_RUN],
    });
    await bell.open();
    await until(() => expect(bell.row("hub-eu-1")).toBeDefined());
    // Collapsed crash rows do not fan out run requests until expanded.
    expect(bell.requested.filter((path) => path.endsWith("/runs"))).toEqual([]);
    await press(bell.row("hub-eu-1"));
    expect(bell.row("hub-eu-1")?.getAttribute("aria-expanded")).toBe("true");
    await until(() => expect(bell.row("hub-eu-1")?.textContent).toContain("out of memory"));
    await until(() =>
      expect(document.body.textContent).toContain(
        "Hit its 2 GiB memory limit 5 times. Auto-restart is paused.",
      ),
    );
    await until(() => expect(bell.button("Change memory")).toBeDefined());
    await until(() => expect(bell.button("Acknowledge")).toBeDefined());
    await press(bell.button("Acknowledge"));
    await until(() => expect(bell.posted).toEqual([`/v1/alerts/${HALTED.id}/acknowledge`]));
    await press(bell.row("hub-eu-1"));
    expect(bell.row("hub-eu-1")?.getAttribute("aria-expanded")).toBe("false");
    await bell.unmount();
  });

  it("gates backup reads on backup.list and explains expired backup operations", async () => {
    const withExpiredOp = {
      ...BACKUP,
      detail: { ...BACKUP.detail, operation: "op_01m83gn9e8ef7bz15dxksj99s9" },
    };
    const bell = await mount({ alerts: [withExpiredOp], allowed: [] });
    await bell.open();
    await until(() => expect(bell.row("world")).toBeDefined());
    await press(bell.row("world"));
    await until(() =>
      expect(document.body.textContent).toContain(
        "Scheduled backup failed (operation details expired).",
      ),
    );
    expect(bell.requested.filter((path) => path.endsWith("/backups"))).toEqual([]);
    await bell.unmount();
  });

  it("offers Resolve on an acknowledged fault", async () => {
    const seen = { ...HALTED, acknowledgedAt: at(1) };
    const bell = await mount({ alerts: [seen], allowed: ["alert.update", "power.start"] });
    await bell.open();
    await until(() => expect(bell.row("hub-eu-1")).toBeDefined());
    await press(bell.row("hub-eu-1"));
    await until(() => expect(bell.button("Resolve")).toBeDefined());
    expect(document.body.textContent).toContain("Acknowledged");
    expect(bell.button("Start")).toBeDefined();
    await press(bell.button("Resolve"));
    await until(() => expect(bell.posted).toEqual([`/v1/alerts/${HALTED.id}/resolve`]));
    await bell.unmount();
  });

  it("offers only Open to whoever may read the fault but not act on it", async () => {
    const seen = { ...WAITED, acknowledgedAt: at(1) };
    const bell = await mount({ alerts: [HALTED, seen], allowed: [] });
    await bell.open();
    await until(() => expect(bell.rows()).toHaveLength(2));
    await press(bell.row("hub-eu-1"));
    await until(() => expect(bell.button("Open")).toBeDefined());
    expect(bell.button("Start")).toBeUndefined();
    expect(bell.button("Acknowledge")).toBeUndefined();
    await press(bell.row("website"));
    await until(() => expect(document.body.textContent).toContain("Acknowledged"));
    expect(bell.button("Resolve")).toBeUndefined();
    await bell.unmount();
  });

  it("lists the person's own expiring tokens beside the organisation's faults, with Extend", async () => {
    const bell = await mount({ alerts: [WAITED], own: [EXPIRING], allowed: ["alert.updateOwn"] });
    await until(() => expect(bell.bell()?.getAttribute("aria-label")).toBe("2 active alerts"));
    await bell.open();
    await until(() => expect(bell.rows()).toHaveLength(2));
    const groups = [...document.body.querySelectorAll("section h4")].map((each) =>
      each.textContent?.trim(),
    );
    expect(groups).toEqual(["API tokens", "Soft timeout"]);
    expect(bell.row("deploy-bot")?.textContent).toContain("expires soon");
    expect(bell.row("deploy-bot")?.textContent).toContain("Your account");
    await press(bell.row("deploy-bot"));
    await until(() => expect(bell.button("Extend")).toBeDefined());
    expect(document.body.textContent).toContain("Extend it, or mint another and revoke this one.");
    await until(() => expect(bell.button("Acknowledge")).toBeDefined());
    await press(bell.button("Acknowledge"));
    await until(() => expect(bell.posted).toEqual([`/v1/alerts/${EXPIRING.id}/acknowledge`]));
    await bell.unmount();
  });
});
