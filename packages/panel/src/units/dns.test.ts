import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import {
  addressRecords,
  claimProblem,
  domainRecords,
  domainUpdateOf,
  draftOfDomain,
  inZone,
  settle,
} from "./dns.ts";

const NODE = ["203.0.113.7", "198.51.100.9", "2001:db8:0:0::7"];

const domain: Schemas["HttpDomain"] = {
  id: "dom_01m85gqsfzechbs1mkz6dfye63",
  unitId: "unt_01m85gqsfzechbs1mkz6dfye63",
  portId: "prt_01m85gqsfzechbs1mkz6dfye63",
  hostname: "*.play.example.org",
  kind: "http",
  acmeState: "active",
  dnsIntegrationId: "int_1",
  originLock: false,
  provisionDns: true,
  proxied: true,
  dns: { state: "synced", detail: null },
  routeRevision: 1,
  primary: false,
  redirect: null,
  routes: [],
  verification: {
    name: "_alloco-verify.play.example.org",
    value: "alloco-verify=abc",
    verifiedAt: null,
    method: null,
    zone: null,
    by: null,
    zoneRecord: null,
  },
  certificate: { state: "active", reason: null, notAfter: null, issuer: null, checkedAt: null },
  dnsWarning: null,
  lastCheck: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

describe("dns", () => {
  it("holds a name in a zone by whole labels, wildcards by the name under them", () => {
    expect(inZone("example.org", "example.org")).toBe(true);
    expect(inZone("play.example.org", "Example.org.")).toBe(true);
    expect(inZone("*.example.org", "example.org")).toBe(true);
    expect(inZone("play.notexample.org", "example.org")).toBe(false);
  });

  it("refuses a wildcard claim without an integration", () => {
    const none = { integration: "", provisionDns: false, proxied: false, originLock: false };
    expect(claimProblem("*.example.org", none)).toMatch(/Cloudflare integration/u);
    expect(claimProblem("*.example.org", { ...none, integration: "int_1" })).toBeNull();
    expect(claimProblem("example.org", none)).toBeNull();
  });

  it("points a domain at the node's first IPv4 and IPv6, beside its proof", () => {
    expect(domainRecords(domain, NODE)).toEqual([
      { type: "A", name: "*.play.example.org", value: "203.0.113.7" },
      { type: "AAAA", name: "*.play.example.org", value: "2001:db8::7" },
      { type: "TXT", name: "_alloco-verify.play.example.org", value: "alloco-verify=abc" },
    ]);
  });

  it("points a direct domain's name at the node alone, with no proof to add", () => {
    expect(addressRecords("play.example.org", NODE)).toEqual([
      { type: "A", name: "play.example.org", value: "203.0.113.7" },
      { type: "AAAA", name: "play.example.org", value: "2001:db8::7" },
    ]);
    expect(addressRecords("play.example.org", ["2001:db8::7"]).map((each) => each.type)).toEqual([
      "AAAA",
    ]);
  });

  it("drops record keeping without an offered integration, and the proxy without records", () => {
    const draft = draftOfDomain(domain);
    expect(settle(draft, [])).toEqual({
      ...draft,
      integration: "",
      provisionDns: false,
      proxied: false,
    });
    expect(settle({ ...draft, provisionDns: false }, ["int_1"]).proxied).toBe(false);
  });

  it("sends only the settings that changed", () => {
    const draft = draftOfDomain(domain);
    expect(domainUpdateOf(domain, draft)).toEqual({});
    expect(
      domainUpdateOf(domain, { ...draft, integration: "", provisionDns: false, proxied: false }),
    ).toEqual({
      dnsIntegrationId: null,
      provisionDns: false,
      proxied: false,
    });
  });
});
