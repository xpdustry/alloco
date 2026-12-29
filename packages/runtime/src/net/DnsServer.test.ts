import * as NodeDgram from "node:dgram";

import * as BunCrypto from "@effect/platform-bun/BunCrypto";
import * as BunDns from "@effect/platform-bun/BunDns";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as BunSocket from "@effect/platform-bun/BunSocket";
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Bytes from "effect/Bytes";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Socket from "effect/socket/Socket";

import * as Dns from "./Dns.ts";
import * as DnsServer from "./DnsServer.ts";
import * as Names from "./NetworkInterfaceNames.ts";
import type * as Topology from "./Topology.ts";

const PORT = 15_353;
/** Loopback addresses stand in for a bridge and for the host's resolver, each a server of its own. */
const BRIDGE = "127.42.1.1";
const RESOLVER = "127.42.9.1";

const endpoint = (network: string, name: string, ipv4: string): Topology.Endpoint => ({
  container: name,
  network,
  veth: Names.vethOf("test", name),
  ipv4,
  ipv6: "fd0a:42:0:1::9",
  mac: "",
  name,
  aliases: [`${name}-alias`],
  ports: [],
});
const web = endpoint("red", "web", "10.42.1.9");
const topology: Topology.Topology = {
  networks: Arr.map(
    [
      ["red", "127.42.1.0/24"],
      ["resolver", "127.42.9.0/24"],
    ] as const,
    ([key, ipv4]) => ({
      key,
      bridge: Names.bridgeOf("test", key),
      subnet: { ipv4, ipv6: null },
    }),
  ),
  endpoints: [
    web,
    endpoint("blue", "secret", "10.42.2.9"),
    endpoint("resolver", "public.example", "203.0.113.9"),
  ],
};

const server = DnsServer.layer({ port: PORT, upstreams: [{ address: RESOLVER, port: PORT }] }).pipe(
  Layer.provide([BunServices.layer, BunCrypto.layerSecureRandom]),
);

const ask = Effect.fn("ask")(
  function* (name: string, type: "A" | "AAAA" = "A") {
    // @effect-diagnostics-next-line experimentalApiUsage:off -- Effect has no other DNS client.
    const client = yield* BunDns.make({
      nameServers: [`${BRIDGE}:${PORT}`],
      timeout: "1 second",
      tries: 1,
    });
    const records = yield* client.resolve(name, type);
    return Arr.map(records, ({ address }) => NetAddress.formatIp(address)).join(" ");
  },
  Effect.catchTags({ DnsError: ({ reason }) => Effect.succeed(reason) }),
);

const queryBytes = (name: string) => {
  const labels = Arr.map(name.split("."), (label) => new TextEncoder().encode(label));
  const question = [...Arr.flatMap(labels, (label) => [label.length, ...label]), 0, 0, 1, 0, 1];
  return Uint8Array.from([7, 7, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...question]);
};

/** The address at the end of the answer over TCP, which c-ares only uses for a cut-off one. */
const askOverTcp = Effect.fn("askOverTcp")(function* (name: string) {
  const socket = yield* BunSocket.makeNet({ host: BRIDGE, port: PORT });
  const pull = yield* Socket.readerBytes(socket);
  const { write } = yield* socket.writer;
  const query = Dns.frame(queryBytes(name));
  yield* write(query.subarray(0, 5));
  yield* write(query.subarray(5));
  let received: Uint8Array = new Uint8Array();
  while (Dns.takeFrame(received) === undefined) {
    received = Bytes.concat([received, ...(yield* pull)]);
  }
  return received.slice(-4).join(".");
}, Effect.scoped);

it.live("answers a network's own names, and forwards public ones", () =>
  Effect.gen(function* () {
    const dns = yield* DnsServer.DnsServer;
    yield* dns.settle(topology);
    const answers = yield* Effect.all(
      {
        name: ask("web"),
        "in capitals with the suffix": ask("WEB.internal"),
        alias: ask("web-alias"),
        ipv6: ask("web", "AAAA"),
        "another network's": ask("secret"),
        "another network's with the suffix": ask("secret.internal"),
        public: ask("public.example"),
        "over TCP": askOverTcp("web"),
        "public over TCP": askOverTcp("public.example"),
      },
      { concurrency: 1 },
    );
    assert.deepStrictEqual(answers, {
      name: "10.42.1.9",
      "in capitals with the suffix": "10.42.1.9",
      alias: "10.42.1.9",
      ipv6: "fd0a:42:0:1::9",
      "another network's": "NotFound",
      "another network's with the suffix": "NotFound",
      public: "203.0.113.9",
      "over TCP": "10.42.1.9",
      "public over TCP": "203.0.113.9",
    });
  }).pipe(Effect.provide(server)),
);

it.live("ignores a forged answer that comes before the resolver's own", () =>
  Effect.gen(function* () {
    const address = "127.42.9.2";
    const upstream = yield* Effect.acquireRelease(
      Effect.sync(() => NodeDgram.createSocket("udp4")),
      (socket) => Effect.sync(() => socket.close()),
    );
    const answering = (name: string, ipv4: string, query: Dns.Query) =>
      Dns.answer(Dns.namesOf([endpoint("red", name, ipv4)]), query) ?? new Uint8Array();
    upstream.on("message", (bytes, client) => {
      const query = Dns.readQuery(bytes);
      if (query === undefined) return;
      const send = (answer: Uint8Array) => upstream.send(answer, client.port, client.address);
      const [high = 0, low = 0] = query.bytes;
      send(
        Dns.withId(
          answering("public.example", "198.51.100.6", query),
          Uint8Array.of(high, low ^ 1),
        ),
      );
      const other = Dns.readQuery(Dns.withId(queryBytes("other.example"), query.bytes));
      if (other !== undefined) send(answering("other.example", "198.51.100.6", other));
      send(answering("public.example", "203.0.113.9", query));
    });
    yield* Effect.callback<void>((resume) => {
      upstream.bind(PORT, address, () => resume(Effect.void));
    });
    const forwarding = DnsServer.layer({ port: PORT, upstreams: [{ address, port: PORT }] });
    const services = yield* Layer.build(
      forwarding.pipe(Layer.provide([BunServices.layer, BunCrypto.layerSecureRandom])),
    );
    const dns = yield* Effect.provide(DnsServer.DnsServer, services);
    yield* dns.settle({ networks: topology.networks.slice(0, 1), endpoints: [] });
    const answered = yield* ask("public.example");
    assert.strictEqual(answered, "203.0.113.9");
  }).pipe(Effect.scoped),
);

it.live("follows the topology, and says which address it cannot listen on", () =>
  Effect.gen(function* () {
    const dns = yield* DnsServer.DnsServer;
    yield* dns.settle(topology);
    yield* dns.settle({ ...topology, endpoints: [{ ...web, ipv4: "10.42.1.10" }] });
    const moved = yield* ask("web");
    assert.strictEqual(moved, "10.42.1.10");
    const second = yield* Layer.build(Layer.fresh(server));
    const other = yield* Effect.provide(DnsServer.DnsServer, second);
    const failures = yield* other.settle(topology);
    assert.match(
      failures.get(BRIDGE)?.message ?? "",
      /The DNS server on 127\.42\.1\.1 failed: .*EADDRINUSE/u,
    );
    yield* dns.settle({ networks: [], endpoints: [] });
    const retried = yield* other.settle(topology);
    assert.strictEqual(retried.size, 0);
  }).pipe(Effect.scoped, Effect.provide(server)),
);

it("reads only whole, plain queries", () => {
  const query = queryBytes("Web.Internal");
  const changed = (at: number, value: number) =>
    Uint8Array.from(query, (byte, index) => (index === at ? value : byte));
  assert.include(Dns.readQuery(query), { name: "web.internal", type: 1, end: query.length });
  const unreadable = {
    "without a header": query.subarray(0, 11),
    "cut off": query.subarray(0, -1),
    "a response": changed(2, 0x81),
    "another operation": changed(2, 0x28),
    "two questions": changed(5, 2),
    "a compressed name": changed(12, 0xc0),
  };
  const read = Object.entries(unreadable).filter(([, bytes]) => Dns.readQuery(bytes) !== undefined);
  assert.deepStrictEqual(read, []);
});

it("takes a response only under its own ID and question", () => {
  const query = { name: "web", type: 1, bytes: queryBytes("web"), end: 21 };
  const response = Dns.respond(query, Dns.RCODE.success);
  const other = { ...query, name: "db" };
  assert.deepStrictEqual(
    [
      Dns.isAnswer(query, query.bytes, response),
      Dns.isAnswer(query, Uint8Array.of(7, 8), response),
      Dns.isAnswer(other, query.bytes, response),
      Dns.isAnswer(query, query.bytes, query.bytes),
    ],
    [true, false, false, false],
  );
});
