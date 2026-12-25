import * as Logger from "@alloco/core/observability/Logger.ts";
import * as BunSocket from "@effect/platform-bun/BunSocket";
import * as BunSocketServer from "@effect/platform-bun/BunSocketServer";
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import type * as DnsForwarder from "./DnsForwarder.ts";
import * as PortRelay from "./PortRelay.ts";
import * as TestEcho from "./TestEcho.ts";
import * as Topology from "./Topology.ts";

const PORT = 15_453;
const BLUE = { address: "127.42.2.1", port: PORT };
const GREEN = { address: "127.42.2.2", port: PORT };

const route = (
  protocol: DnsForwarder.Transport,
  ...targets: PortRelay.Route["targets"]
): PortRelay.Route => ({ protocol, hostIp: "::1", hostPort: PORT, targets });
const both = (target: PortRelay.Route["targets"][0]) => [
  route("tcp", target),
  route("udp", target),
];
const Live = PortRelay.layer.pipe(Layer.provide(Logger.silent));

it.live("carries IPv6 clients to the current target, and stops with the route", () =>
  Effect.gen(function* () {
    const relay = yield* PortRelay.PortRelay;
    yield* TestEcho.serve("blue", BLUE);
    yield* TestEcho.serve("green", GREEN);
    const ask = Effect.all(
      { tcp: TestEcho.askTcp("::1", PORT), udp: TestEcho.askUdp("::1", PORT) },
      { concurrency: 1 },
    );

    yield* relay.settle(both(BLUE));
    const first = yield* ask;
    yield* relay.settle(both(GREEN));
    const second = yield* ask;
    yield* relay.settle([]);
    const third = yield* ask;

    assert.deepStrictEqual(
      { first, second, third },
      {
        first: { tcp: "blue: hello", udp: "blue: hello" },
        second: { tcp: "green: hello", udp: "green: hello" },
        third: { tcp: "no answer", udp: "no answer" },
      },
    );
  }).pipe(Effect.provide(Live)),
);

it.live("keeps an open connection on its target while new ones go to the next", () =>
  Effect.gen(function* () {
    const relay = yield* PortRelay.PortRelay;
    yield* TestEcho.serve("blue", BLUE);
    yield* TestEcho.serve("green", GREEN);
    yield* relay.settle([route("tcp", BLUE)]);
    const say = yield* TestEcho.converse("::1", PORT);
    const before = yield* say("one");
    yield* relay.settle([route("tcp", GREEN)]);
    const after = yield* say("two");
    const fresh = yield* TestEcho.askTcp("::1", PORT);
    assert.deepStrictEqual([before, after, fresh], ["blue: one", "blue: two", "green: hello"]);
  }).pipe(Effect.provide(Live)),
);

it.live("falls back to the next target when one refuses the connection", () =>
  Effect.gen(function* () {
    const relay = yield* PortRelay.PortRelay;
    yield* TestEcho.serve("green", GREEN);
    yield* relay.settle([route("tcp", BLUE, GREEN)]);
    const answered = yield* TestEcho.askTcp("::1", PORT);
    assert.strictEqual(answered, "green: hello");
  }).pipe(Effect.provide(Live)),
);

it.live("delivers the whole answer to a client that closed its sending side", () =>
  Effect.gen(function* () {
    const relay = yield* PortRelay.PortRelay;
    const answer = new Uint8Array(4 * 1024 * 1024).fill(7);
    const server = yield* BunSocketServer.make({
      host: BLUE.address,
      port: PORT,
      allowHalfOpen: true,
    });
    const receiveAll = (pull: Effect.Success<ReturnType<typeof Socket.readerBytes>>) =>
      Stream.fromEffectRepeat(pull).pipe(
        Stream.flattenIterable,
        Stream.catch(() => Stream.empty),
        Stream.runFold(
          () => 0,
          (bytes, chunk) => bytes + chunk.length,
        ),
      );
    const respond = Effect.fnUntraced(function* (client: Socket.Socket) {
      const pull = yield* Socket.readerBytes(client);
      const received = yield* receiveAll(pull);
      const { write } = yield* client.writer;
      if (received === 3) yield* write(answer);
    }, Effect.scoped);
    yield* Effect.forkScoped(server.run((client) => Effect.ignore(respond(client))));
    yield* relay.settle([route("tcp", BLUE)]);

    const socket = yield* BunSocket.makeNet({ host: "::1", port: PORT, allowHalfOpen: true });
    const pull = yield* Socket.readerBytes(socket);
    yield* Effect.scoped(Effect.flatMap(socket.writer, ({ write }) => write("all")));
    const received = yield* Effect.timeout(receiveAll(pull), "5 seconds");
    assert.strictEqual(received, answer.length);
  }).pipe(Effect.provide(Live)),
);

it("serves what the kernel's NAT cannot: IPv4-only containers, and the host's own `::1`", () => {
  const routesOf = (ipv6: string | null, hostIps: ReadonlyArray<string>) => {
    const { topology } = Result.getOrThrow(
      Topology.addNetwork(Topology.empty, "test", { key: "red", ipv4: "10.42.1.0/24", ipv6 }),
    );
    const attached = Result.getOrThrow(
      Topology.attach(
        topology,
        "test",
        {
          container: "web",
          network: "red",
          name: "web",
          egress: "internet",
          ports: Arr.map(hostIps, (hostIp) => ({
            protocol: "tcp" as const,
            hostIp,
            hostPort: 8080,
            containerPort: 80,
          })),
        },
        null,
      ),
    );
    return Arr.map(PortRelay.routesOf(attached.topology), ({ hostIp, targets }) => [
      hostIp,
      ...Arr.map(targets, ({ address }) => address),
    ]);
  };
  assert.deepStrictEqual(routesOf(null, ["0.0.0.0", "::"]), [["::", "10.42.1.2"]]);
  assert.deepStrictEqual(routesOf("fd0a:42:0:1::/64", ["0.0.0.0", "::"]), [
    ["::1", "fd0a:42:0:1::2", "10.42.1.2"],
  ]);
  assert.deepStrictEqual(routesOf("fd0a:42:0:1::/64", ["::1"]), [
    ["::1", "fd0a:42:0:1::2", "10.42.1.2"],
  ]);
  assert.deepStrictEqual(routesOf("fd0a:42:0:1::/64", ["2001:db8::1"]), []);
});
