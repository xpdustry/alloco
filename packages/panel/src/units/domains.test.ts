import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import {
  directNameOf,
  directProblem,
  factsOf,
  hasDetail,
  introOf,
  keeperOf,
  portDomainNotes,
  targetsOf,
} from "./domains.ts";

type UnitPort = Schemas["UnitPort"];

const AT = "2026-12-01T00:00:00.000Z";

const port = (
  id: string,
  containerPort: number,
  protocol: UnitPort["protocol"],
  hostPort: number | null,
  http = false,
): UnitPort => ({
  id,
  unitId: "unt_1",
  containerPort,
  protocol,
  http,
  hostPort,
  createdAt: AT,
});

const WEB = port("prt_web", 8080, "tcp", null, true);
const GAME_UDP = port("prt_udp", 6567, "udp", 6567);
const GAME_TCP = port("prt_tcp", 6567, "tcp", 6567);
const QUERY = port("prt_query", 27015, "udp", 27016);
const PRIVATE = port("prt_private", 25575, "tcp", null);

const direct = (
  portId: string,
  state: Schemas["DnsState"],
  detail: string | null = null,
): Schemas["DirectDomain"] => ({
  id: "dom_direct",
  unitId: "unt_1",
  portId,
  hostname: "play.example.org",
  kind: "direct",
  dnsIntegrationId: "int_1",
  dns: { state, detail },
  createdAt: AT,
  updatedAt: AT,
});

const http: Schemas["HttpDomain"] = {
  id: "dom_http",
  unitId: "unt_1",
  portId: WEB.id,
  hostname: "map.example.org",
  kind: "http",
  acmeState: "waiting_for_dns",
  dnsIntegrationId: null,
  originLock: false,
  provisionDns: false,
  proxied: false,
  dns: null,
  routeRevision: 1,
  redirect: null,
  routes: [],
  verification: {
    name: "_alloco-verify.map.example.org",
    value: "v",
    verifiedAt: null,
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

describe("domains", () => {
  it("offers HTTP ports, and published TCP/UDP ports as one choice per host port", () => {
    expect(targetsOf([GAME_UDP, WEB, PRIVATE, GAME_TCP, QUERY])).toEqual([
      { kind: "http", portId: "prt_web", label: "8080/tcp (HTTP)" },
      {
        kind: "direct",
        portId: "prt_tcp",
        label: "6567/tcp+udp, public port 6567",
        hostPort: 6567,
      },
      {
        kind: "direct",
        portId: "prt_query",
        label: "27015/udp, public port 27016",
        hostPort: 27016,
      },
    ]);
  });

  it("names each half of a host port's pair when their container ports differ", () => {
    const [target] = targetsOf([GAME_TCP, port("prt_other", 7000, "udp", 6567)]);
    expect(target?.label).toBe("6567/tcp and 7000/udp, public port 6567");
  });

  it("never says HTTP-only when the server has TCP or UDP ports", () => {
    expect(introOf([WEB]).description).toMatch(/^Routed through the gateway over HTTPS/u);
    expect(introOf([WEB, PRIVATE]).description).toMatch(/Publish a TCP or UDP port/u);
    expect(introOf([WEB, GAME_TCP]).description).toMatch(/published TCP and UDP ports/u);
    expect(introOf([GAME_TCP]).description).not.toMatch(/HTTPS/u);
    for (const ports of [[WEB], [GAME_TCP], [WEB, GAME_TCP]]) {
      expect(introOf(ports).blocked).toBeNull();
    }
  });

  it("points at publishing a port, or adding one, when nothing can take a domain", () => {
    expect(introOf([PRIVATE]).blocked).toMatch(/^Publish a port/u);
    expect(introOf([PRIVATE]).empty).toMatch(/Ports above/u);
    expect(introOf([]).blocked).toMatch(/^Add a port/u);
  });

  it("takes one exact name for a TCP or UDP port", () => {
    expect(directProblem("")).toBe("");
    expect(directProblem("*.example.org")).toMatch(/wildcard/u);
    expect(directProblem("localhost")).toMatch(/full hostname/u);
    expect(directProblem("play.example.org")).toBeNull();
  });

  it("keeps the records by hand while no integration is offered", () => {
    expect(keeperOf(null, "cloudflare")).toBe("manual");
    expect(keeperOf(0, "cloudflare")).toBe("manual");
    expect(keeperOf(2, null)).toBe("cloudflare");
    expect(keeperOf(2, "manual")).toBe("manual");
  });

  it("shows a direct domain's host port, records and DNS-only access, with Retry on trouble", () => {
    const synced = factsOf(direct(GAME_TCP.id, "synced"), [GAME_TCP]);
    expect(synced).toMatchObject({
      certificate: "Direct (6567)",
      records: { label: "Synced" },
      access: "DNS only",
      check: null,
    });
    expect(hasDetail(synced)).toBe(false);
    const failed = factsOf(direct(GAME_TCP.id, "conflict", "A record holds it."), [GAME_TCP]);
    expect(failed).toMatchObject({ check: "Retry", problem: "A record holds it." });
    expect(hasDetail(failed)).toBe(true);
    expect(factsOf(direct("prt_gone", "pending"), []).certificate).toBe("Direct");
  });

  it("shows an HTTP domain's certificate, its records by hand, and its access", () => {
    const waiting = factsOf(http, [WEB]);
    expect(waiting).toMatchObject({
      certificate: { label: "Waiting for DNS" },
      records: null,
      access: "Public",
      check: "Check DNS",
      manual: true,
    });
    const kept = factsOf(
      {
        ...http,
        acmeState: "active",
        dnsIntegrationId: "int_1",
        provisionDns: true,
        proxied: true,
        originLock: true,
        dns: { state: "failed", detail: "Cloudflare refused the token." },
      },
      [WEB],
    );
    expect(kept).toMatchObject({
      records: { label: "Failed" },
      proxied: true,
      access: "Cloudflare only",
      check: "Retry",
      problem: "Cloudflare refused the token.",
      manual: false,
    });
  });

  it("names both halves of a pair by a synced direct domain, and nothing before it syncs", () => {
    const ports = [GAME_TCP, GAME_UDP, QUERY];
    const synced = [http, direct(GAME_TCP.id, "synced")];
    expect(directNameOf(GAME_TCP, ports, synced)).toBe("play.example.org");
    expect(directNameOf(GAME_UDP, ports, synced)).toBe("play.example.org");
    expect(directNameOf(QUERY, ports, synced)).toBeUndefined();
    expect(directNameOf(GAME_UDP, ports, [direct(GAME_TCP.id, "pending")])).toBeUndefined();
    expect(directNameOf(PRIVATE, [...ports, PRIVATE], synced)).toBeUndefined();
  });

  it("warns that making a port private deletes its direct domains, and keeps its HTTP ones", () => {
    expect(portDomainNotes([http, direct(GAME_TCP.id, "synced")], GAME_TCP.id)).toEqual({
      kept: null,
      direct:
        "play.example.org follows a new public port. Making the port private deletes it and the DNS records alloco keeps for it.",
    });
    expect(portDomainNotes([http, { ...http, id: "dom_2" }], WEB.id)).toEqual({
      kept: "2 domains will stay linked to this port.",
      direct: null,
    });
    expect(portDomainNotes([direct(GAME_TCP.id, "synced")], GAME_UDP.id)).toEqual({
      kept: null,
      direct: null,
    });
  });
});
