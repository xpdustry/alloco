import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as BunDatagramSocket from "@effect/platform-bun/BunDatagramSocket";
import * as BunSocket from "@effect/platform-bun/BunSocket";
import * as BunSocketServer from "@effect/platform-bun/BunSocketServer";
import * as Arr from "effect/Array";
import * as Bytes from "effect/Bytes";
import * as Context from "effect/Context";
import { SecureRandom } from "effect/crypto";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";

import * as Dns from "./Dns.ts";
import * as Listeners from "./Listeners.ts";
import * as Topology from "./Topology.ts";

/**
 * Answers each network's names on its gateway, and forwards the rest to the host's resolvers. The
 * gateways it cannot listen on are in the answer.
 */
export class DnsServer extends Context.Service<
  DnsServer,
  { readonly settle: (topology: Topology.Topology) => Effect.Effect<Listeners.Failures> }
>()("alloco/net/DnsServer") {}

interface Upstream {
  readonly address: string;
  readonly port: number;
}

export interface Options {
  /** The host's own resolvers when omitted. */
  readonly upstreams?: ReadonlyArray<Upstream>;
  readonly port?: number;
}

const DNS_PORT = 53;
/** What glibc reads from `resolv.conf` (`MAXNS`). */
const MAX_UPSTREAMS = 3;
const ATTEMPT_TIMEOUT = Duration.seconds(2);
const MAX_FORWARDS = 128;
const MAX_CONNECTIONS = 64;
/** RFC 7766, section 6.2.3: a server closes connections that stay idle for a few seconds. */
const IDLE_TIMEOUT = Duration.seconds(10);

const nameserversIn = (resolvConf: string): ReadonlyArray<Upstream> => {
  const addresses = Array.from(resolvConf.matchAll(/^\s*nameserver\s+(\S+)/gmu), ([, ip]) => ip);
  const usable = Arr.flatMap(addresses, (address = "") =>
    Result.isSuccess(NetAddress.ipFromString(address)) ? [{ address, port: DNS_PORT }] : [],
  );
  return Arr.take(usable, MAX_UPSTREAMS);
};

type Pull = Effect.Success<ReturnType<typeof Socket.readerBytes>>;

const readFrame = Effect.fnUntraced(function* (pull: Pull, unread: Uint8Array) {
  let bytes = unread;
  let taken = Dns.takeFrame(bytes);
  while (taken === undefined) {
    bytes = Bytes.concat([bytes, ...(yield* pull)]);
    taken = Dns.takeFrame(bytes);
  }
  return taken;
});

type Ask = (
  query: Dns.Query,
  id: Uint8Array,
  upstream: Upstream,
) => Effect.Effect<Uint8Array, { readonly message: string }>;

const askOverUdp = Effect.fnUntraced(function* (
  query: Dns.Query,
  id: Uint8Array,
  upstream: Upstream,
) {
  // Each query has a socket of its own, so its port is random and only `upstream` can answer it.
  // @effect-diagnostics-next-line experimentalApiUsage:off -- Effect has no other UDP socket.
  const socket = yield* BunDatagramSocket.make({ connect: upstream });
  const { pull } = yield* socket.reader;
  const { write } = yield* socket.writer;
  yield* write({ payload: Dns.withId(query.bytes, id) });
  let answer: Uint8Array | undefined;
  while (answer === undefined) {
    const received = yield* pull;
    answer = received.find(({ payload }) => Dns.isAnswer(query, id, payload))?.payload;
  }
  return answer;
}, Effect.scoped);

const askOverTcp = Effect.fnUntraced(function* (
  query: Dns.Query,
  id: Uint8Array,
  upstream: Upstream,
) {
  const socket = yield* BunSocket.makeNet({ host: upstream.address, port: upstream.port });
  const pull = yield* Socket.readerBytes(socket);
  const { write } = yield* socket.writer;
  yield* write(Dns.frame(Dns.withId(query.bytes, id)));
  const { message } = yield* readFrame(pull, new Uint8Array());
  return message;
}, Effect.scoped);

const make = Effect.fn("DnsServer.make")(function* ({ port = DNS_PORT, upstreams }: Options = {}) {
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const settle = yield* Listeners.make("The DNS server on");
  const hostUpstreams = yield* Effect.cachedWithTTL(
    fs.readFileString("/etc/resolv.conf").pipe(
      Effect.orElseSucceed(() => ""),
      Effect.map(nameserversIn),
    ),
    Duration.seconds(30),
  );
  let names: ReadonlyMap<string, Dns.Names> = new Map();

  const forward = Effect.fnUntraced(function* (query: Dns.Query, ask: Ask) {
    for (const upstream of upstreams ?? (yield* hostUpstreams)) {
      const id = yield* random.randomBytes(2);
      const asked = Effect.timeout(ask(query, id, upstream), ATTEMPT_TIMEOUT);
      const response = yield* Effect.option(asked);
      if (Option.isSome(response)) return Dns.withId(response.value, query.bytes);
    }
    return Dns.respond(query, Dns.RCODE.serverFailure);
  });

  const listen = Effect.fnUntraced(function* (network: string, address: string) {
    const scope = yield* Effect.scope;
    const forwards = yield* Semaphore.make(MAX_FORWARDS);
    const connections = yield* Semaphore.make(MAX_CONNECTIONS);

    /** Nothing for a message that is not a query, and while too many wait for the resolvers. */
    const answer = Effect.fnUntraced(function* (message: Uint8Array, ask: Ask) {
      const query = Dns.readQuery(message);
      if (query === undefined) return Option.none();
      const local = Dns.answer(names.get(network) ?? new Map(), query);
      return local === undefined
        ? yield* forwards.withPermitsIfAvailable(1)(forward(query, ask))
        : Option.some(local);
    });

    // @effect-diagnostics-next-line experimentalApiUsage:off -- Effect has no other UDP socket.
    const socket = yield* BunDatagramSocket.make({ bind: { address, port } });
    const { pull } = yield* socket.reader;
    const { write } = yield* socket.writer;
    const answerDatagram = Effect.fnUntraced(function* (
      question: Uint8Array,
      client: NetAddress.InetAddress,
    ) {
      const response = yield* answer(question, askOverUdp);
      if (Option.isSome(response)) yield* write({ payload: response.value, address: client });
    });
    yield* pull.pipe(
      Effect.flatMap((received) =>
        Effect.forEach(
          received,
          ({ payload, address: client }) =>
            Effect.ignore(answerDatagram(payload, client)).pipe(Background.forkIn(scope)),
          { concurrency: 1, discard: true },
        ),
      ),
      Loops.forever,
      Background.forkIn(scope),
    );

    const answerConnection = Effect.fnUntraced(function* (connection: Socket.Socket) {
      const incoming = yield* Socket.readerBytes(connection);
      const writer = yield* connection.writer;
      let unread: Uint8Array = new Uint8Array();
      const answerNext = Effect.gen(function* () {
        const { message, rest } = yield* Effect.timeout(readFrame(incoming, unread), IDLE_TIMEOUT);
        unread = rest;
        const answered = yield* answer(message, askOverTcp);
        const response = yield* Effect.fromOption(answered);
        yield* writer.write(Dns.frame(response));
      });
      yield* connections.withPermitsIfAvailable(1)(Loops.forever(answerNext));
    }, Effect.scoped);
    const server = yield* BunSocketServer.make({ host: address, port });
    yield* server
      .run((connection) => Effect.ignore(answerConnection(connection)))
      .pipe(Background.forkIn(scope));
  });

  return DnsServer.of({
    settle: Effect.fn("DnsServer.settle")(function* ({ networks, endpoints }) {
      const byNetwork = Arr.groupBy(endpoints, ({ network }) => network);
      names = new Map(Arr.map(Object.entries(byNetwork), ([key, own]) => [key, Dns.namesOf(own)]));
      return yield* settle(
        new Map(
          Arr.map(networks, (network) => {
            const { ipv4 } = Topology.gatewayOf(network);
            return [ipv4, listen(network.key, ipv4)] as const;
          }),
        ),
      );
    }),
  });
});

export const layer = (options?: Options) => Layer.effect(DnsServer, make(options));
