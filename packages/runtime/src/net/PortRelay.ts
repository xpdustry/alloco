/**
 * Carries the IPv6 clients that the kernel's NAT cannot: those of containers that only have an IPv4
 * address, and the host's own programs that connect to `::1`, which the kernel never routes away.
 */
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as BunDatagramSocket from "@effect/platform-bun/BunDatagramSocket";
import * as BunSocket from "@effect/platform-bun/BunSocket";
import * as BunSocketServer from "@effect/platform-bun/BunSocketServer";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";

import * as Listeners from "./Listeners.ts";
import * as Topology from "./Topology.ts";

export interface Route {
  readonly protocol: "tcp" | "udp";
  readonly hostIp: string;
  readonly hostPort: number;
  readonly containerPort: number;
  /** In order of preference: a TCP connection that one address refuses goes to the next. */
  readonly addresses: Arr.NonEmptyReadonlyArray<string>;
}

export class PortRelay extends Context.Service<
  PortRelay,
  {
    /** Listens for exactly these routes. Returns those it cannot. */
    readonly settle: (routes: ReadonlyArray<Route>) => Effect.Effect<Listeners.Failures>;
  }
>()("alloco/net/PortRelay") {}

const LOOPBACK = "::1";

export const routesOf = (topology: Topology.Topology): ReadonlyArray<Route> =>
  Arr.flatMap(topology.endpoints, ({ ipv4, ipv6, ports }) =>
    Arr.flatMap(ports, (port): ReadonlyArray<Route> => {
      const { protocol, hostIp, hostPort, containerPort } = port;
      if (Topology.familyOf(port) === "ipv4") return [];
      const route = { protocol, hostPort, containerPort };
      if (ipv6 === null) return [{ ...route, hostIp, addresses: [ipv4] }];
      return Topology.isWildcard(port) || hostIp === LOOPBACK
        ? [{ ...route, hostIp: LOOPBACK, addresses: [ipv6, ipv4] }]
        : [];
    }),
  );

const LIMITS = { tcpConnections: 2048, udpClients: 1024 };
type Limits = typeof LIMITS;
const CONNECT_TIMEOUT = Duration.seconds(10);
/** Finds clients that vanished without closing, so they do not fill the connection limit. */
const KEEP_ALIVE = { keepAlive: true, keepAliveInitialDelay: 60_000 } as const;
const UDP_IDLE = Duration.seconds(90);

type Pull = Effect.Success<ReturnType<typeof Socket.readerBytes>>;

const isEnd = ({ reason }: Socket.SocketError) =>
  reason._tag === "SocketCloseError" && reason.code === 1000;

/** Copies one direction to its end, then closes that direction only. */
const copy = Effect.fnUntraced(function* (pull: Pull, to: Socket.Socket) {
  const { writeAll } = yield* to.writer;
  yield* Loops.forever(Effect.flatMap(pull, writeAll)).pipe(
    Effect.catchIf(isEnd, () => Effect.void),
  );
}, Effect.scoped);

const relayTcp = Effect.fnUntraced(function* (route: Route, { tcpConnections }: Limits) {
  const { hostIp: host, hostPort, containerPort: port, addresses } = route;
  const scope = yield* Effect.scope;
  const connections = yield* Semaphore.make(tcpConnections);
  const connect = Effect.fnUntraced(function* (address: string) {
    const socket = yield* BunSocket.makeNet({
      host: address,
      port,
      allowHalfOpen: true,
      openTimeout: CONNECT_TIMEOUT,
    });
    return { socket, pull: yield* Socket.readerBytes(socket) };
  });
  const splice = Effect.fnUntraced(function* (client: Socket.Socket) {
    const pull = yield* Socket.readerBytes(client);
    const container = yield* Effect.firstSuccessOf(Arr.map(addresses, connect));
    yield* Effect.all([copy(pull, container.socket), copy(container.pull, client)], {
      concurrency: 2,
      discard: true,
    });
  }, Effect.scoped);
  /** Only the scope of a socket's reader closes the connection. */
  const refuse = (client: Socket.Socket) =>
    Effect.asVoid(Effect.scoped(Socket.readerBytes(client)));
  const server = yield* BunSocketServer.make({
    host,
    port: hostPort,
    ipv6Only: true,
    allowHalfOpen: true,
    ...KEEP_ALIVE,
  });
  yield* server
    .run((client) =>
      connections
        .withPermitsIfAvailable(1)(splice(client))
        .pipe(
          Effect.flatMap((carried) => (Option.isNone(carried) ? refuse(client) : Effect.void)),
          Effect.ignore,
        ),
    )
    .pipe(Background.forkIn(scope));
});

const relayUdp = Effect.fnUntraced(function* (route: Route, { udpClients }: Limits) {
  const { hostIp, hostPort, containerPort, addresses } = route;
  const scope = yield* Effect.scope;
  // @effect-diagnostics-next-line experimentalApiUsage:off -- Effect has no other UDP socket.
  const socket = yield* BunDatagramSocket.make({
    bind: { address: hostIp, port: hostPort },
    ipv6Only: true,
  });
  const { pull } = yield* socket.reader;
  const { write } = yield* socket.writer;
  const clients = new Map<string, (payload: Uint8Array) => Effect.Effect<void>>();

  /** Gives a client a socket of its own, until its container has been silent for a while. */
  const open = Effect.fnUntraced(function* (key: string, client: NetAddress.InetAddress) {
    // @effect-diagnostics-next-line experimentalApiUsage:off -- Effect has no other UDP socket.
    const container = yield* BunDatagramSocket.make({
      connect: { address: addresses[0], port: containerPort },
    });
    const own = yield* Scope.fork(scope);
    const answers = yield* Scope.provide(container.reader, own);
    const writer = yield* Scope.provide(container.writer, own);
    const send = (payload: Uint8Array) => Effect.ignore(writer.write({ payload }));
    clients.set(key, send);
    yield* Effect.timeout(answers.pull, UDP_IDLE).pipe(
      Effect.flatMap((received) =>
        Effect.forEach(
          received,
          ({ payload }) => Effect.ignore(write({ payload, address: client })),
          { concurrency: 1, discard: true },
        ),
      ),
      Loops.forever,
      Effect.onExit((exit) => {
        clients.delete(key);
        return Scope.close(own, exit);
      }),
      Effect.ignore,
      Background.forkIn(scope),
    );
    return send;
  });

  const relay = Effect.fnUntraced(function* (payload: Uint8Array, client: NetAddress.InetAddress) {
    const key = `${NetAddress.formatIp(client.address)} ${client.port}`;
    if (!clients.has(key) && clients.size >= udpClients) return;
    const send = clients.get(key) ?? (yield* open(key, client));
    yield* send(payload);
  });

  yield* pull.pipe(
    Effect.flatMap((received) =>
      Effect.forEach(received, ({ payload, address }) => Effect.ignore(relay(payload, address)), {
        concurrency: 1,
        discard: true,
      }),
    ),
    Loops.forever,
    Background.forkIn(scope),
  );
});

const make = (limits: Limits) =>
  Effect.map(Listeners.make("The relay from"), (settle) =>
    PortRelay.of({
      settle: Effect.fn("PortRelay.settle")((routes) =>
        settle(
          new Map(
            Arr.map(routes, (route) => {
              const { protocol, hostIp, hostPort, containerPort, addresses } = route;
              const target = `port ${containerPort} of ${addresses.join(" or ")}`;
              const listen = protocol === "tcp" ? relayTcp(route, limits) : relayUdp(route, limits);
              return [`${protocol} [${hostIp}]:${hostPort} to ${target}`, listen] as const;
            }),
          ),
        ),
      ),
    }),
  );

export const layerWithin = (limits: Limits) => Layer.effect(PortRelay, make(limits));

export const layer = layerWithin(LIMITS);
