import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ALLOWED } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { DomainDiagnostics } from "./DomainDiagnostics.tsx";

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";
const DOMAIN = "dom_01m83gn9e8ef7bz15dxksj99sv";

const domain: Schemas["HttpDomain"] = {
  id: DOMAIN,
  unitId: UNIT,
  portId: "prt_01m83gn9e8ef7bz15dxksj99sv",
  hostname: "auth.example.com",
  kind: "http",
  acmeState: "waiting_for_dns",
  dnsIntegrationId: null,
  originLock: true,
  provisionDns: false,
  proxied: false,
  dns: null,
  routeRevision: 1,
  redirect: null,
  routes: [],
  verification: {
    name: "_alloco-verify.auth.example.com",
    value: "alloco-verify=dom_1",
    verifiedAt: null,
    method: null,
    zone: null,
    by: null,
    zoneRecord: null,
  },
  certificate: { state: "pending", reason: null, notAfter: null, issuer: null, checkedAt: null },
  dnsWarning: null,
  lastCheck: {
    checkedAt: "2026-12-09T10:00:00Z",
    summary: "Waiting for the TXT record.",
    checks: [
      {
        check: "address",
        status: "points_elsewhere",
        name: "auth.example.com",
        expected: ["203.0.113.24"],
        found: [{ type: "AAAA", value: "2001:db8:4::7", matches: false }],
        resolver: { kind: "recursive", server: "1.1.1.1", name: null, zone: null, reason: null },
        error: null,
        omitted: 0,
      },
    ],
    warnings: [{ code: "origin_lock_unproxied", source: "dns", detail: "DNS only" }],
  },
  createdAt: "2026-12-09T09:00:00Z",
  updatedAt: "2026-12-09T09:00:00Z",
};

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const mount = async (admin: boolean, shown: Schemas["HttpDomain"] = domain) => {
  const sent: Array<string> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/checks") {
      const body: { readonly checks: ReadonlyArray<unknown> } = await request.json();
      return json({
        cursor: "c1",
        decisions: body.checks.map(() =>
          admin
            ? { status: "allow", reason: null, missing: [], extendUrl: null }
            : { status: "deny", reason: "Not allowed.", missing: [], extendUrl: null },
        ),
      });
    }
    if (path === "/v1/node") {
      return json({ cursor: "c1", node: { name: "xn4", addresses: ["203.0.113.24"] } });
    }
    sent.push(`${request.method} ${path}`);
    return json(shown);
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <TooltipProvider>
          <DomainDiagnostics unit={UNIT} org={ORG} domain={shown} manual={false} write={ALLOWED} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  const button = (name: string) =>
    [...host.querySelectorAll("button")].find((each) => each.textContent?.trim() === name);
  return { host, sent, button, unmount: () => act(async () => root.unmount()) };
};

describe("DomainDiagnostics", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("says whether the domain is verified, when it was checked and who answered", async () => {
    const view = await mount(false);
    expect(view.host.textContent).toContain("Not verified");
    expect(view.host.textContent).toContain("Resolver 1.1.1.1");
    const headers = [...view.host.querySelectorAll("th")].map((each) => each.textContent);
    expect(headers).toEqual(["Type", "Name", "Expected", "Found", "Result"]);
    expect(view.host.querySelector("tbody")?.textContent).toContain("Stale");
    await view.unmount();
  });

  it("tells what to fix in one sentence each", async () => {
    const view = await mount(false);
    const callouts = [...view.host.querySelectorAll('p[role="status"]')].map(
      (each) => each.textContent,
    );
    expect(callouts).toEqual([
      "Stale AAAA record 2001:db8:4::7 points elsewhere. Remove it so IPv6 traffic reaches this node.",
      "Origin lock is on for a DNS-only record, which returns 403. Proxy this record through Cloudflare or turn off origin lock.",
    ]);
    expect(view.host.textContent).toContain("_alloco-verify.auth.example.com");
    expect(view.host.textContent).not.toContain("no public address set yet");
    await view.unmount();
  });

  it("checks again through the retry endpoint", async () => {
    const view = await mount(false);
    await act(async () => view.button("Check again")?.click());
    await vi.waitFor(() =>
      expect(view.sent).toContain(`POST /v1/units/${UNIT}/domains/${DOMAIN}/retry`),
    );
    await view.unmount();
  });

  it("offers to skip verification only to who may lift it", async () => {
    const member = await mount(false);
    await act(async () => {
      await vi.waitFor(() => expect(member.button("Check again")).toBeDefined());
    });
    expect(member.button("Skip verification…")).toBeUndefined();
    await member.unmount();
    const admin = await mount(true);
    await act(async () => {
      await vi.waitFor(() => expect(admin.button("Skip verification…")).toBeDefined());
    });
    await admin.unmount();
  });

  it("shows checks without asking for another TXT record once verified", async () => {
    const view = await mount(false, {
      ...domain,
      verification: { ...domain.verification, verifiedAt: "2026-12-09T10:05:00Z", method: "txt" },
      lastCheck: domain.lastCheck === null ? null : { ...domain.lastCheck, warnings: [] },
    });
    expect(view.host.textContent).toContain("Verified");
    expect(view.host.textContent).toContain("TXT record");
    expect(view.host.querySelector("table")).not.toBeNull();
    expect(view.host.textContent).not.toContain("TXT record to add");
    expect(view.button("Skip verification…")).toBeUndefined();
    await view.unmount();
  });
});
