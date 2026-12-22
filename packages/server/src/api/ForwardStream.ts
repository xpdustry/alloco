/**
 * Upgrade `GET /v1/units/:unitId/ports/:containerPort/forward` to a WebSocket for one TCP
 * connection. See `Forward` in the contract for framing. Subscribe before checking permissions
 * to avoid missing a revocation. Reject invalid requests before upgrading. Only connect to
 * the server after the upgrade, using the address from the server record.
 *
 * Recheck access on permission changes and credential expiry. A stop or restart closes the
 * connection.
 */
import * as NodeNet from "node:net";

import { Errors, Forward, Ids } from "@alloco/contract";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import * as Authorizer from "#access/Authorizer.ts";
import * as Policy from "#access/Policy.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { EventBus, type Signal } from "#events/EventBus.ts";
import * as Spans from "#fibers/Spans.ts";
import { appendHistory } from "#lifecycle/reconciler/ReconcileRows.ts";
import * as UnitProbes from "#lifecycle/UnitProbes.ts";
import { Conflict } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

import { concealed, problems } from "./ProblemMap.ts";
import { FORWARD_PATH } from "./RouteNames.ts";
import { problemResponse } from "./Security.ts";
import { authenticate, queryOf, untilExpiry } from "./StreamAdmission.ts";
import { strayKeys } from "./Undeclared.ts";
import * as WebSocketTransport from "./WebSocketTransport.ts";

const decodeUnit = Schema.decodeUnknownOption(Ids.UnitId);
const decodePort = Schema.decodeUnknownOption(Forward.ForwardPort);
const decodeSession = Schema.decodeUnknownOption(Forward.ForwardSession);

const CONNECT_TIMEOUT_MS = 5000;

/** The node's side of one connection to a unit. */
export interface Dialed {
  readonly socket: Socket.Socket;
  /** Ends the connection with a reset, so the unit never takes a cut stream for a whole one. */
  readonly reset: Effect.Effect<void>;
  /**
   * Resolves once the kernel took every byte written and the FIN, after the writer closed. A server
   * that stops reading holds it, as it holds a write, so the connection keeps its slot meanwhile.
   */
  readonly flushed: Effect.Effect<void, Socket.SocketError>;
}

const cutShort = (cause: unknown) =>
  Socket.SocketError.make({ reason: Socket.SocketWriteError.make({ cause }) });

export const dialNet = Effect.fn("ForwardStream.dialNet")(function* (
  host: string,
  port: number,
  connect: (options: NodeNet.NetConnectOpts) => NodeNet.Socket = NodeNet.createConnection,
) {
  let opened: NodeNet.Socket | undefined;
  const socket = yield* NodeSocket.fromDuplex(
    Effect.acquireRelease(
      Effect.callback<NodeNet.Socket, Socket.SocketError>((resume) => {
        const conn = connect({
          host,
          port,
          allowHalfOpen: true,
          // Finds a peer that vanished without a word, as a container's network can.
          keepAlive: true,
          keepAliveInitialDelay: 30_000,
        });
        opened = conn;
        conn.once("connect", () => resume(Effect.succeed(conn)));
        conn.on("error", (cause) =>
          resume(
            Effect.fail(
              Socket.SocketError.make({
                reason: Socket.SocketOpenError.make({ kind: "Unknown", cause }),
              }),
            ),
          ),
        );
        return Effect.sync(() => conn.destroy());
      }),
      // Both ends sent all they had by now (`flushed`), or the connection was reset.
      (conn) => Effect.sync(() => conn.destroy()),
      // Let openTimeout cancel a pending connect, releasing the socket and its admission slot.
      { interruptible: true },
    ),
    { openTimeout: CONNECT_TIMEOUT_MS, disableReconnects: true },
  );
  const reset = Effect.suspend(() =>
    opened === undefined ? Effect.void : Forward.resetOf(opened),
  );
  const flushed = Effect.suspend(() =>
    opened === undefined ? Effect.void : Forward.flushedOf(opened, cutShort),
  );
  return { socket, reset, flushed } satisfies Dialed;
});

/** Opens the node's side of a connection; tests point it at a listener of their own. */
export const Dial = Context.Reference<(address: string, port: number) => Effect.Effect<Dialed>>(
  "alloco/api/ForwardStream/Dial",
  { defaultValue: () => dialNet },
);

/** States the server's process runs in. */
const RUNS: ReadonlySet<string> = new Set(["starting", "running"]);

const TargetRow = Schema.Struct({
  bridge_ip: Schema.String,
  observed_state: Schema.NullOr(Schema.String),
  ports: Schema.NullOr(Schema.String),
});

interface Standing {
  /** When the credential ends by the clock; `null` for never. */
  readonly expiresAt: number | null;
  /** Who history names: the person, or the token. */
  readonly actor: string;
  /** Whom the per-person cap counts: a token counts for its owner. */
  readonly person: string;
  readonly address: string;
  readonly running: boolean;
  /** The server's TCP ports. */
  readonly declared: ReadonlyArray<number>;
}

/** Both headers, as Node asks before it hands a request over as an upgrade. */
const isWebSocket = (request: HttpServerRequest.HttpServerRequest) =>
  Str.toLowerCase(request.headers["upgrade"] ?? "") === "websocket" &&
  /(?:^|,)\s*upgrade\s*(?:,|$)/iu.test(request.headers["connection"] ?? "");

const NOT_RUNNING = Conflict.make({
  code: "unit_not_running",
  detail: "The server is not running. Start it and try again.",
});

const AT_LIMIT = Conflict.make({
  code: "forward_limit",
  detail: `At most ${Forward.FORWARD_BOUNDS.perUnit} connections are forwarded at once per server, ${Forward.FORWARD_BOUNDS.perPerson} per person and ${Forward.FORWARD_BOUNDS.perNode} per node. Close some and try again.`,
});

const MOVED = "Its address changed while connecting. Try again.";

const undeclared = (port: number, declared: ReadonlyArray<number>) =>
  problemResponse(
    404,
    "not-found",
    "Port not declared",
    declared.length === 0
      ? `The server declares no TCP port, so port ${port} cannot be forwarded.`
      : `The server declares no TCP port ${port}. Its TCP ports: ${declared.join(", ")}.`,
  );

/** Counts open connections per server, per person and on the node, refusing past the caps. */
const admissions = () => {
  let total = 0;
  const perUnit = new Map<string, number>();
  const perPerson = new Map<string, number>();
  const bump = (counts: Map<string, number>, key: string, by: number) => {
    const next = (counts.get(key) ?? 0) + by;
    if (next === 0) counts.delete(key);
    else counts.set(key, next);
  };
  const { perNode, perUnit: unitCap, perPerson: personCap } = Forward.FORWARD_BOUNDS;
  return (unit: string, person: string) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        if (
          total >= perNode ||
          (perUnit.get(unit) ?? 0) >= unitCap ||
          (perPerson.get(person) ?? 0) >= personCap
        ) {
          return false;
        }
        total += 1;
        bump(perUnit, unit, 1);
        bump(perPerson, person, 1);
        return true;
      }),
      (admitted) =>
        Effect.sync(() => {
          if (!admitted) return;
          total -= 1;
          bump(perUnit, unit, -1);
          bump(perPerson, person, -1);
        }),
    );
};

/** Sessions filed in history, oldest first; a long-running node forgets the oldest. */
const FILED_KEPT = 4096;

/** A session still running a day later is filed again, so a name reused for months shows. */
const REFILE_MS = 24 * 60 * 60 * 1000;

type FileFailure = Authorizer.RunFailure;

interface Filing {
  readonly at: number;
  /** Ends with the commit of the entry. */
  readonly done: Deferred.Deferred<void, FileFailure>;
}

/** The Node socket a request came over and will be upgraded on; none for one that did not. */
const socketOf = (request: HttpServerRequest.HttpServerRequest) => {
  const source: unknown = request.source;
  return Predicate.hasProperty(source, "socket") && source.socket instanceof NodeNet.Socket
    ? source.socket
    : undefined;
};

/**
 * Waits while the upgraded socket holds more than its buffer: `ws` writes each frame straight to
 * it, and its own `send` has no backpressure (`WebSocketTransport.ts`).
 */
const drainOf = (socket: NodeNet.Socket | undefined): Effect.Effect<void> => {
  if (socket === undefined) return Effect.void;
  return Effect.callback<void>((resume) => {
    if (!socket.writableNeedDrain || socket.destroyed) return resume(Effect.void);
    const done = () => {
      cleanup();
      resume(Effect.void);
    };
    const cleanup = () => {
      socket.off("drain", done);
      socket.off("close", done);
    };
    socket.once("drain", done);
    socket.once("close", done);
    return Effect.sync(cleanup);
  });
};

const VIEWING =
  "You are viewing as someone else, which is read-only. Exit the view to forward a port.";

const targetOf = Effect.fn("ForwardStream.targetOf")(function* (unit: Ids.UnitId) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`
    SELECT u.bridge_ip, u.observed_state,
      (SELECT group_concat(p.container_port) FROM unit_port p
        WHERE p.unit_id = u.id AND p.protocol = 'tcp') AS ports
    FROM unit u WHERE u.id = ${unit} AND u.deleted_at IS NULL
  `.pipe(Rows.one(TargetRow));
});

const tcpPorts = (ports: string | null) =>
  ports === null || ports === "" ? [] : ports.split(",").map(Number);

type Ending = Forward.Ending | "done" | "left" | "protocol";

interface Session {
  readonly unitId: Ids.UnitId;
  readonly port: number;
  readonly first: Standing;
  /** Re-evaluates the caller and the server; `None` once the caller lost the right or credential. */
  readonly restand: Effect.Effect<Option.Option<Standing>>;
  readonly signals: Queue.Dequeue<Signal, Cause.Done>;
  readonly socket: Socket.Socket;
  readonly tcp: Forward.Ends["tcp"];
  readonly drained: Effect.Effect<void>;
}

/**
 * Runs apart from the request's span, and in none of its own: a forward stays open for hours, and
 * under one span everything it ever does would join one trace. What it does starts its own.
 */
const serve = Effect.fnUntraced(function* (session: Session) {
  const reader = yield* session.socket.reader;
  const writer = yield* session.socket.writer;
  const standing = yield* Ref.make(session.first);

  /** Why `fresh` ends the connection; `lost` names a caller who no longer loads. */
  const judged = (fresh: Option.Option<Standing>, lost: Ending): Ending | undefined => {
    if (Option.isNone(fresh)) return lost;
    if (!fresh.value.running) return "stopped";
    if (!fresh.value.declared.includes(session.port)) return "undeclared";
    return fresh.value.address === session.first.address ? undefined : "moved";
  };

  const recheck = Effect.flatMap(session.restand, (fresh) => {
    const ending = judged(fresh, "forbidden");
    if (ending !== undefined) return Effect.succeed(ending);
    return Effect.andThen(Ref.set(standing, Option.getOrThrow(fresh)), Effect.undefined);
  });

  const onSignal = (signal: Signal): Effect.Effect<Ending | undefined> => {
    if (signal._tag === "overflow" || signal._tag === "reset") return Effect.succeed("overflow");
    if (signal._tag === "metrics" || signal._tag === "updating") return Effect.undefined;
    const { event } = signal;
    if (event.type === "unit.state" && event.resourceId === session.unitId) {
      return Effect.succeed(RUNS.has(event.data.state) ? undefined : "stopped");
    }
    const concerns =
      event.type === "rights.changed" ||
      event.type === "resource.deleted" ||
      (event.type === "resource.changed" &&
        (event.resourceId === session.unitId || event.data.kind === "port"));
    return concerns ? recheck : Effect.undefined;
  };

  const watch = Effect.gen(function* () {
    for (;;) {
      const signal = yield* Queue.take(session.signals);
      const ending = yield* onSignal(signal);
      if (ending !== undefined) return ending;
    }
  }).pipe(Effect.catchTags({ Done: () => Effect.never }));

  const expiry = Effect.gen(function* () {
    for (;;) {
      yield* untilExpiry((yield* Ref.get(standing)).expiresAt);
      const fresh = yield* session.restand;
      const now = yield* Clock.currentTimeMillis;
      // At its credential's end a caller no longer loads: that is expiry, not a lost right.
      const ending = judged(fresh, "expired");
      if (ending !== undefined) return ending;
      const next = Option.getOrThrow(fresh);
      if (next.expiresAt !== null && next.expiresAt <= now) return "expired" as const;
      yield* Ref.set(standing, next);
    }
  });

  const piped = Forward.relay({
    tcp: session.tcp,
    ws: {
      pull: reader.pull,
      send: (frame) => Effect.andThen(writer.write(frame), session.drained),
    },
  }).pipe(
    Effect.as<Ending>("done"),
    Effect.catchTags({
      PipeEnded: (end): Effect.Effect<Ending> =>
        Effect.succeed(end.protocol === true ? "protocol" : end.side === "ws" ? "left" : "broken"),
    }),
  );

  const ending = yield* Effect.raceAllFirst([piped, watch, expiry]);
  if (ending === "left") return ending;
  const close =
    ending === "done"
      ? new Socket.CloseEvent(1000)
      : ending === "protocol"
        ? new Socket.CloseEvent(1002, `send binary frames and ${Forward.EOF} only`)
        : new Socket.CloseEvent(Forward.ENDINGS[ending].code, Forward.ENDINGS[ending].reason);
  yield* writer.write(close).pipe(Effect.ignore);
  return ending;
}, Spans.apart);

export const layer = HttpRouter.use(
  Effect.fn("ForwardStream.route")(function* (router) {
    const authorizer = yield* Authorizer.Authorizer;
    const bus = yield* EventBus;
    const dial = yield* Dial;
    const admit = admissions();
    const filings = new Map<string, Filing>();

    const stand = (principal: Principal, unit: Ids.UnitId) =>
      Effect.map(
        authorizer.watch(principal, (viewer) =>
          Effect.andThen(
            Effect.andThen(
              viewer.require("unit.forward", { unit }),
              // Its bytes may change anything behind the port.
              Policy.asThemselves(viewer, "unit.forward", VIEWING),
            ),
            Effect.map(targetOf(unit), (row) => ({
              row,
              actor: PrincipalLoader.actorKey(viewer.actor),
              person: `person:${viewer.actor.personId}`,
            })),
          ),
        ),
        ({ expiresAt, value: { row, actor, person } }): Standing => ({
          expiresAt,
          actor,
          person,
          address: row.bridge_ip,
          running: row.observed_state !== null && RUNS.has(row.observed_state),
          declared: tcpPorts(row.ports),
        }),
      );

    const record = (principal: Principal, unit: Ids.UnitId, port: number, at: number) =>
      authorizer.run(principal, "unit.forward", { unit }, (proof) =>
        Effect.map(
          appendHistory({
            unitId: proof.targets.unit,
            actor: PrincipalLoader.actorKey(proof.actor),
            verb: "unit.forward",
            detail: { port },
            at,
          }),
          (event) => ({ result: undefined, events: [event] }),
        ),
      );

    /**
     * Files one history entry per client session and port a day, never one per connection. A
     * connection carries bytes only once its entry is committed, by itself or by the connection
     * filing it; the commit runs to its end even if the caller leaves, so only it marks a key filed.
     */
    const file = (principal: Principal, unit: Ids.UnitId, port: number, key: string) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const known = filings.get(key);
          if (known !== undefined && now - known.at < REFILE_MS) {
            return yield* restore(Deferred.await(known.done));
          }
          const filing: Filing = { at: now, done: yield* Deferred.make<void, FileFailure>() };
          filings.delete(key);
          filings.set(key, filing);
          const oldest = filings.keys().next().value;
          if (filings.size > FILED_KEPT && oldest !== undefined) filings.delete(oldest);
          const exit = yield* Effect.exit(record(principal, unit, port, now));
          if (Exit.isFailure(exit) && filings.get(key) === filing) filings.delete(key);
          yield* Deferred.done(filing.done, exit);
          return yield* exit;
        }),
      );

    const handle = Effect.fn("ForwardStream.handle")(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const rawUnit = params["unitId"] ?? "";
      const principal = yield* authenticate(request);
      const unitId = decodeUnit(rawUnit);
      if (Option.isNone(unitId)) return yield* Errors.NotFound.make({ id: rawUnit });
      const unit = unitId.value;
      const port = decodePort(params["containerPort"] ?? "");
      if (Option.isNone(port)) {
        return problemResponse(404, "not-found", "Port not declared", "A port is 1 to 65535.");
      }
      if (strayKeys(request, ["session"]).length > 0) {
        return problemResponse(
          400,
          "bad-request",
          "Invalid query",
          "Only the session query parameter is supported.",
        );
      }
      const session = decodeSession(queryOf(request).get("session"));
      if (Option.isNone(session)) {
        return problemResponse(
          400,
          "bad-request",
          "Invalid session",
          "session names the client's run: 8 to 64 letters, digits, - or _.",
        );
      }
      // Lives in the request scope, which spans the connection.
      const signals = yield* bus.subscribe({});
      const first = yield* problems(stand(principal, unit)).pipe(concealed(unit));
      if (!first.declared.includes(port.value)) return undeclared(port.value, first.declared);
      if (!first.running) return yield* problems(NOT_RUNNING);
      if (!isWebSocket(request)) {
        return problemResponse(426, "upgrade-required", "Upgrade to a WebSocket.");
      }
      if (!(yield* admit(unit, first.person))) return yield* problems(AT_LIMIT);

      const dialed = yield* dial(first.address, port.value);
      const tcp = dialed.socket;
      const tcpReader = yield* Effect.result(tcp.reader);
      if (tcpReader._tag === "Failure") {
        const reason = tcpReader.failure.reason;
        const answer =
          reason._tag === "SocketOpenError" && reason.kind === "Timeout"
            ? `Port ${port.value} did not answer within ${CONNECT_TIMEOUT_MS / 1000} s.`
            : UnitProbes.unreachable(port.value, "cause" in reason ? reason.cause : reason).detail;
        return problemResponse(
          502,
          "bad-gateway",
          "The server did not take the connection",
          answer,
        );
      }
      const scope = yield* Effect.scope;
      const writes = yield* Scope.fork(scope);
      const tcpWriter = yield* Scope.provide(tcp.writer, writes);
      // Anything but both ends' FIN resets the unit's side, the node shutting down included.
      // Added after `writes`, so it runs first and no FIN goes out ahead of the reset.
      const finished = { clean: false };
      yield* Effect.addFinalizer(() => (finished.clean ? Effect.void : dialed.reset));

      // The dial may take seconds: weigh the caller and the target again before any byte flows.
      const now = yield* problems(stand(principal, unit)).pipe(concealed(unit));
      if (!now.declared.includes(port.value)) return undeclared(port.value, now.declared);
      if (!now.running) return yield* problems(NOT_RUNNING);
      if (now.address !== first.address) {
        return problemResponse(409, "conflict", "The server moved", MOVED);
      }
      yield* problems(
        file(principal, unit, port.value, `${now.actor} ${unit} ${port.value} ${session.value}`),
      );
      const raw = socketOf(request);
      // Backpressure pauses the socket on either end, and a paused end reads no pong.
      if (raw !== undefined) WebSocketTransport.tolerateSilence(raw);
      const socket = yield* WebSocketTransport.upgrade(request);
      const ending = yield* serve({
        unitId: unit,
        port: port.value,
        first: now,
        // A forward can stay open for days and rechecks on every rights change on the node: each
        // recheck starts its own trace rather than grow the request's.
        restand: Effect.option(stand(principal, unit)).pipe(
          Spans.ownTrace("ForwardStream.restand"),
        ),
        signals,
        socket,
        tcp: {
          pull: tcpReader.success.pull,
          write: (chunk) => tcpWriter.write(chunk),
          end: Effect.andThen(Scope.close(writes, Exit.void), dialed.flushed),
        },
        drained: drainOf(raw),
      }).pipe(Effect.catchTags({ SocketError: () => Effect.succeed("left" as const) }));
      finished.clean = ending === "done";
      return HttpServerResponse.empty();
    });

    yield* router.add("GET", FORWARD_PATH, handle());
  }),
);
