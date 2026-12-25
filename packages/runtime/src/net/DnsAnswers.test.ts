import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as DnsAnswers from "./DnsAnswers.ts";
import * as DnsRegistry from "./DnsRegistry.ts";
import * as DnsWire from "./DnsWire.ts";
import * as TestDns from "./TestDns.ts";
import * as Topology from "./Topology.ts";

const { A, AAAA, ANY, NS, PTR } = DnsWire.Type;
const MX = 15;

const endpoints = Result.getOrThrow(
  Result.gen(function* () {
    const network = (from: Topology.Topology, key: string, ipv4: string, ipv6: string | null) =>
      Topology.addNetwork(from, "test", { key, ipv4, ipv6 });
    const attach = (
      from: Topology.Topology,
      container: string,
      on: string,
      extra: Partial<Topology.EndpointSpec> = {},
    ) =>
      Topology.attach(from, "test", {
        container,
        network: on,
        name: container,
        egress: "internet",
        ...extra,
      });
    const red = yield* network(Topology.empty, "red", "10.42.1.0/24", "fd0a:42:0:1::/64");
    const blue = yield* network(red.topology, "blue", "10.42.2.0/24", null);
    const web = yield* attach(blue.topology, "web", "red", { aliases: ["www"] });
    const db = yield* attach(web.topology, "db", "red", { ipv4Only: true, egress: "none" });
    const other = yield* attach(db.topology, "other", "blue");
    return other.topology.endpoints;
  }),
);

const WEB = "10.42.1.2";
const DB = "10.42.1.3";
/** `fd0a:42:0:1::2`. */
const WEB6 = "2.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.1.0.0.0.0.0.0.0.2.4.0.0.a.0.d.f.ip6.arpa";

const ask = Effect.fnUntraced(function* (name: string, type: number, client = WEB) {
  const registry = yield* DnsRegistry.DnsRegistry;
  yield* registry.replace(endpoints);
  const view = yield* registry.view("red");
  const decision = DnsAnswers.decide(view, client, TestDns.query(name, type));
  return decision._tag === "Forward" ? ["forward"] : TestDns.describe(decision.response);
});

const answers = (
  name: string,
  expected: ReadonlyArray<readonly [string, number, ReadonlyArray<string>, string?]>,
) =>
  it.effect(name, () =>
    Effect.forEach(
      expected,
      ([asked, type, lines, client]) =>
        Effect.map(ask(asked, type, client), (actual) =>
          assert.deepStrictEqual(actual, [...lines], `${asked} ${type}`),
        ),
      { concurrency: 1, discard: true },
    ).pipe(Effect.provide(DnsRegistry.layer)),
  );

describe("a project's names", () => {
  answers("have an address in each family, in any case, with or without the suffix", [
    ["web", A, ["success", "web A 10.42.1.2"]],
    ["WEB.internal", A, ["success", "WEB.internal A 10.42.1.2"]],
    ["web", AAAA, ["success", "web AAAA fd0a:42:0:1:0:0:0:2"]],
    ["web", ANY, ["success", "web A 10.42.1.2", "web AAAA fd0a:42:0:1:0:0:0:2"]],
  ]);

  answers("exist without data for a type they do not have", [
    ["db", AAAA, ["success"]],
    ["web", MX, ["success"]],
  ]);

  answers("point aliases to the container", [
    ["www", A, ["success", "www CNAME web.internal", "web.internal A 10.42.1.2"]],
  ]);

  answers("read back from an address", [
    ["2.1.42.10.in-addr.arpa", PTR, ["success", "2.1.42.10.in-addr.arpa PTR web.internal"]],
    ["2.2.42.10.in-addr.arpa", PTR, ["noSuchName"]],
    [WEB6, PTR, ["success", `${WEB6} PTR web.internal`]],
    [WEB6.replace("2", "3"), PTR, ["noSuchName"]],
    [WEB6.replace("2.0.", "20."), PTR, ["noSuchName"]],
    [WEB6.slice(2), PTR, ["noSuchName"]],
  ]);
});

describe("other names", () => {
  answers("stay inside when they are another project's or no one's", [
    ["other", A, ["noSuchName"]],
    ["other.internal", A, ["noSuchName"]],
    ["internal", A, ["noSuchName"]],
    ["1.1.168.192.in-addr.arpa", PTR, ["noSuchName"]],
  ]);

  answers("go to the host's resolver when they are public", [
    ["example.com", A, ["forward"]],
    ["com", NS, ["forward"]],
    ["8.8.8.8.in-addr.arpa", PTR, ["forward"]],
  ]);

  answers("are refused to a container without internet access", [
    ["secret.example.com", A, ["refused"], DB],
    ["web", A, ["success", "web A 10.42.1.2"], DB],
  ]);
});
