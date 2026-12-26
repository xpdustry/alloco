import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as DnsCheck from "./DnsCheck.ts";

type Names<A> = Readonly<Record<string, ReadonlyArray<A>>>;

/** What one DNS server holds, or the error code it answers everything with. */
interface Server {
  readonly a?: Names<string>;
  readonly aaaa?: Names<string>;
  readonly txt?: Names<ReadonlyArray<string>>;
  readonly ns?: Names<string>;
  readonly cname?: Names<string>;
  readonly fails?: string;
  readonly cnameFailure?: string;
}

const failure = (code: string) => Promise.reject(Object.assign(new Error("lookup"), { code }));

/**
 * Servers by IP address. A resolver bound to several asks them in order and takes the first that
 * does not fail, as c-ares does; `asked` collects `<server> <type> <name>` for each question.
 */
const network =
  (servers: Readonly<Record<string, Server>>, asked: Array<string> = []): DnsCheck.Connect =>
  (addresses) => {
    const query =
      <A>(type: string, records: (server: Server) => Names<A> | undefined) =>
      (name: string): Promise<ReadonlyArray<A>> => {
        let code = "ECONNREFUSED";
        for (const address of addresses) {
          const server = servers[address];
          asked.push(`${address} ${type} ${name}`);
          if (server === undefined) continue;
          if (type === "CNAME" && server.cnameFailure !== undefined)
            return failure(server.cnameFailure);
          if (server.fails !== undefined) {
            code = server.fails;
            continue;
          }
          const found = records(server)?.[name] ?? [];
          return found.length === 0 ? failure("ENODATA") : Promise.resolve(found);
        }
        return failure(code);
      };
    return {
      resolve4: query("A", (server) => server.a),
      resolve6: query("AAAA", (server) => server.aaaa),
      resolveTxt: query("TXT", (server) => server.txt),
      resolveNs: query("NS", (server) => server.ns),
      resolveCname: query("CNAME", (server) => server.cname),
    };
  };

const RECURSIVE = ["1.1.1.1", "8.8.8.8"];
/** Addresses of real nameservers: a check asks none that is not globally routable. */
const NS1 = "198.41.0.4";
const NS2 = "199.9.14.201";
const NS3 = "192.33.4.12";
/** What every recursive resolver knows of `example.com`: where its nameserver is, and nothing else. */
const DELEGATION: Server = {
  ns: { "example.com": ["ns1.example.com."] },
  a: { "ns1.example.com": [NS1] },
};
const AUTHORITATIVE = {
  kind: "authoritative",
  server: NS1,
  name: "ns1.example.com",
  reason: null,
} as const;

const session = (
  servers: Readonly<Record<string, Server>>,
  options: { readonly nodeAddresses?: ReadonlyArray<string>; readonly asked?: Array<string> } = {},
) =>
  DnsCheck.DnsCheck.use((dns) => dns.session(RECURSIVE)).pipe(
    Effect.provide(
      DnsCheck.layer({
        nodeAddresses: options.nodeAddresses ?? [],
        connect: network(servers, options.asked),
      }),
    ),
  );

const NAME = "_alloco-verify.play.example.com";
const VALUE = "alloco-verify=0123456789abcdef0123456789abcdef";

describe("domains/DnsCheck", () => {
  it.effect("tries another server when a CNAME lookup failed after an empty answer", () =>
    Effect.gen(function* () {
      const dns = yield* session({
        "1.1.1.1": { ...DELEGATION, txt: { [NAME]: [[VALUE]] } },
        [NS1]: { cnameFailure: "ETIMEOUT" },
      });
      const answer = yield* dns.txt(NAME);
      assert.deepStrictEqual(answer.values, [VALUE]);
      assert.include(answer.resolver?.reason, "ETIMEOUT");
    }),
  );

  it.effect("asks the zone's own nameservers, past a resolver still saying no such record", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const dns = yield* session(
        {
          // Both recursive resolvers answered before the record existed, and cached that.
          "1.1.1.1": DELEGATION,
          "8.8.8.8": DELEGATION,
          [NS1]: { txt: { [NAME]: [[VALUE]] } },
        },
        { asked },
      );
      const answer = yield* dns.txt(NAME);
      assert.deepStrictEqual(answer, {
        name: NAME,
        resolver: { ...AUTHORITATIVE, zone: "example.com" },
        error: null,
        values: [VALUE],
      });
      assert.notInclude(asked, `1.1.1.1 TXT ${NAME}`, "no recursive resolver is asked the record");
      const again = yield* dns.txt("_alloco-verify.example.com");
      assert.deepStrictEqual(again.values, []);
      assert.strictEqual(
        asked.filter((question) => question === "1.1.1.1 NS example.com").length,
        1,
        "one session finds a zone's nameservers once",
      );
    }),
  );

  it.effect("asks the nameservers of the closest zone above the name", () =>
    Effect.gen(function* () {
      const delegated: Server = {
        ns: { ...DELEGATION.ns, "team.example.com": ["ns.team.example.com"] },
        a: { ...DELEGATION.a, "ns.team.example.com": [NS2] },
      };
      const dns = yield* session({
        "1.1.1.1": delegated,
        [NS1]: { a: { "app.team.example.com": ["198.51.100.1"] } },
        [NS2]: { a: { "app.team.example.com": ["203.0.113.7"] } },
      });
      const answer = yield* dns.addresses("app.team.example.com", []);
      assert.deepStrictEqual(answer.resolver, {
        kind: "authoritative",
        server: NS2,
        name: "ns.team.example.com",
        zone: "team.example.com",
        reason: null,
      });
      assert.deepStrictEqual(
        answer.records.map((record) => record.value),
        ["203.0.113.7"],
      );
    }),
  );

  it.effect("falls back to the recursive resolvers in order, and says which one answered", () =>
    Effect.gen(function* () {
      const lame = yield* session({
        "1.1.1.1": { ...DELEGATION, txt: { [NAME]: [["stale"]] } },
        [NS1]: { fails: "ESERVFAIL" },
      });
      const first = yield* lame.txt(NAME);
      assert.deepStrictEqual(first, {
        name: NAME,
        resolver: {
          kind: "recursive",
          server: "1.1.1.1",
          name: null,
          zone: null,
          reason: "ns1.example.com failed: ESERVFAIL",
        },
        error: null,
        values: ["stale"],
      });

      // No resolver knows the zone's nameservers, and the first is down.
      const unknown = yield* session({
        "1.1.1.1": { fails: "ETIMEOUT" },
        "8.8.8.8": { txt: { [NAME]: [[VALUE]] } },
      });
      const second = yield* unknown.txt(NAME);
      assert.deepStrictEqual(second.resolver, {
        kind: "recursive",
        server: "8.8.8.8",
        name: null,
        zone: null,
        reason: `no zone was found for ${NAME}`,
      });
      assert.deepStrictEqual(second.values, [VALUE]);
    }),
  );

  it.effect("reports why, and no records, when nobody answers", () =>
    Effect.gen(function* () {
      const dns = yield* session({
        "1.1.1.1": DELEGATION,
        [NS1]: { fails: "EREFUSED" },
        "8.8.8.8": { fails: "ETIMEOUT" },
      });
      const down = yield* session({
        "1.1.1.1": { fails: "ESERVFAIL" },
        "8.8.8.8": { fails: "ETIMEOUT" },
      });
      const failed = yield* down.addresses("play.example.com", []);
      assert.deepStrictEqual(failed, {
        name: "play.example.com",
        resolver: null,
        error: "ETIMEOUT",
        records: [],
      });
      // A nameserver refusing is no answer; a resolver saying "no such name" is one.
      const none = yield* dns.addresses("play.example.com", []);
      assert.deepStrictEqual(none, {
        name: "play.example.com",
        resolver: {
          kind: "recursive",
          server: "1.1.1.1",
          name: null,
          zone: null,
          reason: "ns1.example.com failed: EREFUSED",
        },
        error: null,
        records: [],
      });
    }),
  );

  it.effect("names every address and whose it is, however either side spells it", () =>
    Effect.gen(function* () {
      const dns = yield* session(
        {
          "1.1.1.1": DELEGATION,
          [NS1]: {
            a: { "play.example.com": ["203.0.113.7", "198.51.100.1", "104.16.0.1"] },
            aaaa: {
              "play.example.com": ["2001:0db8:0000:0000::1", "2001:db8::dead"],
              "dotted.example.com": ["2001:db8::192.0.2.1"],
            },
          },
        },
        { nodeAddresses: ["203.0.113.7", "2001:DB8::1", "2001:db8::c000:201"] },
      );
      const answer = yield* dns.addresses("play.example.com", ["104.16.0.0/13"]);
      assert.deepStrictEqual(answer.records, [
        { type: "A", value: "203.0.113.7", target: "node" },
        { type: "A", value: "198.51.100.1", target: "elsewhere" },
        { type: "A", value: "104.16.0.1", target: "cloudflare" },
        { type: "AAAA", value: "2001:0db8:0000:0000::1", target: "node" },
        { type: "AAAA", value: "2001:db8::dead", target: "elsewhere" },
      ]);
      const dotted = yield* dns.addresses("dotted.example.com", []);
      assert.deepStrictEqual(
        dotted.records.map((record) => record.target),
        ["node"],
        "a dotted IPv4 tail spells the last two groups",
      );
    }),
  );

  it.effect("follows a CNAME into the zone it points to", () =>
    Effect.gen(function* () {
      const dns = yield* session({
        "1.1.1.1": {
          ns: { ...DELEGATION.ns, "alloco.host": ["ns.alloco.host"] },
          a: { ...DELEGATION.a, "ns.alloco.host": [NS3] },
        },
        [NS1]: { cname: { "play.example.com": ["Node.Alloco.Host."] } },
        [NS3]: { a: { "node.alloco.host": ["203.0.113.7"] } },
      });
      const answer = yield* dns.addresses("play.example.com", []);
      assert.deepStrictEqual(answer, {
        name: "play.example.com",
        resolver: {
          kind: "authoritative",
          server: NS3,
          name: "ns.alloco.host",
          zone: "alloco.host",
          reason: null,
        },
        error: null,
        records: [{ type: "A", value: "203.0.113.7", target: "elsewhere" }],
      });
    }),
  );

  it.effect("asks no nameserver a delegation places inside the node or its networks", () =>
    Effect.gen(function* () {
      const inside = [
        ["a", "127.0.0.53"],
        ["a", "10.0.0.2"],
        ["a", "172.17.0.1"],
        ["a", "192.168.1.1"],
        ["a", "100.64.0.1"],
        ["a", "169.254.169.254"],
        ["a", "0.0.0.0"],
        ["a", "224.0.0.251"],
        ["aaaa", "::1"],
        ["aaaa", "fd00::53"],
        ["aaaa", "fe80::1"],
        ["aaaa", "::ffff:127.0.0.1"],
        ["aaaa", "::127.0.0.1"],
        ["aaaa", "64:ff9b::a00:2"],
        ["aaaa", "2002:7f00:35::1"],
      ] as const;
      for (const [type, address] of inside) {
        const asked: Array<string> = [];
        const dns = yield* session(
          {
            // Whoever holds the zone says where its nameserver is.
            "1.1.1.1": {
              ns: { "example.com": ["ns1.example.com."] },
              [type]: { "ns1.example.com": [address] },
              txt: { [NAME]: [["as the world sees it"]] },
            },
            [address]: { txt: { [NAME]: [[VALUE]] } },
          },
          { asked },
        );
        const answer = yield* dns.txt(NAME);
        assert.deepStrictEqual(
          asked.filter((question) => !question.startsWith("1.1.1.1 ")),
          [],
          `${address} is never asked`,
        );
        assert.deepStrictEqual(answer, {
          name: NAME,
          resolver: {
            kind: "recursive",
            server: "1.1.1.1",
            name: null,
            zone: null,
            reason: `the nameservers of example.com have no public address: ns1.example.com is at ${address}`,
          },
          error: null,
          values: ["as the world sees it"],
        });
      }
    }),
  );

  it.effect("asks the public nameservers of a zone that also names private ones", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const dns = yield* session(
        {
          "1.1.1.1": {
            ns: { "example.com": ["ns1.example.com.", "ns0.example.com."] },
            a: { "ns0.example.com": ["10.0.0.2", "127.0.0.1"], "ns1.example.com": [NS1] },
          },
          "10.0.0.2": { txt: { [NAME]: [["inside"]] } },
          [NS1]: { txt: { [NAME]: [[VALUE]] } },
        },
        { asked },
      );
      const answer = yield* dns.txt(NAME);
      assert.deepStrictEqual(answer.resolver, { ...AUTHORITATIVE, zone: "example.com" });
      assert.deepStrictEqual(answer.values, [VALUE]);
      assert.isFalse(asked.some((question) => /^(?:10|127)\./u.test(question)));
    }),
  );

  it.effect("follows a CNAME to no nameserver inside the node's networks either", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const dns = yield* session(
        {
          "1.1.1.1": {
            ns: { ...DELEGATION.ns, "internal.example": ["ns.internal.example"] },
            a: {
              ...DELEGATION.a,
              "ns.internal.example": ["192.168.0.53"],
              "host.internal.example": ["198.51.100.1"],
            },
          },
          [NS1]: { cname: { "play.example.com": ["host.internal.example."] } },
          "192.168.0.53": { a: { "host.internal.example": ["203.0.113.7"] } },
        },
        { asked },
      );
      const answer = yield* dns.addresses("play.example.com", []);
      assert.isFalse(asked.some((question) => question.startsWith("192.168.")));
      assert.strictEqual(answer.resolver?.kind, "recursive");
      assert.deepStrictEqual(
        answer.records.map((record) => record.value),
        ["198.51.100.1"],
      );
    }),
  );

  it.effect("joins each TXT record's strings", () =>
    Effect.gen(function* () {
      const dns = yield* session({
        "1.1.1.1": DELEGATION,
        [NS1]: {
          txt: {
            [NAME]: [["v=spf1 -all"], ["alloco-verify=0123456789abcdef", "0123456789abcdef"]],
          },
        },
      });
      const answer = yield* dns.txt(NAME);
      assert.deepStrictEqual(answer.values, ["v=spf1 -all", VALUE]);
    }),
  );
});
