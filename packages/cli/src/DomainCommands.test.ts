/**
 * What `domain` prints of a DNS check, so an operator sees what to fix without reading JSON, and
 * what the verification commands send: the org's approved domains and proven zones, and the node's
 * fallback resolvers.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { EXIT } from "./CliErrors.ts";
import { alloco, CURSOR, node, parsed, UNIT } from "./TestApi.ts";

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const PORT = "prt_01m83gn9e8ef7bz15dxksj99sv";
const DOMAIN = "dom_01m83gn9e8ef7bz15dxksj99sv";
const AT = "2026-12-09T10:00:00.000Z";

const PARENT = { id: DOMAIN, parentId: UNIT };
const DOMAIN_PATH = `/v1/units/${UNIT}/domains/${DOMAIN}`;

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

const ESC = "\u001b";
/** A check of records their publisher wrote for the operator's terminal rather than for alloco. */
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

const domainJson = (verified: boolean) => ({
  id: DOMAIN,
  unitId: UNIT,
  portId: PORT,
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

const verificationJson = (revision: number) => ({
  organisationId: ORG,
  approvedDomains: ["*.example.com", "lab.example.org"],
  zoneRecordValue: "zone-1",
  zones: [{ zone: "example.com", verifiedAt: AT }],
  revision,
  updatedAt: revision === 0 ? null : AT,
});

const settingsJson = (revision: number) => ({
  dnsResolvers: ["1.1.1.1", "9.9.9.9"],
  revision,
});

/** A node holding the domain, the org's verification and the node's settings, answering writes with them. */
const server = (verified = false, revision = 2) =>
  node(({ method, path }) => {
    const read = method === "GET";
    switch (path) {
      case `/v1/resources/${DOMAIN}/parent`:
        return { status: 200, json: PARENT };
      case `/v1/units/${UNIT}/domains`:
        return {
          status: read ? 200 : 201,
          json: read ? { cursor: CURSOR, domains: [domainJson(verified)] } : domainJson(verified),
        };
      case `${DOMAIN_PATH}/retry`:
      case `${DOMAIN_PATH}/verify`:
        return { status: 200, json: domainJson(verified) };
      case DOMAIN_PATH:
        return read ? undefined : { status: 200, json: { ...domainJson(verified), primary: true } };
      case `/v1/orgs/${ORG}/domain-verification`:
        return { status: 200, json: verificationJson(revision) };
      case `/v1/orgs/${ORG}/domain-verification/zones/example.com`:
        return { status: 204 };
      case "/v1/node/gateway/domains":
        return { status: 200, json: settingsJson(revision) };
      default:
        return undefined;
    }
  });

const calls = (fake: ReturnType<typeof server>) =>
  Arr.map(fake.sent, ({ method, path, body }) => [method, path, body]);

const writesOf = (fake: ReturnType<typeof server>) =>
  Arr.filter(calls(fake), ([method]) => method !== "GET");

describe("cli/api domain diagnostics", () => {
  it.effect("prints what a retry that still fails found, without failing", () =>
    Effect.gen(function* () {
      const fake = server();
      const ran = yield* alloco(["domain", "retry", DOMAIN], fake);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(calls(fake), [
        ["GET", `/v1/resources/${DOMAIN}/parent`, undefined],
        ["POST", `${DOMAIN_PATH}/retry`, undefined],
      ]);
      assert.deepStrictEqual(ran.out, [
        "NOT VERIFIED: play.example.com",
        "domain:       dom_01m83gn9e8ef7bz15dxksj99sv",
        "port:         prt_01m83gn9e8ef7bz15dxksj99sv",
        "verification: NOT VERIFIED",
        "certificate:  waiting for DNS",
        "records:      -",
        "last check: 2026-12-09T10:00:00.000Z",
        "  play.example.com still points at 198.51.100.4, and no TXT record proves it.",
        "  address: points_elsewhere at play.example.com",
        "    expected:    203.0.113.7, an address of Cloudflare's edge",
        "    found:       A 198.51.100.4 (stale), A 203.0.113.7, AAAA 2001:db8::4 (stale)",
        "    stale:       A 198.51.100.4, AAAA 2001:db8::4: point these at this node or remove them",
        "    answered by: nameserver ns1.example.com (192.0.2.1) of example.com",
        "  txt: missing at _alloco-verify.play.example.com",
        "    expected:    token-1",
        "    found:       nothing",
        "    answered by: recursive resolver 1.1.1.1 (may be minutes old; asked because ns1.example.com failed: ESERVFAIL)",
        "    error:       timed out asking 1.1.1.1",
        "warnings:",
        "  origin_lock_unproxied (dns): play.example.com resolves straight to this node, so visitors get 403.",
        "to verify, publish one TXT record:",
        "  this domain only:",
        "    name:  _alloco-verify.play.example.com",
        "    value: token-1",
        "  the whole zone, for every claim of the organisation beneath it:",
        "    name:  _alloco-verify.example.com",
        "    value: zone-1",
        "or ask someone with node.settings: alloco domain verify <domain>",
      ]);
    }),
  );

  it.effect("prints a verified domain without the record to publish", () =>
    Effect.gen(function* () {
      const ran = yield* alloco(["domain", "retry", DOMAIN], server(true));
      assert.deepStrictEqual(ran.out, [
        "ACTIVE: play.example.com",
        "domain:       dom_01m83gn9e8ef7bz15dxksj99sv",
        "port:         prt_01m83gn9e8ef7bz15dxksj99sv",
        "verification: verified by a zone the organisation proved (example.com, 2026-12-09T10:00:00.000Z)",
        "certificate:  active until 2027-03-09T10:00:00.000Z",
        "records:      -",
        "last check: 2026-12-09T10:00:00.000Z",
        "  play.example.com is verified and serving.",
      ]);
    }),
  );

  it.effect(
    "prints nothing a DNS record could make the terminal obey, and says what a check left out",
    () =>
      Effect.gen(function* () {
        const told = {
          ...domainJson(false),
          lastCheck: {
            checkedAt: AT,
            summary: `The TXT record is published with another value: ${ESC}[8mhidden`,
            checks: [{ ...address, omitted: 2 }, hostile],
            warnings: [],
          },
        };
        const fake = node(({ path }) =>
          path === `/v1/resources/${DOMAIN}/parent`
            ? { status: 200, json: PARENT }
            : path === `/v1/units/${UNIT}/domains`
              ? { status: 200, json: { cursor: CURSOR, domains: [told] } }
              : undefined,
        );
        const shown = yield* alloco(["domain", "show", DOMAIN], fake);
        assert.strictEqual(shown.code, EXIT.ok);
        // C0, DEL, C1, and the characters that reorder or hide text.
        const steering = /[\p{Cc}\p{Cf}]/u;
        assert.deepStrictEqual(
          shown.out.filter((line) => steering.test(line)),
          [],
        );
        assert.includeMembers(shown.out, [
          "  The TXT record is published with another value: \\u{1b}[8mhidden",
          "    found:       A 198.51.100.4 (stale), A 203.0.113.7, AAAA 2001:db8::4 (stale), and 2 more not shown",
          "    found:       TXT \\u{1b}[2K\\u{1b}[1A    found:       token-1 (no match), TXT safe\\u{202e}elif\\u{d}\\u{a}NOT VERIFIED (no match), TXT \\u{9b}31mred\\u{200b}\\u{7} (no match), and 38 more not shown",
          "    answered by: nameserver ns\\u{1b}]0;owned\\u{7}.example.com (198.41.0.4) of example.com",
          "    error:       bad\\u{1b}[0m",
        ]);

        const listed = yield* alloco(["domain", "list", "--unit", UNIT], fake);
        assert.deepStrictEqual(
          listed.out.filter((line) => steering.test(line)),
          [],
        );

        // JSON is for programs: it carries what was found, as JSON spells it.
        const json = yield* alloco(["domain", "show", DOMAIN, "--json"], fake);
        const wire = yield* parsed(json.out.join("\n"));
        assert.deepStrictEqual(wire, told);
      }),
  );

  it.effect("carries the whole check in JSON", () =>
    Effect.gen(function* () {
      const ran = yield* alloco(["domain", "retry", DOMAIN, "--json"], server());
      assert.strictEqual(ran.code, EXIT.ok);
      const wire = yield* parsed(ran.out.join("\n"));
      assert.deepStrictEqual(wire, domainJson(false));
    }),
  );

  it.effect("lists domains with how each is verified, spelling out the ones not served", () =>
    Effect.gen(function* () {
      const primary = yield* alloco(
        ["domain", "list", "--unit", UNIT],
        node(() => ({
          status: 200,
          json: { cursor: CURSOR, domains: [{ ...domainJson(true), primary: true }] },
        })),
      );
      assert.include(primary.out[1] ?? "", "http (primary)");
      const open = yield* alloco(["domain", "list", "--unit", UNIT], server());
      assert.match(open.out[0] ?? "", /^DOMAIN\s+HOSTNAME\s+KIND\s+VERIFIED\s+CERTIFICATE/u);
      assert.match(open.out[1] ?? "", /play\.example\.com\s+http\s+NO\s+waiting for DNS/u);
      assert.include(open.out, "NOT VERIFIED: play.example.com");
      assert.include(open.out, "    name:  _alloco-verify.play.example.com");
      const served = yield* alloco(["domain", "list", "--unit", UNIT], server(true));
      assert.strictEqual(served.out.length, 2);
      assert.match(served.out[1] ?? "", /play\.example\.com\s+http\s+zone\s+active until/u);
    }),
  );

  it.effect("shows one domain by its ID alone, and refuses one its unit does not hold", () =>
    Effect.gen(function* () {
      const shown = yield* alloco(["domain", "show", DOMAIN], server());
      assert.strictEqual(shown.out[0], "NOT VERIFIED: play.example.com");
      const other = "dom_01m83gn9e8ef7bz15dxksj99sw";
      const missing = yield* alloco(
        ["domain", "show", other],
        node(({ path }) =>
          path === `/v1/resources/${other}/parent`
            ? { status: 200, json: { id: other, parentId: UNIT } }
            : path === `/v1/units/${UNIT}/domains`
              ? { status: 200, json: { cursor: CURSOR, domains: [domainJson(false)] } }
              : undefined,
        ),
      );
      assert.strictEqual(missing.code, EXIT.notFound);
    }),
  );

  it.effect("makes a domain its server's primary and says so", () =>
    Effect.gen(function* () {
      const fake = server(true);
      const ran = yield* alloco(["domain", "update", DOMAIN, "--primary"], fake);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(writesOf(fake), [["PATCH", DOMAIN_PATH, { primary: true }]]);
      assert.strictEqual(ran.out[0], "ACTIVE: play.example.com (primary)");
    }),
  );

  it.effect("makes a direct domain primary, and marks it in a list", () =>
    Effect.gen(function* () {
      const direct = {
        id: DOMAIN,
        unitId: UNIT,
        portId: PORT,
        hostname: "mc.example.com",
        kind: "direct",
        dnsIntegrationId: "int_01m83gn9e8ef7bz15dxksj99sw",
        dns: { state: "synced", detail: null },
        primary: true,
        createdAt: AT,
        updatedAt: AT,
      };
      const fake = node(({ path }) =>
        path === `/v1/resources/${DOMAIN}/parent`
          ? { status: 200, json: PARENT }
          : path === DOMAIN_PATH
            ? { status: 200, json: direct }
            : { status: 200, json: { cursor: CURSOR, domains: [direct] } },
      );
      const ran = yield* alloco(["domain", "update", DOMAIN, "--primary"], fake);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(writesOf(fake), [["PATCH", DOMAIN_PATH, { primary: true }]]);
      assert.strictEqual(ran.out[0], "mc.example.com (direct, primary)");
      const listed = yield* alloco(["domain", "list", "--unit", UNIT], fake);
      assert.include(listed.out[1] ?? "", "direct (primary)");
    }),
  );

  it.effect("verifies a claim by its ID alone and prints it", () =>
    Effect.gen(function* () {
      const fake = server();
      const ran = yield* alloco(["domain", "verify", DOMAIN], fake);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(writesOf(fake), [["POST", `${DOMAIN_PATH}/verify`, undefined]]);
      assert.strictEqual(ran.out[0], "NOT VERIFIED: play.example.com");
    }),
  );
});

describe("cli/api domain verification settings", () => {
  it.effect("shows an organisation's approved domains, proven zones and zone record value", () =>
    Effect.gen(function* () {
      const ran = yield* alloco(["org", "domain-verification", "show", ORG], server());
      assert.deepStrictEqual(ran.out, [
        "organisation:      org_01m83gn9e8ef7bz15dxksj99sv",
        "approved domains:  *.example.com, lab.example.org",
        "zone record value: zone-1",
        "revision:          2",
        "updated at:        2026-12-09T10:00:00.000Z",
        "publish the zone record value as a TXT record at _alloco-verify.<zone apex> to prove the whole zone",
        "PROVEN ZONE  VERIFIED AT",
        "example.com  2026-12-09T10:00:00.000Z",
      ]);
    }),
  );

  it.effect("lists approved domains", () =>
    Effect.gen(function* () {
      const ran = yield* alloco(["org", "approved-domains", "list", ORG], server());
      assert.deepStrictEqual(ran.out, ["APPROVED DOMAIN", "*.example.com", "lab.example.org"]);
    }),
  );

  it.effect("adds and removes approved domains on the revision it reads", () =>
    Effect.gen(function* () {
      const added = server();
      yield* alloco(
        ["org", "approved-domains", "add", "Example.ORG.", "*.shop.example.org", "--org", ORG],
        added,
      );
      assert.deepStrictEqual(calls(added), [
        ["GET", `/v1/orgs/${ORG}/domain-verification`, undefined],
        [
          "PUT",
          `/v1/orgs/${ORG}/domain-verification`,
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
      const removed = server();
      yield* alloco(
        ["org", "approved-domains", "remove", "lab.example.org", "--org", ORG],
        removed,
      );
      assert.deepStrictEqual(writesOf(removed), [
        [
          "PUT",
          `/v1/orgs/${ORG}/domain-verification`,
          { revision: 2, approvedDomains: ["*.example.com"] },
        ],
      ]);
    }),
  );

  it.effect("adds each name once, and sends nothing when all are approved already", () =>
    Effect.gen(function* () {
      const twice = server();
      yield* alloco(
        ["org", "approved-domains", "add", "example.org", "Example.org.", "--org", ORG],
        twice,
      );
      assert.deepStrictEqual(writesOf(twice), [
        [
          "PUT",
          `/v1/orgs/${ORG}/domain-verification`,
          { revision: 2, approvedDomains: ["*.example.com", "lab.example.org", "example.org"] },
        ],
      ]);
      const again = server();
      const ran = yield* alloco(
        ["org", "approved-domains", "add", "lab.example.org", "*.Example.com", "--org", ORG],
        again,
      );
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.out, [
        `already approved for ${ORG}: lab.example.org, *.example.com`,
      ]);
      assert.deepStrictEqual(writesOf(again), []);
    }),
  );

  it.effect("refuses to remove a domain that is not approved, sending nothing", () =>
    Effect.gen(function* () {
      const fake = server();
      const ran = yield* alloco(
        ["org", "approved-domains", "remove", "example.com", "--org", ORG],
        fake,
      );
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.deepStrictEqual(writesOf(fake), []);
    }),
  );

  it.effect("revokes a proven zone by name within its organisation", () =>
    Effect.gen(function* () {
      const fake = server();
      const ran = yield* alloco(
        ["org", "domain-verification", "revoke-zone", "example.com", "--org", ORG],
        fake,
      );
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(calls(fake), [
        ["DELETE", `/v1/orgs/${ORG}/domain-verification/zones/example.com`, undefined],
      ]);
      const bad = yield* alloco(
        ["org", "domain-verification", "revoke-zone", "../x", "--org", ORG],
        server(),
      );
      assert.strictEqual(bad.code, EXIT.invalid);
    }),
  );

  it.effect("shows the node's resolvers, and changes them on the revision it reads", () =>
    Effect.gen(function* () {
      const shown = yield* alloco(["gateway", "domain-settings", "get"], server());
      assert.deepStrictEqual(shown.out, ["dns resolvers: 1.1.1.1, 9.9.9.9", "revision:      2"]);
      const fake = server();
      yield* alloco(
        ["gateway", "domain-settings", "set", "--resolver", "8.8.8.8", "--resolver", "8.8.4.4"],
        fake,
      );
      assert.deepStrictEqual(calls(fake), [
        ["GET", "/v1/node/gateway/domains", undefined],
        ["PUT", "/v1/node/gateway/domains", { revision: 2, dnsResolvers: ["8.8.8.8", "8.8.4.4"] }],
      ]);
      const only = server();
      yield* alloco(
        ["gateway", "domain-settings", "set", "--resolver", "9.9.9.9", "--revision", "2"],
        only,
      );
      assert.deepStrictEqual(calls(only), [
        ["PUT", "/v1/node/gateway/domains", { revision: 2, dnsResolvers: ["9.9.9.9"] }],
      ]);
      const nothing = server();
      const refused = yield* alloco(["gateway", "domain-settings", "set"], nothing);
      assert.strictEqual(refused.code, EXIT.invalid);
      assert.deepStrictEqual(calls(nothing), []);
    }),
  );
});
