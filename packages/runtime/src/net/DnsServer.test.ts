import * as BunCrypto from "@effect/platform-bun/BunCrypto";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DnsForwarder from "./DnsForwarder.ts";
import * as DnsRegistry from "./DnsRegistry.ts";
import * as DnsServer from "./DnsServer.ts";
import * as DnsWire from "./DnsWire.ts";
import * as Ipam from "./Ipam.ts";
import * as TestDns from "./TestDns.ts";

const PORT = 15_353;
const CLIENT = "127.0.0.1";
/** Loopback addresses stand in for a bridge and for the host's resolver, each a server of its own. */
const BRIDGE = "127.42.1.1";
const RESOLVER = "127.42.9.1";

const entry = (network: string, name: string, ipv4: string): DnsRegistry.Entry => ({
  network,
  container: name,
  name,
  aliases: [],
  ipv4: Ipam.Ipv4.make(ipv4),
  ipv6: null,
  egress: "internet",
});
const client = entry("red", "client", CLIENT);

const services = [BunServices.layer, BunCrypto.layerSecureRandom] as const;
const server = DnsServer.layer({ port: PORT, upstreams: [{ address: RESOLVER, port: PORT }] }).pipe(
  Layer.provideMerge(DnsRegistry.layer),
  Layer.provideMerge(Layer.mergeAll(...services)),
);

const ask = (name: string, transport: DnsForwarder.Transport, address = BRIDGE) =>
  Effect.map(
    DnsForwarder.forward(TestDns.query(name, DnsWire.Type.A), transport, [{ address, port: PORT }]),
    Option.match({ onNone: () => ["no answer"], onSome: TestDns.describe }),
  );

it.live("answers and forwards over UDP and TCP, and follows the registry", () =>
  Effect.gen(function* () {
    const registry = yield* DnsRegistry.DnsRegistry;
    const dns = yield* DnsServer.DnsServer;
    const web = entry("red", "web", "10.42.1.9");
    const upstream = entry("resolver", "public.example", "203.0.113.9");
    yield* registry.replace([client, web, upstream]);
    yield* dns.serve({ network: "red", address: BRIDGE, accepts: (from) => from === CLIENT });
    yield* dns.serve({ network: "resolver", address: RESOLVER, accepts: () => true });

    const answers = yield* Effect.all(
      [
        ask("web", "udp"),
        ask("web", "tcp"),
        ask("public.example", "udp"),
        ask("public.example", "tcp"),
      ],
      { concurrency: 1 },
    );
    assert.deepStrictEqual(answers, [
      ["success", "web A 10.42.1.9"],
      ["success", "web A 10.42.1.9"],
      ["success", "public.example A 203.0.113.9"],
      ["success", "public.example A 203.0.113.9"],
    ]);

    yield* registry.replace([client, { ...web, ipv4: Ipam.Ipv4.make("10.42.1.10") }]);
    const moved = yield* ask("web", "udp");
    assert.deepStrictEqual(moved, ["success", "web A 10.42.1.10"]);
  }).pipe(Effect.provide(server)),
);

it.live("gives no answer to a client outside the network", () =>
  Effect.gen(function* () {
    const dns = yield* DnsServer.DnsServer;
    yield* dns.serve({ network: "red", address: BRIDGE, accepts: () => false });
    const answers = yield* Effect.all([ask("web", "udp"), ask("web", "tcp")], {
      concurrency: "unbounded",
    });
    assert.deepStrictEqual(answers, [["no answer"], ["no answer"]]);
  }).pipe(Effect.provide(server)),
);

it.live("frees the address once it stops", () =>
  Effect.gen(function* () {
    const dns = yield* DnsServer.DnsServer;
    const listener = { network: "red", address: BRIDGE, accepts: () => true };
    yield* dns.serve(listener);
    const error = yield* Effect.flip(dns.serve({ ...listener, network: "blue" }));
    assert.strictEqual(error._tag, "DnsListenFailed");
    yield* dns.stop("red");
    yield* dns.serve({ ...listener, network: "blue" });
  }).pipe(Effect.provide(server)),
);

it("takes the first three usable resolvers of resolv.conf", () => {
  const text =
    "# made by hand\nnameserver 1.1.1.1\n nameserver ::1\nnameserver fe80::1%eth0\nsearch x\nnameserver 8.8.8.8\nnameserver 9.9.9.9\n";
  assert.deepStrictEqual(
    Arr.map(DnsForwarder.nameservers(text), ({ address }) => address),
    ["1.1.1.1", "::1", "8.8.8.8"],
  );
});
