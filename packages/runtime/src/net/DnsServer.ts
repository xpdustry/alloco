import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import * as BunDatagramSocket from "@effect/platform-bun/BunDatagramSocket";
import * as BunSocket from "@effect/platform-bun/BunSocket";
import * as BunSocketServer from "@effect/platform-bun/BunSocketServer";
import * as Context from "effect/Context";
import { type SecureRandom } from "effect/crypto";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

import * as DnsAnswers from "./DnsAnswers.ts";
import * as DnsForwarder from "./DnsForwarder.ts";
import { DnsRegistry } from "./DnsRegistry.ts";
import * as DnsWire from "./DnsWire.ts";
import { DnsListenFailed } from "./NetworkErrors.ts";

export interface Listener {
  readonly network: string;
  readonly address: string;
  readonly accepts: (client: string) => boolean;
}

interface Shape {
  /** Listens on the address over UDP and TCP. Does nothing when the network is already served. */
  readonly serve: (listener: Listener) => Effect.Effect<void, DnsListenFailed>;
  readonly stop: (network: string) => Effect.Effect<void>;
}

export class DnsServer extends Context.Service<DnsServer, Shape>()("alloco/net/DnsServer") {}

export interface Options {
  /** The host's own resolvers when omitted. */
  readonly upstreams?: ReadonlyArray<DnsForwarder.Upstream>;
  readonly port?: number;
}

const DNS_PORT = 53;
const MAX_FORWARDS = 128;
const MAX_CONNECTIONS = 64;
/** RFC 7766, section 6.2.3: a server closes connections that stay idle for a few seconds. */
const IDLE_TIMEOUT = Duration.seconds(10);

const limited = (limit: number) => {
  let running = 0;
  return <A, E, R, B, E2, R2>(use: Effect.Effect<A, E, R>, full: Effect.Effect<B, E2, R2>) =>
    Effect.suspend((): Effect.Effect<A | B, E | E2, R | R2> => {
      if (running >= limit) return full;
      running += 1;
      return Effect.ensuring(
        use,
        Effect.sync(() => {
          running -= 1;
        }),
      );
    });
};

const make = Effect.fn("DnsServer.make")(function* (options: Options = {}) {
  const registry = yield* DnsRegistry;
  const fs = yield* FileSystem.FileSystem;
  const context = yield* Spans.services<SecureRandom.SecureRandom>();
  const layerScope = yield* Effect.scope;
  const upstreams =
    options.upstreams === undefined
      ? yield* DnsForwarder.hostUpstreams(fs)
      : Effect.succeed(options.upstreams);
  const port = options.port ?? DNS_PORT;
  const served = new Map<string, Scope.Closeable>();

  const listen = Effect.fnUntraced(function* (listener: Listener, scope: Scope.Closeable) {
    const forwards = limited(MAX_FORWARDS);
    const connections = limited(MAX_CONNECTIONS);

    const decide = (client: string, message: Uint8Array) =>
      Effect.map(registry.view(listener.network), (view) =>
        Result.map(DnsWire.readQuery(message), (query) => ({
          query,
          decision: DnsAnswers.decide(view, client, query),
        })),
      );

    const forward = (query: DnsWire.Query, transport: DnsForwarder.Transport) => {
      const failure = DnsWire.respond(query, DnsWire.Rcode.serverFailure);
      return forwards(
        upstreams.pipe(
          Effect.flatMap((servers) => DnsForwarder.forward(query, transport, servers)),
          Effect.map(Option.getOrElse(() => failure)),
          Effect.provideContext(context),
        ),
        Effect.succeed(failure),
      );
    };

    // @effect-diagnostics-next-line experimentalApiUsage:off -- Effect has no other UDP socket.
    const socket = yield* BunDatagramSocket.make({ bind: { address: listener.address, port } });
    const datagrams = yield* socket.reader;
    const { write } = yield* socket.writer;

    const answerDatagram = Effect.fnUntraced(function* (
      payload: Uint8Array,
      address: NetAddress.InetAddress,
    ) {
      const client = NetAddress.formatIp(address.address);
      if (!listener.accepts(client)) return;
      const reply = (response: Uint8Array) => Effect.ignore(write({ payload: response, address }));
      const read = yield* decide(client, payload);
      if (Result.isFailure(read)) {
        if (read.failure._tag === "Malformed") yield* reply(read.failure.response);
        return;
      }
      const { query, decision } = read.success;
      if (decision._tag === "Respond") return yield* reply(decision.response);
      yield* Effect.flatMap(forward(query, "udp"), reply).pipe(Background.forkIn(scope));
    });

    const server = yield* BunSocketServer.make({ host: listener.address, port });

    const answerConnection = Effect.fnUntraced(function* (connection: Socket.Socket) {
      const pull = yield* Socket.readerBytes(connection);
      const peer = yield* Effect.serviceOption(BunSocket.NetSocket);
      const client = Option.getOrUndefined(peer)?.remoteAddress;
      if (client === undefined || !listener.accepts(client)) return;
      const writer = yield* connection.writer;
      let unread: Uint8Array = new Uint8Array();
      return yield* Loops.forever(
        Effect.gen(function* () {
          const { message, rest } = yield* DnsForwarder.readFrame(pull, unread).pipe(
            Effect.timeout(IDLE_TIMEOUT),
          );
          unread = rest;
          const read = yield* decide(client, message);
          if (Result.isFailure(read)) return yield* Effect.fail(read.failure);
          const { query, decision } = read.success;
          const response =
            decision._tag === "Respond" ? decision.response : yield* forward(query, "tcp");
          yield* writer.write(DnsWire.frame(response));
        }),
      );
    }, Effect.scoped);

    yield* Loops.forever(
      Effect.flatMap(datagrams.pull, (received) =>
        Effect.forEach(received, ({ payload, address }) => answerDatagram(payload, address), {
          concurrency: 1,
          discard: true,
        }),
      ),
    ).pipe(Background.forkIn(scope));
    /** Only the scope of a socket's reader closes the connection. */
    const refuse = (connection: Socket.Socket) => Effect.scoped(Socket.readerBytes(connection));

    yield* server
      .run((connection) =>
        Effect.ignore(connections(answerConnection(connection), refuse(connection))),
      )
      .pipe(Background.forkIn(scope));
  });

  return DnsServer.of({
    serve: Effect.fn("DnsServer.serve")(function* (listener) {
      if (served.has(listener.network)) return;
      const scope = yield* Scope.fork(layerScope);
      served.set(listener.network, scope);
      yield* listen(listener, scope).pipe(
        Scope.provide(scope),
        Effect.mapError(({ reason, message }) => {
          const detail = "cause" in reason ? String(reason.cause) : message;
          return DnsListenFailed.make({ address: listener.address, detail });
        }),
        Effect.onError((cause) =>
          Effect.andThen(
            Effect.sync(() => served.delete(listener.network)),
            Scope.close(scope, Exit.failCause(cause)),
          ),
        ),
      );
    }),
    stop: Effect.fn("DnsServer.stop")(function* (network) {
      const scope = served.get(network);
      if (scope === undefined) return;
      served.delete(network);
      yield* Scope.close(scope, Exit.void);
    }),
  });
});

export const layer = (options?: Options) => Layer.effect(DnsServer, make(options));
