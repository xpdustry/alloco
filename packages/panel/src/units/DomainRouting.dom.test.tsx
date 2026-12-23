import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { testUnit } from "../test/fixtures.ts";
import { DomainRoutingFields } from "./DomainRouting.tsx";
import { routingDraftOf } from "./routing.ts";

const AT = "2026-12-01T00:00:00.000Z";

const unit = testUnit({
  name: "web",
  kind: "app",
  config: {},
  createdAt: AT,
});

const domain: Schemas["HttpDomain"] = {
  id: "dom_http",
  unitId: "unt_1",
  portId: "prt_web",
  hostname: "map.example.org",
  kind: "http",
  acmeState: "active",
  dnsIntegrationId: null,
  originLock: false,
  provisionDns: false,
  proxied: false,
  dns: null,
  routeRevision: 1,
  primary: false,
  redirect: null,
  routes: [],
  verification: {
    name: "_alloco-verify.map.example.org",
    value: "v",
    verifiedAt: AT,
    method: null,
    zone: null,
    by: null,
    zoneRecord: null,
  },
  certificate: { state: "pending", reason: null, notAfter: null, issuer: null, checkedAt: null },
  dnsWarning: null,
  lastCheck: null,
  createdAt: AT,
  updatedAt: AT,
};

const draft = { ...routingDraftOf(domain), mode: "redirect" as const, to: "ftp://nope" };
const PROBLEM = { pointer: "/redirect/to", detail: "Redirect to an http or https URL." };

describe("DomainRoutingFields", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("ignores a close while a problem holds it open, so fixing the problem leaves it open", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 503 }));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const client = createQueryClient({ retryDelay: 0 });
    const render = (problem: typeof PROBLEM | null) =>
      act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <DomainRoutingFields
              unit={unit}
              domain={domain}
              draft={draft}
              problem={problem}
              onChange={() => {}}
            />
          </QueryClientProvider>,
        ),
      );
    const trigger = () => host.querySelector<HTMLButtonElement>("button[aria-expanded]");
    const expanded = () => trigger()?.getAttribute("aria-expanded");
    const click = () => act(async () => trigger()?.click());

    await render(null);
    expect(expanded()).toBe("false");
    await click();
    await render(PROBLEM);
    await click();
    expect(expanded()).toBe("true");
    await render(null);
    expect(expanded()).toBe("true");

    await click();
    expect(expanded()).toBe("false");
    await act(async () => root.unmount());
  });

  it("says the ports could not be loaded, not that there are none, when the servers fail to load", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 503 }));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const client = createQueryClient({ retryDelay: 0 });
    const route = { key: "api", path: "/api/*", portId: "", stripPrefix: false };
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <DomainRoutingFields
            unit={unit}
            domain={domain}
            draft={{ ...routingDraftOf(domain), routes: [route] }}
            problem={null}
            onChange={() => {}}
          />
        </QueryClientProvider>,
      ),
    );
    await act(async () => host.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click());

    await vi.waitFor(() => expect(host.textContent).toContain("Ports could not be loaded"));
    expect(host.textContent).not.toContain("No other HTTP ports");
    await act(async () => root.unmount());
  });
});
