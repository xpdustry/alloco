import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { type RoutingDraft, routingDraftOf, routingProblem, routingUpdateOf } from "./routing.ts";

const AT = "2026-12-01T00:00:00.000Z";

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
  routes: [
    { path: "/docs/*", unitId: "unt_1", portId: "prt_web", stripPrefix: false },
    { path: "/api/*", unitId: "unt_2", portId: "prt_api", stripPrefix: true },
  ],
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

const route = (path: string, portId: string) => ({ key: path, path, portId, stripPrefix: false });

const proxy = (routes: RoutingDraft["routes"]): RoutingDraft => ({
  ...routingDraftOf(domain),
  routes,
});

describe("units/routing", () => {
  it("sends nothing when the routing is unchanged, even reordered", () => {
    const draft = routingDraftOf(domain);
    expect(routingUpdateOf(domain, draft)).toEqual({});
    expect(routingUpdateOf(domain, { ...draft, routes: [...draft.routes].reverse() })).toEqual({});
  });

  it("switching to a redirect drops the routes", () => {
    const draft: RoutingDraft = {
      ...routingDraftOf(domain),
      mode: "redirect",
      to: " https://a.example.org ",
    };
    expect(routingUpdateOf(domain, draft)).toEqual({
      redirect: { to: "https://a.example.org", status: 308, preservePath: true },
      routes: [],
    });
  });

  it("names a bad path before an unpicked port", () => {
    expect(routingProblem(domain.hostname, proxy([route("/api/../x/*", "")]))).toEqual({
      pointer: "/routes/0/path",
      detail: "Path must not contain . or .. segments.",
    });
    expect(routingProblem(domain.hostname, proxy([route("/api/*", "")]))?.pointer).toBe(
      "/routes/0/portId",
    );
    expect(routingProblem(domain.hostname, proxy([route("", "prt_web")]))).toEqual({
      pointer: "/routes/0/path",
      detail: "",
    });
    expect(routingProblem(domain.hostname, proxy([route("/api/*", "prt_api")]))).toBeNull();
  });

  it("refuses a redirect back to the domain itself", () => {
    const draft: RoutingDraft = {
      ...routingDraftOf(domain),
      mode: "redirect",
      to: "https://map.example.org/new",
    };
    expect(routingProblem(domain.hostname, draft)?.pointer).toBe("/redirect/to");
  });

  it("shows a stored redirect older rules took as a field problem, sending nothing for it", () => {
    const legacy: Schemas["HttpDomain"] = {
      ...domain,
      redirect: { to: "https://{.example", status: 308, preservePath: true },
      routes: [],
    };
    const draft = routingDraftOf(legacy);
    expect(routingProblem(legacy.hostname, draft)?.pointer).toBe("/redirect/to");
    expect(routingUpdateOf(legacy, draft)).toEqual({});
  });
});
