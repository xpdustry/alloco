import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { ALLOWED } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { DomainRow } from "./DomainRow.tsx";

const UNIT: Schemas["Unit"] = {
  id: "unt_1",
  projectId: "prj_1",
  name: "xpdustry-website",
  kind: "app",
  recipeId: null,
  bridgeIp: "10.42.1.2",
  limits: { cpuMillis: 1000, memoryMiB: 512, pidsLimit: 256 },
  wantedState: "running",
  observedState: "running",
  runtime: {
    cause: null,
    runId: "run_1",
    observedAt: null,
    startedAt: "2026-12-10T06:00:00Z",
    ready: true,
    readyAt: null,
    readinessProbe: null,
  },
  setup: null,
  config: null,
  startsAfter: [],
  revision: 1,
  createdAt: "2026-11-23T00:00:00Z",
};

const PORT: Schemas["UnitPort"] = {
  id: "prt_1",
  unitId: UNIT.id,
  containerPort: 3000,
  hostPort: null,
  protocol: "tcp",
  http: true,
  createdAt: "2026-11-23T00:00:00Z",
};

const DOMAIN: Schemas["HttpDomain"] = {
  id: "dom_1",
  unitId: UNIT.id,
  portId: PORT.id,
  kind: "http",
  hostname: "www.xpdustry.com",
  acmeState: "active",
  dnsIntegrationId: null,
  originLock: false,
  provisionDns: true,
  proxied: false,
  dns: { state: "synced", detail: null },
  routeRevision: 1,
  redirect: null,
  routes: [],
  verification: {
    name: "_alloco-verify.www.xpdustry.com",
    value: "tok",
    verifiedAt: "2026-11-23T00:00:00Z",
    method: "txt",
    zone: null,
    by: null,
    zoneRecord: null,
  },
  certificate: {
    state: "pending",
    reason: null,
    notAfter: null,
    issuer: null,
    checkedAt: null,
  },
  dnsWarning: null,
  lastCheck: null,
  createdAt: "2026-11-23T00:00:00Z",
  updatedAt: "2026-11-23T00:00:00Z",
};

const click = (el: Element | null) =>
  act(async () => {
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });

describe("DomainRow", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("toggles details when clicking the row body without interfering with copy or action buttons", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ node: { id: "nod_1", name: "n", addresses: [] } }), {
          headers: { "content-type": "application/json" },
        }),
    );

    const client = createQueryClient({ retryDelay: 0 });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    onTestFinished(async () => {
      await act(async () => root.unmount());
    });
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <table>
              <tbody>
                <DomainRow
                  unit={UNIT}
                  org="org_1"
                  domain={DOMAIN}
                  ports={[PORT]}
                  write={ALLOWED}
                  editable
                  onEdit={() => {}}
                  onReleased={() => {}}
                />
              </tbody>
            </table>
          </TooltipProvider>
        </QueryClientProvider>,
      ),
    );

    const chevron = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Details for www.xpdustry.com"]',
    );
    expect(chevron?.getAttribute("aria-expanded")).toBe("false");
    expect(chevron?.className).toContain("after:absolute");
    expect(chevron?.className).toContain("after:inset-0");
    expect(chevron?.hasAttribute("data-compact-control")).toBe(false);

    // Copy buttons and the actions menu sit above the stretched row overlay.
    const copyBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy www.xpdustry.com, public domain"]',
    );
    expect(copyBtn?.className).toContain("z-10");
    await click(copyBtn);
    expect(writeText).toHaveBeenCalledWith("www.xpdustry.com");
    expect(chevron?.getAttribute("aria-expanded")).toBe("false");

    const actionsBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Actions for www.xpdustry.com"]',
    );
    expect(actionsBtn?.closest(".z-10")).not.toBeNull();

    // Clicking the disclosure button expands and collapses the details row.
    await click(chevron);
    expect(chevron?.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelectorAll("tr")).toHaveLength(2);

    await click(chevron);
    expect(chevron?.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelectorAll("tr")).toHaveLength(1);
  });
});
