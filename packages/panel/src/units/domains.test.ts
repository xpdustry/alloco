import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import {
  directDomainOf,
  directProblem,
  endpointsForPort,
  factsOf,
  domainNotice,
  portsForDomain,
  introOf,
  keeperOf,
  portAccess,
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
  primary: false,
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
  primary: false,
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
  it("labels published ports and domain targets public, including paths from other servers", () => {
    expect(portAccess(GAME_TCP, [], undefined)).toBe("Public");
    expect(portAccess(PRIVATE, [], undefined)).toBe("Private");
    expect(portAccess(WEB, [http], [])).toBe("Public");
    expect(portAccess(WEB, [], [WEB.id])).toBe("Public");
    expect(portAccess(WEB, [], [])).toBe("Private");
    expect(portAccess(WEB, [], undefined)).toBe("Unknown");
  });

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

  it("describes the available targets when there are no domains", () => {
    expect(introOf([WEB]).empty).toMatch(/HTTPS/u);
    expect(introOf([WEB, PRIVATE]).empty).toMatch(/HTTPS/u);
    expect(introOf([WEB, GAME_TCP]).empty).toMatch(/published port/u);
    expect(introOf([GAME_TCP]).empty).not.toMatch(/HTTPS/u);
    for (const ports of [[WEB], [GAME_TCP], [WEB, GAME_TCP]]) {
      expect(introOf(ports).blocked).toBeNull();
    }
  });

  it("points at publishing a port, or adding one, when nothing can take a domain", () => {
    expect(introOf([PRIVATE]).blocked).toMatch(/^Publish a port/u);
    expect(introOf([PRIVATE]).empty).toMatch(/HTTP port/u);
    expect(introOf([]).blocked).toMatch(/^Add an HTTP/u);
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
      retry: false,
    });
    expect(domainNotice(direct(GAME_TCP.id, "synced"), synced)).toBeNull();
    const failed = factsOf(direct(GAME_TCP.id, "conflict", "A record holds it."), [GAME_TCP]);
    expect(failed).toMatchObject({ retry: true, problem: "A record holds it." });
    expect(domainNotice(direct(GAME_TCP.id, "conflict"), failed)).toBe("A record holds it.");
    expect(factsOf(direct("prt_gone", "pending"), []).certificate).toBe("Direct");
  });

  it("shows an HTTP domain's certificate, its records by hand, and its access", () => {
    const waiting = factsOf(http, [WEB]);
    expect(waiting).toMatchObject({
      certificate: { label: "Waiting for DNS" },
      records: null,
      access: "Public",
      retry: false,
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
      retry: true,
      problem: "Cloudflare refused the token.",
      manual: false,
    });
  });

  it("separates DNS authorization from the certificate served by the gateway", () => {
    const ready = { ...http, acmeState: "active" as const };
    expect(factsOf(ready, [WEB]).certificate).toMatchObject({ label: "Pending" });
    const failed = {
      ...ready,
      certificate: { ...ready.certificate, state: "failed" as const, reason: "Expired" },
    };
    const facts = factsOf(failed, [WEB]);
    expect(facts.certificate).toMatchObject({ label: "Failed", tone: "danger" });
    expect(domainNotice(failed, facts)).toBe("Expired");
    expect(
      factsOf({ ...ready, certificate: { ...ready.certificate, state: "active" } }, [WEB])
        .certificate,
    ).toMatchObject({ label: "Active" });
  });

  it("matches direct names by public port and HTTP routes by destination", () => {
    const other = port("prt_api", 8081, "tcp", null, true);
    const ports = [WEB, GAME_TCP, { ...GAME_UDP, containerPort: 7777 }, other, PRIVATE];
    expect(portsForDomain(direct(GAME_TCP.id, "synced"), ports)).toEqual(ports.slice(1, 3));
    expect(portsForDomain(direct("missing", "synced"), ports)).toEqual([]);
    const route = { path: "/api", stripPrefix: false, portId: other.id, unitId: other.unitId };
    expect(portsForDomain({ ...http, routes: [route, { ...route, path: "/v2" }] }, ports)).toEqual([
      WEB,
      other,
    ]);
    expect(
      portsForDomain(
        { ...http, redirect: { status: 308, to: "https://example.org", preservePath: true } },
        ports,
      ),
    ).toEqual([]);
  });

  it("copies only the paths reaching the selected port and the public port for a direct name", () => {
    const api = port("prt_api", 9090, "tcp", null, true);
    const route = { path: "/api", stripPrefix: true, portId: api.id, unitId: api.unitId };
    const routed = { ...http, routes: [route, { ...route, path: "/v2" }] };
    expect(endpointsForPort(routed, WEB)).toEqual([http.hostname]);
    expect(endpointsForPort(routed, api)).toEqual(["map.example.org/api", "map.example.org/v2"]);
    expect(endpointsForPort(direct(QUERY.id, "synced"), QUERY)).toEqual(["play.example.org:27016"]);
  });

  it("names both halves of a pair by a synced direct domain, and nothing before it syncs", () => {
    const ports = [GAME_TCP, GAME_UDP, QUERY];
    const synced = [http, direct(GAME_TCP.id, "synced")];
    expect(directDomainOf(GAME_TCP, ports, synced)?.hostname).toBe("play.example.org");
    expect(directDomainOf(GAME_UDP, ports, synced)?.hostname).toBe("play.example.org");
    const preferred = {
      ...direct(GAME_UDP.id, "synced"),
      id: "dom_other",
      hostname: "arena.example.org",
      primary: true,
    };
    expect(directDomainOf(GAME_TCP, ports, [...synced, preferred])).toBe(preferred);
    expect(directDomainOf(QUERY, ports, synced)).toBeUndefined();
    expect(directDomainOf(GAME_UDP, ports, [direct(GAME_TCP.id, "pending")])).toBeUndefined();
    expect(directDomainOf(PRIVATE, [...ports, PRIVATE], synced)).toBeUndefined();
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
