/** A program the live network tests run inside network namespaces. */
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as BunCrypto from "@effect/platform-bun/BunCrypto";
import * as BunDatagramSocket from "@effect/platform-bun/BunDatagramSocket";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as BunSocket from "@effect/platform-bun/BunSocket";
import * as BunSocketServer from "@effect/platform-bun/BunSocketServer";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Socket from "effect/socket/Socket";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as DnsForwarder from "./DnsForwarder.ts";
import * as TestDns from "./TestDns.ts";

export const PROGRAM = import.meta.filename;

/** Longer than any answer on one host takes, and all that a dropped packet costs. */
const PATIENCE = Duration.millis(700);
const decoder = new TextDecoder();
const encoder = new TextEncoder();

const seen = (name: string, address: string) => `${name} saw ${address.replace(/^::ffff:/u, "")}`;

/** Greets each TCP client and UDP sender with `<name> saw <address>`, and reads what they send. */
const serve = Effect.fn("TestProbe.serve")(function* (name: string, host: string, port: number) {
  const server = yield* BunSocketServer.make({ host, port });
  // @effect-diagnostics-next-line experimentalApiUsage:off -- Effect has no other UDP socket.
  const udp = yield* BunDatagramSocket.make({ bind: { address: "0.0.0.0", port } });
  const reader = yield* udp.reader;
  const writer = yield* udp.writer;
  yield* Console.log("ready");
  const greet = Effect.fnUntraced(function* (socket: Socket.Socket) {
    const pull = yield* Socket.readerBytes(socket);
    const out = yield* socket.writer;
    const peer = yield* Effect.serviceOption(BunSocket.NetSocket);
    const from = Option.getOrUndefined(peer)?.remoteAddress ?? "nobody";
    yield* out.write(`${seen(name, from)}\n`);
    return yield* Loops.forever(pull);
  }, Effect.scoped);
  yield* Effect.all(
    [
      server.run((socket) => Effect.ignore(greet(socket))),
      Loops.forever(
        Effect.flatMap(reader.pull, (received) =>
          Effect.forEach(
            received,
            ({ address }) => {
              const payload = seen(name, NetAddress.formatIp(address.address));
              return Effect.ignore(writer.write({ payload, address }));
            },
            { concurrency: 1, discard: true },
          ),
        ),
      ),
    ],
    { concurrency: "unbounded", discard: true },
  );
});

const greetingOf = (pull: Effect.Effect<ReadonlyArray<Uint8Array>, Socket.SocketError>) =>
  Effect.map(pull, ([greeting]) => decoder.decode(greeting).trim());

const tcp = Effect.fn("TestProbe.tcp")(function* (host: string, port: number) {
  const socket = yield* BunSocket.makeNet({ host, port });
  const pull = yield* Socket.readerBytes(socket);
  return yield* greetingOf(pull);
});

/** Sends `bytes` zeros, and returns once the server has read them all and closed. */
const push = Effect.fn("TestProbe.push")(function* (host: string, port: number, bytes: number) {
  const socket = yield* BunSocket.makeNet({ host, port });
  const pull = yield* Socket.readerBytes(socket);
  const greeting = yield* greetingOf(pull);
  const chunk = new Uint8Array(64 * 1024);
  yield* Effect.scoped(
    Effect.flatMap(socket.writer, (writer) =>
      Effect.replicateEffect(writer.write(chunk), bytes / chunk.length, {
        concurrency: 1,
        discard: true,
      }),
    ),
  );
  yield* Effect.flip(Loops.forever(pull));
  return greeting;
});

const hammer = Effect.fn("TestProbe.hammer")(function* (host: string, port: number, times: number) {
  const attempt = tcp(host, port).pipe(
    Effect.scoped,
    Effect.timeout(PATIENCE),
    Effect.orElseSucceed(() => "unreachable"),
  );
  const greetings = yield* Effect.replicateEffect(attempt, times, { concurrency: 1 });
  return Arr.join(Arr.sort(Arr.dedupe(greetings), Order.String), "; ");
});

const openUdp = Effect.fn("TestProbe.openUdp")(function* (address: string, port: number) {
  // @effect-diagnostics-next-line experimentalApiUsage:off -- Effect has no other UDP socket.
  const socket = yield* BunDatagramSocket.make({ connect: { address, port } });
  const reader = yield* socket.reader;
  const writer = yield* socket.writer;
  const ask = Effect.gen(function* () {
    yield* writer.write({ payload: encoder.encode("hello") });
    const [answer] = yield* reader.pull;
    return decoder.decode(answer.payload);
  });
  return { ask };
});

const outcome = <E, R>(ask: Effect.Effect<string, E, R>) =>
  ask.pipe(
    Effect.timeout(PATIENCE),
    Effect.orElseSucceed(() => "unreachable"),
    Effect.flatMap(Console.log),
  );

const flow = Effect.fn("TestProbe.flow")(function* (address: string, port: number) {
  const { ask } = yield* openUdp(address, port);
  const { stdin } = yield* Stdio.Stdio;
  yield* Loops.each(Stream.splitLines(Stream.decodeText(stdin)), () => outcome(ask));
});

const dns = Effect.fn("TestProbe.dns")(function* (
  server: string,
  name: string,
  type: number,
  transport: DnsForwarder.Transport,
) {
  const upstreams = [{ address: server, port: 53 }];
  const answer = yield* DnsForwarder.forward(TestDns.query(name, type), transport, upstreams);
  return Option.match(answer, {
    onNone: () => "unreachable",
    onSome: (response) => TestDns.describe(response).join("; "),
  });
});

const main = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args;
  const [command, first = "", second = "", third = "", fourth = ""] = args;
  switch (command) {
    case "serve":
      return yield* serve(first, second, Number(third));
    case "tcp":
      return yield* outcome(tcp(first, Number(second)));
    case "push":
      return yield* Effect.flatMap(push(first, Number(second), Number(third)), Console.log);
    case "hammer":
      return yield* Effect.flatMap(hammer(first, Number(second), Number(third)), Console.log);
    case "udp":
      return yield* outcome(Effect.flatMap(openUdp(first, Number(second)), ({ ask }) => ask));
    case "flow":
      return yield* flow(first, Number(second));
    case "dns":
      return yield* Effect.flatMap(
        dns(first, second, Number(third), fourth === "tcp" ? "tcp" : "udp"),
        Console.log,
      );
    case undefined:
    default:
      return yield* Effect.die(`unknown command ${command}`);
  }
}).pipe(Effect.scoped);

if (import.meta.main) {
  BunRuntime.runMain(main.pipe(Effect.provide([BunServices.layer, BunCrypto.layerSecureRandom])));
}
