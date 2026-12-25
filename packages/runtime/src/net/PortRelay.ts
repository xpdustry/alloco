/**
 * Carries the IPv6 clients that the kernel's NAT cannot: those of containers that only have an IPv4
 * address, and the host's own programs that connect to `::1`, which the kernel never routes away.
 */
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import * as BunDatagramSocket from "@effect/platform-bun/BunDatagramSocket";
import * as BunSocket from "@effect/platform-bun/BunSocket";
import * as BunSocketServer from "@effect/platform-bun/BunSocketServer";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

import * as Topology from "./Topology.ts";

interface Target {
  readonly address: string;
  readonly port: number;
}

/** In order of preference: a TCP connection that one target refuses goes to the next. */
type Targets = Arr.NonEmptyReadonlyArray<Target>;

export interface Route {
  readonly protocol: "tcp" | "udp";
  readonly hostIp: string;
  readonly hostPort: number;
  readonly targets: Targets;
}

interface Shape {
  /**
   * Listens for exactly these routes. A port that cannot be opened is logged and tried again on the
   * next call. Open TCP connections stay with the target that accepted them.
   */
  readonly settle: (routes: ReadonlyArray<Route>) => Effect.Effect<void>;
}

export class PortRelay extends Context.Service<PortRelay, Shape>()("alloco/net/PortRelay") {}

const LOOPBACK = "::1";

const relayedAt = (port: Topology.Publication, ipv6: string | null) => {
  if (Topology.familyOf(port) !== "ipv6") return [];
  if (ipv6 === null) return [port.hostIp];
  return Topology.isWildcard(port) || port.hostIp === LOOPBACK ? [LOOPBACK] : [];
};

export const routesOf = (topology: Topology.Topology): ReadonlyArray<Route> =>
  Arr.flatMap(topology.endpoints, ({ ipv4, ipv6, ports }) =>
    Arr.flatMap(ports, (port) =>
      Arr.map(relayedAt(port, ipv6), (hostIp) => ({
        protocol: port.protocol,
        hostIp,
        hostPort: port.hostPort,
        targets: Arr.map(
          ipv6 === null ? Arr.of(ipv4) : Arr.make(ipv6, ipv4),
          (address): Target => ({ address, port: port.containerPort }),
        ),
      })),
    ),
  );

const MAX_TCP_CONNECTIONS = 2048;
const CONNECT_TIMEOUT = Duration.seconds(10);
/** Finds clients that vanished without closing, so they do not fill the connection limit. */
const KEEP_ALIVE = { keepAlive: true, keepAliveInitialDelay: 60_000 } as const;
const MAX_UDP_CLIENTS = 1024;
const UDP_IDLE = Duration.seconds(90);
const MAX_WAITING_DATAGRAMS = 256;

const listenerOf = ({ protocol, hostIp, hostPort }: Route) => `${protocol} ${hostIp} ${hostPort}`;

const isSameTarget = (one: Target, other: Target) =>
  one.address === other.address && one.port === other.port;
const areSameTargets = Arr.makeEquivalence(isSameTarget);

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

const connect = Effect.fnUntraced(function* ({ address: host, port }: Target) {
  const socket = yield* BunSocket.makeNet({
    host,
    port,
    allowHalfOpen: true,
    openTimeout: CONNECT_TIMEOUT,
  });
  return { socket, pull: yield* Socket.readerBytes(socket) };
});

/** Sends what arrives from now on to other targets. */
type Retarget = (targets: Targets) => Effect.Effect<void>;

const relayTcp = Effect.fnUntraced(function* (route: Route, scope: Scope.Scope) {
  const { hostIp: host, hostPort: port } = route;
  let { targets } = route;
  let connections = 0;
  const server = yield* BunSocketServer.make({
    host,
    port,
    ipv6Only: true,
    allowHalfOpen: true,
    ...KEEP_ALIVE,
  });
  const splice = Effect.fnUntraced(function* (client: Socket.Socket) {
    const pull = yield* Socket.readerBytes(client);
    const isFull = yield* Effect.acquireRelease(
      Effect.sync(() => connections++ >= MAX_TCP_CONNECTIONS),
      () => Effect.sync(() => connections--),
    );
    if (isFull) return;
    const container = yield* Effect.firstSuccessOf(Arr.map(targets, connect));
    yield* Effect.all([copy(pull, container.socket), copy(container.pull, client)], {
      concurrency: 2,
      discard: true,
    });
  }, Effect.scoped);
  yield* server.run((client) => Effect.ignore(splice(client))).pipe(Background.forkIn(scope));
  const retarget: Retarget = (next) =>
    Effect.sync(() => {
      targets = next;
    });
  return retarget;
});

const relayUdp = Effect.fnUntraced(function* (route: Route, scope: Scope.Scope) {
  const { hostIp, hostPort } = route;
  let [target] = route.targets;
  // @effect-diagnostics-next-line experimentalApiUsage:off -- Effect has no other UDP socket.
  const socket = yield* BunDatagramSocket.make({
    bind: { address: hostIp, port: hostPort },
    ipv6Only: true,
  });
  const { pull } = yield* socket.reader;
  const { write } = yield* socket.writer;
  const clients = new Map<string, Queue.Queue<Uint8Array>>();

  const converse = Effect.fnUntraced(function* (
    address: NetAddress.InetAddress,
    sent: Queue.Queue<Uint8Array>,
  ) {
    let used = false;
    // @effect-diagnostics-next-line experimentalApiUsage:off -- Effect has no other UDP socket.
    const container = yield* BunDatagramSocket.make({ connect: target });
    const answers = yield* container.reader;
    const writer = yield* container.writer;
    const send = Effect.flatMap(Queue.take(sent), (payload) => {
      used = true;
      return Effect.ignore(writer.write({ payload }));
    });
    const answer = Effect.flatMap(answers.pull, (received) => {
      used = true;
      return Effect.forEach(received, ({ payload }) => Effect.ignore(write({ payload, address })), {
        concurrency: 1,
        discard: true,
      });
    });
    const idle: Effect.Effect<void> = Effect.suspend(() => {
      if (!used) return Effect.void;
      used = false;
      return Effect.delay(idle, UDP_IDLE);
    });
    yield* Effect.raceAllFirst([
      Loops.forever(send),
      Loops.forever(answer),
      Effect.delay(idle, UDP_IDLE),
    ]);
  }, Effect.scoped);

  const receive = Effect.fnUntraced(function* (
    payload: Uint8Array,
    address: NetAddress.InetAddress,
  ) {
    const client = `${NetAddress.formatIp(address.address)} ${address.port}`;
    const known = clients.get(client);
    if (known !== undefined) {
      Queue.offerUnsafe(known, payload);
      return;
    }
    if (clients.size >= MAX_UDP_CLIENTS) return;
    const sent = yield* Queue.dropping<Uint8Array>(MAX_WAITING_DATAGRAMS);
    clients.set(client, sent);
    Queue.offerUnsafe(sent, payload);
    yield* converse(address, sent).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (clients.get(client) === sent) clients.delete(client);
        }),
      ),
      Effect.ignore,
      Background.forkIn(scope),
    );
  });

  yield* Loops.forever(
    Effect.flatMap(pull, (received) =>
      Effect.forEach(received, ({ payload, address }) => receive(payload, address), {
        concurrency: 1,
        discard: true,
      }),
    ),
  ).pipe(Background.forkIn(scope));

  // A client that keeps sending never starts a new conversation, so the open ones end here.
  const retarget: Retarget = ([next]) =>
    Effect.suspend(() => {
      target = next;
      const open = [...clients.values()];
      clients.clear();
      return Effect.forEach(open, Queue.shutdown, { concurrency: 1, discard: true });
    });
  return retarget;
});

interface Open {
  readonly retarget: Retarget;
  targets: Targets;
  readonly scope: Scope.Closeable;
}

const make = Effect.fn("PortRelay.make")(function* () {
  const logger = yield* Logger;
  const layerScope = yield* Effect.scope;
  const open = new Map<string, Open>();

  const start = Effect.fnUntraced(function* (route: Route) {
    const scope = yield* Scope.fork(layerScope);
    const relay: Effect.Effect<Retarget, { readonly message: string }, Scope.Scope> =
      route.protocol === "tcp" ? relayTcp(route, scope) : relayUdp(route, scope);
    const started = yield* Effect.result(Scope.provide(relay, scope));
    if (Result.isSuccess(started)) {
      open.set(listenerOf(route), {
        retarget: started.success,
        targets: route.targets,
        scope,
      });
      return;
    }
    yield* Scope.close(scope, Exit.void);
    const { protocol, hostIp, hostPort } = route;
    yield* logger.emit(
      "network.relay.unavailable",
      { protocol, hostIp, hostPort, reason: started.failure.message },
      "error",
    );
  });

  return PortRelay.of({
    settle: Effect.fn("PortRelay.settle")(function* (routes) {
      const wanted = new Map(Arr.map(routes, (route) => [listenerOf(route), route.targets]));
      for (const [listener, relay] of open) {
        const targets = wanted.get(listener);
        if (targets === undefined) {
          open.delete(listener);
          yield* Scope.close(relay.scope, Exit.void);
        } else if (!areSameTargets(targets, relay.targets)) {
          relay.targets = targets;
          yield* relay.retarget(targets);
        }
      }
      yield* Effect.forEach(
        Arr.filter(routes, (route) => !open.has(listenerOf(route))),
        start,
        { concurrency: 1, discard: true },
      );
    }),
  });
});

export const layer = Layer.effect(PortRelay, make());
