import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { calloutsOf, diagnosticsOf, resolverOf } from "./domainCheck.ts";

const resolver: Schemas["DnsResolver"] = {
  kind: "recursive",
  server: "1.1.1.1",
  name: null,
  zone: null,
  reason: null,
};

const LAST: Schemas["DomainLastCheck"] = {
  checkedAt: "2026-12-09T10:00:00Z",
  summary: "Waiting for the TXT record.",
  checks: [
    {
      check: "address",
      status: "points_elsewhere",
      name: "auth.example.com",
      expected: ["203.0.113.24"],
      found: [
        { type: "A", value: "203.0.113.24", matches: true },
        { type: "AAAA", value: "2001:db8:4::7", matches: false },
      ],
      resolver,
      error: null,
      omitted: 0,
    },
    {
      check: "txt",
      status: "missing",
      name: "_alloco-verify.auth.example.com",
      expected: ["alloco-verify=dom_1"],
      found: [],
      resolver: null,
      error: null,
      omitted: 0,
    },
  ],
  warnings: [{ code: "origin_lock_unproxied", source: "dns", detail: "DNS only" }],
};

describe("diagnosticsOf", () => {
  it("lists each check with what it expected and found", () => {
    expect(diagnosticsOf(LAST)).toEqual([
      {
        key: "address-0",
        type: "A/AAAA",
        name: "auth.example.com",
        expected: "203.0.113.24",
        found: "A 203.0.113.24, AAAA 2001:db8:4::7",
        result: { label: "Stale", tone: "danger" },
      },
      {
        key: "txt-1",
        type: "TXT",
        name: "_alloco-verify.auth.example.com",
        expected: "alloco-verify=dom_1",
        found: "missing",
        result: { label: "Missing", tone: "danger" },
      },
    ]);
  });

  it("names the resolver that answered", () => {
    expect(resolverOf(LAST)).toBe("1.1.1.1");
    expect(resolverOf({ ...LAST, checks: [] })).toBeNull();
  });
});

describe("calloutsOf", () => {
  it("says which record to remove and why origin lock refuses visitors", () => {
    expect(calloutsOf(LAST)).toEqual([
      "Stale AAAA record 2001:db8:4::7 points elsewhere. Remove it so IPv6 traffic reaches this node.",
      "Origin lock is on for a DNS-only record, which returns 403. Proxy this record through Cloudflare or turn off origin lock.",
    ]);
  });

  it("stays quiet when everything matches", () => {
    expect(calloutsOf({ ...LAST, checks: [], warnings: [] })).toEqual([]);
  });
});
