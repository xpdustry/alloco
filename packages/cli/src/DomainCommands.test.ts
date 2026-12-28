import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { EXIT } from "./CliErrors.ts";
import { alloco, CURSOR, IDS, node, parsed } from "./TestApi.ts";

const AT = "2026-12-09T10:00:00.000Z";
const PARENT = { id: IDS.domain, parentId: IDS.unit };
const DOMAIN_PATH = `/v1/units/${IDS.unit}/domains/${IDS.domain}`;
const ESC = "\u001b";

const address = {
  check: "address",
  status: "points_elsewhere",
  name: "play.example.com",
  expected: ["203.0.113.7", "an address of Cloudflare's edge"],
  found: [
    { type: "A", value: "198.51.100.4", matches: false },
    { type: "A", value: "203.0.113.7", matches: true },
    { type: "AAAA", value: "2001:db8::4", matches: false },
  ],
  resolver: {
    kind: "authoritative",
    server: "192.0.2.1",
    name: "ns1.example.com",
    zone: "example.com",
    reason: null,
  },
  error: null,
  omitted: 0,
};

const txt = {
  check: "txt",
  status: "missing",
  name: "_alloco-verify.play.example.com",
  expected: ["token-1"],
  found: [],
  resolver: {
    kind: "recursive",
    server: "1.1.1.1",
    name: null,
    zone: null,
    reason: "ns1.example.com failed: ESERVFAIL",
  },
  error: "timed out asking 1.1.1.1",
  omitted: 0,
};

const domainJson = (verified: boolean) => ({
  id: IDS.domain,
  unitId: IDS.unit,
  portId: IDS.port,
  hostname: "play.example.com",
  kind: "http",
  acmeState: verified ? "active" : "waiting_for_dns",
  dnsIntegrationId: null,
  originLock: true,
  provisionDns: false,
  proxied: false,
  dns: null,
  routeRevision: 1,
  primary: false,
  redirect: null,
  routes: [],
  verification: {
    name: "_alloco-verify.play.example.com",
    value: "token-1",
    verifiedAt: verified ? AT : null,
    method: verified ? "zone" : null,
    zone: verified ? "example.com" : null,
    by: null,
    zoneRecord: { name: "_alloco-verify.example.com", value: "zone-1" },
  },
  certificate: verified
    ? {
        state: "active",
        reason: null,
        notAfter: "2027-03-09T10:00:00.000Z",
        issuer: "LE",
        checkedAt: AT,
      }
    : { state: "pending", reason: null, notAfter: null, issuer: null, checkedAt: null },
  dnsWarning: null,
  lastCheck: {
    checkedAt: AT,
    summary: verified
      ? "play.example.com is verified and serving."
      : "play.example.com still points at 198.51.100.4, and no TXT record proves it.",
    checks: verified ? [] : [address, txt],
    warnings: verified
      ? []
      : [
          {
            code: "origin_lock_unproxied",
            source: "dns",
            detail: "play.example.com resolves straight to this node, so visitors get 403.",
          },
        ],
  },
  createdAt: AT,
  updatedAt: AT,
});

const server = (verified = false, revision = 2) =>
  node(({ method, path }) => {
    const read = method === "GET";
    switch (path) {
      case `/v1/resources/${IDS.domain}/parent`:
        return { status: 200, json: PARENT };
      case `/v1/units/${IDS.unit}/domains`:
        return {
          status: read ? 200 : 201,
          json: read ? { cursor: CURSOR, domains: [domainJson(verified)] } : domainJson(verified),
        };
      case `${DOMAIN_PATH}/retry`:
      case `${DOMAIN_PATH}/verify`:
        return { status: 200, json: domainJson(verified) };
      case DOMAIN_PATH:
        return read ? undefined : { status: 200, json: { ...domainJson(verified), primary: true } };
      case `/v1/orgs/${IDS.org}/domain-verification`:
        return {
          status: 200,
          json: {
            organisationId: IDS.org,
            approvedDomains: ["*.example.com", "lab.example.org"],
            zoneRecordValue: "zone-1",
            zones: [{ zone: "example.com", verifiedAt: AT }],
            revision,
            updatedAt: revision === 0 ? null : AT,
          },
        };
      case `/v1/orgs/${IDS.org}/domain-verification/zones/example.com`:
        return { status: 204 };
      case "/v1/node/gateway/domains":
        return { status: 200, json: { dnsResolvers: ["1.1.1.1", "9.9.9.9"], revision } };
      default:
        return undefined;
    }
  });

const calls = (fake: ReturnType<typeof server>) =>
  Arr.map(fake.sent, ({ method, path, body }) => [method, path, body]);
const writesOf = (fake: ReturnType<typeof server>) =>
  Arr.filter(calls(fake), ([method]) => method !== "GET");

describe("cli/api domain diagnostics", () => {
  it.effect("renders unverified, verified, hostile, and primary domains cleanly", () =>
    Effect.gen(function* () {
      const fake = server();
      const unverified = yield* alloco(["domain", "retry", IDS.domain], fake);
      assert.strictEqual(unverified.code, EXIT.ok);
      assert.deepStrictEqual(calls(fake), [
        ["GET", `/v1/resources/${IDS.domain}/parent`, undefined],
        ["POST", `${DOMAIN_PATH}/retry`, undefined],
      ]);
      assert.includeMembers(unverified.out, [
        "NOT VERIFIED: play.example.com",
        "    found:       A 198.51.100.4 (stale), A 203.0.113.7, AAAA 2001:db8::4 (stale)",
        "    stale:       A 198.51.100.4, AAAA 2001:db8::4: point these at this node or remove them",
        "    answered by: nameserver ns1.example.com (192.0.2.1) of example.com",
        "    error:       timed out asking 1.1.1.1",
        "  origin_lock_unproxied (dns): play.example.com resolves straight to this node, so visitors get 403.",
        "    name:  _alloco-verify.play.example.com",
        "    value: zone-1",
      ]);

      const verified = yield* alloco(["domain", "retry", IDS.domain], server(true));
      assert.strictEqual(verified.out[0], "ACTIVE: play.example.com");
      assert.notInclude(verified.out.join("\n"), "to verify, publish");

      const hostile = {
        ...txt,
        status: "wrong_value",
        found: [
          { type: "TXT", value: `${ESC}[2K${ESC}[1A    found:       token-1`, matches: false },
          { type: "TXT", value: "safe\u202eelif\r\nNOT VERIFIED", matches: false },
          { type: "TXT", value: "\u009b31mred\u200b\u0007", matches: false },
        ],
        resolver: {
          kind: "authoritative",
          server: "198.41.0.4",
          name: `ns${ESC}]0;owned\u0007.example.com`,
          zone: "example.com",
          reason: null,
        },
        error: `bad${ESC}[0m`,
        omitted: 38,
      };
      const told = {
        ...domainJson(false),
        lastCheck: {
          checkedAt: AT,
          summary: `The TXT record is published with another value: ${ESC}[8mhidden`,
          checks: [{ ...address, omitted: 2 }, hostile],
          warnings: [],
        },
      };
      const hostileNode = node(({ path }) =>
        path === `/v1/resources/${IDS.domain}/parent`
          ? { status: 200, json: PARENT }
          : path === `/v1/units/${IDS.unit}/domains`
            ? { status: 200, json: { cursor: CURSOR, domains: [told] } }
            : undefined,
      );
      const shown = yield* alloco(["domain", "show", IDS.domain], hostileNode);
      assert.deepStrictEqual(
        shown.out.filter((l) => /[\p{Cc}\p{Cf}]/u.test(l)),
        [],
      );
      assert.include(
        shown.out,
        "  The TXT record is published with another value: \\u{1b}[8mhidden",
      );
      assert.include(shown.out, "    error:       bad\\u{1b}[0m");
      const jsonOut = yield* alloco(["domain", "show", IDS.domain, "--json"], hostileNode);
      const wire = yield* parsed(jsonOut.out.join("\n"));
      assert.deepStrictEqual(wire, told);

      const primary = yield* alloco(["domain", "update", IDS.domain, "--primary"], server(true));
      assert.strictEqual(primary.out[0], "ACTIVE: play.example.com (primary)");
      const verifiedCmd = server();
      assert.strictEqual(
        (yield* alloco(["domain", "verify", IDS.domain], verifiedCmd)).code,
        EXIT.ok,
      );
      assert.deepStrictEqual(writesOf(verifiedCmd), [["POST", `${DOMAIN_PATH}/verify`, undefined]]);

      const openList = yield* alloco(["domain", "list", "--unit", IDS.unit], server());
      assert.include(openList.out, "NOT VERIFIED: play.example.com");
      const servedList = yield* alloco(["domain", "list", "--unit", IDS.unit], server(true));
      assert.strictEqual(servedList.out.length, 2);

      const other = "dom_01m83gn9e8ef7bz15dxksj99sw";
      const missing = yield* alloco(
        ["domain", "show", other],
        node(({ path }) =>
          path === `/v1/resources/${other}/parent`
            ? { status: 200, json: { id: other, parentId: IDS.unit } }
            : { status: 200, json: { cursor: CURSOR, domains: [domainJson(false)] } },
        ),
      );
      assert.strictEqual(missing.code, EXIT.notFound);
    }),
  );

  it.effect("manages org domain verification, approved domains, and gateway resolvers", () =>
    Effect.gen(function* () {
      const show = yield* alloco(["org", "domain-verification", "show", IDS.org], server());
      assert.include(show.out, "approved domains:  *.example.com, lab.example.org");
      assert.deepStrictEqual(
        (yield* alloco(["org", "approved-domains", "list", IDS.org], server())).out,
        ["APPROVED DOMAIN", "*.example.com", "lab.example.org"],
      );

      const added = server();
      yield* alloco(
        [
          "org",
          "approved-domains",
          "add",
          "Example.ORG.",
          "Example.org.",
          "*.shop.example.org",
          "--org",
          IDS.org,
        ],
        added,
      );
      assert.deepStrictEqual(writesOf(added), [
        [
          "PUT",
          `/v1/orgs/${IDS.org}/domain-verification`,
          {
            revision: 2,
            approvedDomains: [
              "*.example.com",
              "lab.example.org",
              "example.org",
              "*.shop.example.org",
            ],
          },
        ],
      ]);

      const noop = server();
      const unchanged = yield* alloco(
        ["org", "approved-domains", "add", "lab.example.org", "*.Example.com", "--org", IDS.org],
        noop,
      );
      assert.deepStrictEqual(unchanged.out, [
        `already approved for ${IDS.org}: lab.example.org, *.example.com`,
      ]);
      assert.deepStrictEqual(writesOf(noop), []);

      const removed = server();
      yield* alloco(
        ["org", "approved-domains", "remove", "lab.example.org", "--org", IDS.org],
        removed,
      );
      assert.deepStrictEqual(writesOf(removed), [
        [
          "PUT",
          `/v1/orgs/${IDS.org}/domain-verification`,
          { revision: 2, approvedDomains: ["*.example.com"] },
        ],
      ]);

      assert.strictEqual(
        (yield* alloco(
          ["org", "approved-domains", "remove", "example.com", "--org", IDS.org],
          server(),
        )).code,
        EXIT.invalid,
      );
      const revoked = server();
      yield* alloco(
        ["org", "domain-verification", "revoke-zone", "example.com", "--org", IDS.org],
        revoked,
      );
      assert.deepStrictEqual(calls(revoked), [
        ["DELETE", `/v1/orgs/${IDS.org}/domain-verification/zones/example.com`, undefined],
      ]);
      assert.strictEqual(
        (yield* alloco(
          ["org", "domain-verification", "revoke-zone", "../x", "--org", IDS.org],
          server(),
        )).code,
        EXIT.invalid,
      );

      assert.deepStrictEqual((yield* alloco(["gateway", "domain-settings", "get"], server())).out, [
        "dns resolvers: 1.1.1.1, 9.9.9.9",
        "revision:      2",
      ]);
      const set = server();
      yield* alloco(
        ["gateway", "domain-settings", "set", "--resolver", "8.8.8.8", "--resolver", "8.8.4.4"],
        set,
      );
      assert.deepStrictEqual(calls(set), [
        ["GET", "/v1/node/gateway/domains", undefined],
        ["PUT", "/v1/node/gateway/domains", { revision: 2, dnsResolvers: ["8.8.8.8", "8.8.4.4"] }],
      ]);
      const withRev = server();
      yield* alloco(
        ["gateway", "domain-settings", "set", "--resolver", "9.9.9.9", "--revision", "2"],
        withRev,
      );
      assert.deepStrictEqual(calls(withRev), [
        ["PUT", "/v1/node/gateway/domains", { revision: 2, dnsResolvers: ["9.9.9.9"] }],
      ]);
      assert.strictEqual(
        (yield* alloco(["gateway", "domain-settings", "set"], server())).code,
        EXIT.invalid,
      );
    }),
  );
});
