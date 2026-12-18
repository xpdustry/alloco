/**
 * Forward each loopback connection over a separate WebSocket through the node. Check access
 * before listening. A server restart closes existing connections but leaves the listener open
 * until Ctrl-C, or until the node stays out of reach for `Unreachable`.
 */
import { Forward, Ids, SESSION_COOKIE } from "@alloco/contract";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import * as Arr from "effect/Array";
import { Argument, CliError, Command } from "effect/cli";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Ws from "ws";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import * as Client from "./Client.ts";
import * as Credentials from "./Credentials.ts";
import { CliExit, EXIT, endsOnInterrupt, stop, usage } from "./Exit.ts";
import * as Render from "./Render.ts";

const HOST = "127.0.0.1";

/** What a WebSocket may hold unsent before a read waits for it to flush. */
const UNSENT_BYTES = 256 * 1024;

/** The most of a refusal's body read. */
const PROBLEM_BYTES = 64 * 1024;

/** How long an upgrade may take before the node counts as unreachable. */
export const Handshake = Context.Reference<Duration.Input>("alloco/cli/api/Forward/Handshake", {
  defaultValue: () => "10 seconds",
});

/**
 * `ws` ends a connection holding more than 60 pongs it has yet to send, as it does after a long
 * pause for a slow local program, when the node's pings are read all at once. Pongs are tiny.
 */
const UNBOUNDED_PONGS = { maxPendingAutoPongs: 0 };

/**
 * How long a connection may hear nothing from the node, its pings included, before the node counts
 * as gone. The node pings every 30 s. Time spent paused for a slow local program does not count:
 * a paused socket reads nothing, pings included. The CLI pings the node four times per window.
 */
export const Silence = Context.Reference<Duration.Input>("alloco/cli/api/Forward/Silence", {
  defaultValue: () => "90 seconds",
});

/** How long the node may stay out of reach before the command gives up. */
export const Unreachable = Context.Reference<Duration.Input>("alloco/cli/api/Forward/Unreachable", {
  defaultValue: () => "30 seconds",
});

/** How many checks in a row must miss the node before a last one decides. */
const REACH_CHECKS = 6;

/** How long a failed send waits for the close that explains it. */
const CLOSE_GRACE = "1 second";

/** How many checks a `Silence` window spans. */
const QUIET_TICKS = 4;

const cutShort = (cause: unknown) =>
  Socket.SocketError.make({ reason: Socket.SocketWriteError.make({ cause }) });

/** Why a connection ended when its node went silent; never a close reason on the wire. */
const SILENT = "silent";

interface Pair {
  readonly local: number;
  readonly remote: number;
}

const decodePort = Schema.decodeUnknownOption(Forward.ForwardPort);

const pairOf = (given: string) => {
  const parts = given.split(":");
  const ports = Arr.map(parts, (part) => decodePort(part));
  const [local, remote = local] = ports;
  return parts.length <= 2 && local !== undefined && remote !== undefined
    ? Option.zipWith(local, remote, (l, r): Pair => ({ local: l, remote: r }))
    : Option.none();
};

const pairs = Argument.String("ports").pipe(
  Argument.withDescription(
    "LOCAL:PORT to listen on 127.0.0.1:LOCAL for the server's PORT, or PORT for both (repeatable)",
  ),
  Argument.atLeast(1),
  Argument.mapEffect((given) =>
    Effect.forEach(
      given,
      (one) =>
        Effect.fromOption(pairOf(one)).pipe(
          Effect.mapError(() =>
            CliError.ValidationError.make({
              message: `invalid ports "${one}": expected LOCAL:PORT or PORT, each 1 to 65535`,
            }),
          ),
        ),
      { concurrency: 1 },
    ),
  ),
);

interface Target {
  readonly connection: Credentials.Connection;
  readonly unit: Ids.UnitId;
  readonly session: string;
}

const pathOf = (target: Target, remote: number) =>
  `${Forward.forwardPath(target.unit, remote)}?session=${target.session}`;

/** The headers `Client.ts` sends, for a WebSocket that cannot go through its HTTP client. */
const headersOf = (connection: Credentials.Connection): Record<string, string> => {
  const base = { origin: connection.server.origin, "user-agent": "alloco-cli" };
  return Option.match(connection.credential, {
    onNone: () => base,
    onSome: (credential) =>
      credential.kind === "token"
        ? { ...base, authorization: `Bearer ${Redacted.value(credential.secret)}` }
        : { ...base, cookie: `${SESSION_COOKIE}=${Redacted.value(credential.secret)}` },
  });
};

/** Asks the node whether it would forward `remote`: a plain `GET` it answers `426` once all is well. */
const preflight = Effect.fn("Forward.preflight")(function* (target: Target, remote: number) {
  const client = yield* Client.connectRaw;
  const response = yield* client.execute(HttpClientRequest.get(pathOf(target, remote)));
  if (response.status === 426) return;
  yield* HttpClientResponse.filterStatusOk(response);
  return yield* stop(
    EXIT.failed,
    `error: the node answered ${response.status} where it should ask to upgrade; is ${target.connection.server.origin} an alloco node?`,
  );
});

/** Set when a connection opens and by whatever the node sends on one: signs that it is there. */
interface Contact {
  heard: boolean;
}

/**
 * Fails once the node stayed out of reach for `Unreachable`. Asks `healthz`, which a node answers
 * while a restart settles, and takes only its own answer: a gateway or a captive portal may reply.
 */
const reach = Effect.fn("Forward.reach")(function* (contact: Contact) {
  const api = yield* Client.connect;
  const limit = yield* Unreachable;
  const window = Duration.fromInputUnsafe(limit);
  const tick = Duration.divideUnsafe(window, REACH_CHECKS);
  // Asked every tick for as long as the forward runs: untraced, so it sends the node no trace
  // context, or every check would join one endless trace there.
  const answers = api.health.healthz().pipe(
    Effect.as(true),
    Effect.timeout(tick),
    Effect.orElseSucceed(() => false),
    Effect.withTracerEnabled(false),
  );
  let missed = 0;
  for (;;) {
    const [answered] = yield* Effect.all([answers, Effect.sleep(tick)], {
      concurrency: "unbounded",
    });
    missed = answered || contact.heard ? 0 : missed + 1;
    contact.heard = false;
    if (missed < REACH_CHECKS) continue;
    // The last miss may be a whole tick old, or a laptop's sleep.
    const back = yield* answers;
    if (!back && !contact.heard) {
      return yield* stop(
        EXIT.failed,
        `error: could not reach the node for ${Duration.format(window)}; stopped forwarding`,
      );
    }
    missed = 0;
  }
});

/** Why the node would not open a connection. */
type Refused =
  | { readonly _tag: "problem"; readonly problem: Readonly<Record<string, unknown>> }
  | { readonly _tag: "unreachable"; readonly message: string };

const decodeProblem = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.StructWithRest(Schema.Struct({ title: Schema.String }), [
      Schema.Record(Schema.String, Schema.Unknown),
    ]),
  ),
);

/** A refusal's problem, from the body the node answered the upgrade with. */
const problemOf = (status: number, body: ReadonlyArray<Buffer>): Refused => {
  const text = Buffer.concat(body).toString("utf8");
  const problem = Option.getOrElse(decodeProblem(text), () => ({ title: `HTTP ${status}` }));
  return { _tag: "problem", problem: { ...problem, status } };
};

/**
 * Opens one WebSocket to `remote`, paused until its reader attaches so no frame the node sends
 * at once is lost.
 */
const dial = (target: Target, remote: number, handshake: Duration.Input) =>
  Effect.callback<Ws.WebSocket, Refused>((resume) => {
    const url = new URL(pathOf(target, remote), target.connection.server);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new Ws.WebSocket(url, {
      headers: headersOf(target.connection),
      followRedirects: false,
      perMessageDeflate: false,
      handshakeTimeout: Duration.toMillis(Duration.fromInputUnsafe(handshake)),
      ...UNBOUNDED_PONGS,
    });
    let settled = false;
    const settle = (effect: Effect.Effect<Ws.WebSocket, Refused>) => {
      if (settled) return;
      settled = true;
      resume(effect);
    };
    ws.once("open", () => {
      ws.pause();
      settle(Effect.succeed(ws));
    });
    ws.once("unexpected-response", (request, response) => {
      const body: Array<Buffer> = [];
      let size = 0;
      const done = () => {
        settle(Effect.fail(problemOf(response.statusCode ?? 0, body)));
        request.destroy();
      };
      response.on("data", (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size <= PROBLEM_BYTES) body.push(chunk);
      });
      response.once("end", done);
      response.once("error", done);
    });
    ws.on("error", (error) => settle(Effect.fail({ _tag: "unreachable", message: error.message })));
    return Effect.sync(() => ws.terminate());
  });

/**
 * Sends a frame, waiting for it to flush only past `UNSENT_BYTES` queued. Fails on a socket that is
 * no longer open, where `ws` would report the failure only later.
 */
export const sendOn = (ws: Ws.WebSocket) => (frame: Uint8Array | string) =>
  Effect.callback<void, Socket.SocketError>((resume) => {
    if (ws.readyState !== Ws.WebSocket.OPEN) {
      return resume(
        Effect.fail(
          Socket.SocketError.make({
            reason: Socket.SocketWriteError.make({
              cause: new Error(
                `the WebSocket is ${ws.readyState === Ws.WebSocket.CLOSING ? "closing" : "closed"}`,
              ),
            }),
          }),
        ),
      );
    }
    let settled = false;
    ws.send(frame, (cause) => {
      if (settled) return;
      settled = true;
      resume(
        cause === undefined || cause === null
          ? Effect.void
          : Effect.fail(
              Socket.SocketError.make({ reason: Socket.SocketWriteError.make({ cause }) }),
            ),
      );
    });
    if (!settled && ws.bufferedAmount <= UNSENT_BYTES) {
      settled = true;
      resume(Effect.void);
    }
  });

/**
 * What the command says when a connection ends, `undefined` for nothing; fatal ones stop it. A local
 * program that ended its own side badly knows why, so it hears nothing.
 */
const endingOf = (end: Forward.PipeEnded, listen: string, remote: number) => {
  if (end.side === "tcp") return undefined;
  if (end.reason === SILENT) {
    return {
      fatal: false,
      line: `the node went silent, so its connection was ended; still listening on ${listen}`,
    };
  }
  if (end.code === Forward.ENDINGS.forbidden.code) {
    return {
      fatal: true,
      line:
        end.reason === Forward.ENDINGS.expired.reason
          ? "error: your credential expired; sign in again or use another token"
          : "error: you may no longer forward this server's ports, or it was deleted",
    };
  }
  if (end.code === Forward.ENDINGS.stopped.code) {
    return {
      fatal: false,
      line: `the server stopped or restarted, which ended its connections; still listening on ${listen}`,
    };
  }
  if (end.code === Forward.ENDINGS.undeclared.code) {
    return {
      fatal: false,
      line: `port ${remote} is no longer a TCP port of the server, which ended its connections; still listening on ${listen}`,
    };
  }
  if (end.code === Forward.ENDINGS.moved.code) {
    return {
      fatal: false,
      line: `the server's address changed, which ended its connections; still listening on ${listen}`,
    };
  }
  if (end.code === Forward.ENDINGS.broken.code) {
    return {
      fatal: false,
      line: `the connection failed on the server's side; still listening on ${listen}`,
    };
  }
  if (end.code === Forward.ENDINGS.overflow.code) {
    return {
      fatal: false,
      line: `the node was too busy and ended a connection; connecting again works; still listening on ${listen}`,
    };
  }
  if (end.code === undefined || end.code === 1001 || end.code === 1006) {
    return { fatal: false, line: `lost the connection to the node; still listening on ${listen}` };
  }
  return {
    fatal: false,
    line: `the node ended a connection (${end.code}${end.reason === undefined || end.reason === "" ? "" : ` ${end.reason}`}); still listening on ${listen}`,
  };
};

/**
 * Fails once `ws` has heard nothing for `Silence` while reading, so a node that vanished without a
 * word, as behind a dropped NAT entry, does not hold its connection open forever. Pings the node on
 * each tick, which the node counts as a sign of life: they go out even while reading is paused.
 */
const silence = Effect.fn("Forward.silence")(function* (ws: Ws.WebSocket) {
  const window = yield* Silence;
  const tick = Duration.divideUnsafe(Duration.fromInputUnsafe(window), QUIET_TICKS);
  const heard = { now: false };
  const hear = () => {
    heard.now = true;
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => ws.on("message", hear).on("ping", hear).on("pong", hear)),
    () => Effect.sync(() => ws.off("message", hear).off("ping", hear).off("pong", hear)),
  );
  let quiet = 0;
  for (;;) {
    yield* Effect.sleep(tick);
    if (ws.readyState === Ws.WebSocket.OPEN) ws.ping();
    // A paused socket reads nothing, pings included: a slow local program is not a silent node.
    quiet = heard.now || ws.isPaused ? 0 : quiet + 1;
    heard.now = false;
    if (quiet >= QUIET_TICKS) return yield* Forward.PipeEnded.make({ side: "ws", reason: SILENT });
  }
});

const run = Effect.fn("Forward.run")(function* (unit: Ids.UnitId, given: ReadonlyArray<Pair>) {
  const locals = Arr.map(given, (pair) => pair.local);
  if (Arr.dedupe(locals).length !== locals.length) {
    return yield* usage("each local port may be given once");
  }
  const connection = yield* Credentials.resolve;
  const target: Target = { connection, unit, session: yield* Ids.unprefixed() };
  for (const pair of given) yield* Calls.call(preflight(target, pair.remote));

  const contact: Contact = { heard: false };
  const hear = () => {
    contact.heard = true;
  };
  const fatal = yield* Deferred.make<never, CliExit>();
  const lastSaid = yield* Ref.make<string | undefined>(undefined);
  /** Says `lines` unless they were the last thing said, so a page's many connections say it once. */
  const say = (...lines: ReadonlyArray<string>) =>
    Effect.flatMap(Ref.getAndSet(lastSaid, Arr.join(lines, "\n")), (last) =>
      last === Arr.join(lines, "\n")
        ? Effect.void
        : Effect.forEach(lines, (line) => Render.err(line), { concurrency: 1, discard: true }),
    );

  const refused = Effect.fn("Forward.refused")(function* (why: Refused, listen: string) {
    if (why._tag === "unreachable") {
      return yield* say(`cannot reach the node (${why.message}); still listening on ${listen}`);
    }
    const refusal = yield* Calls.refusalOf(why.problem, {});
    if (refusal.code === EXIT.denied) {
      for (const line of refusal.lines) yield* Render.err(line);
      return yield* Deferred.fail(fatal, CliExit.make({ code: refusal.code }));
    }
    yield* say(...refusal.lines, `  still listening on ${listen}`);
  });

  const carry = Effect.fn("Forward.carry")(function* (pair: Pair, local: Socket.Socket) {
    const listen = `${HOST}:${pair.local}`;
    /** The socket server gives each handler its `net.Socket`, though its type does not say so. */
    const conn = yield* Effect.serviceOption(NodeSocket.NetSocket);
    const reader = yield* local.reader;
    const scope = yield* Effect.scope;
    const writes = yield* Scope.fork(scope);
    const writer = yield* Scope.provide(local.writer, writes);
    /**
     * Only both FINs end a connection cleanly. Any other end resets the local program's
     * connection, so it never takes a cut stream for a whole one, and nothing waits on its reads.
     */
    const finished = { clean: false };
    const reset = Option.isNone(conn) ? Effect.void : Forward.resetOf(conn.value);
    yield* Effect.addFinalizer(() => (finished.clean ? Effect.void : reset));
    const handshake = yield* Handshake;
    const opened = yield* Effect.result(dial(target, pair.remote, handshake));
    if (opened._tag === "Failure") return yield* refused(opened.failure, listen);
    const ws = opened.success;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => (finished.clean ? ws.close(1000) : ws.terminate())),
    );
    hear();
    ws.on("message", hear).on("ping", hear).on("pong", hear);
    const closed = yield* Deferred.make<Forward.PipeEnded>();
    ws.once("close", (code, reason) =>
      Deferred.doneUnsafe(
        closed,
        Exit.succeed(Forward.PipeEnded.make({ side: "ws", code, reason: reason.toString() })),
      ),
    );
    const remote = yield* Socket.fromWebSocket(Effect.succeed(ws), { disableReconnects: true });
    const remoteReader = yield* remote.reader;
    yield* Ref.set(lastSaid, undefined);
    const ended = yield* Forward.relay({
      tcp: {
        pull: reader.pull,
        write: (chunk) => writer.write(chunk),
        // Counts as sent once the program's kernel took the last bytes and the FIN, so a program
        // stalled on them is reset by Ctrl-C, not waited for.
        end: Effect.andThen(
          Scope.close(writes, Exit.void),
          Option.isNone(conn) ? Effect.void : Forward.flushedOf(conn.value, cutShort),
        ),
      },
      ws: { pull: remoteReader.pull, send: sendOn(ws) },
    }).pipe(Effect.raceFirst(silence(ws)), Effect.result);
    finished.clean = ended._tag === "Success";
    if (ended._tag === "Success") return;
    yield* reset;
    // A send that fails on a closing socket can beat the close that says why, so wait for it.
    const failure = ended.failure;
    const unexplained =
      failure.side === "ws" && failure.code === undefined && failure.reason !== SILENT;
    const late = unexplained
      ? yield* Effect.timeoutOption(Deferred.await(closed), CLOSE_GRACE)
      : Option.none();
    const why = Option.getOrElse(late, () => failure);
    const ending = endingOf(why, listen, pair.remote);
    if (ending === undefined) return;
    if (!ending.fatal) return yield* say(ending.line);
    yield* Render.err(ending.line);
    yield* Deferred.fail(fatal, CliExit.make({ code: EXIT.denied }));
  });

  // Before the first program can connect.
  const hungUp = yield* hangUp;
  const servers = yield* Effect.forEach(
    given,
    (pair) =>
      NodeSocketServer.make({ host: HOST, port: pair.local, allowHalfOpen: true }).pipe(
        Effect.map((server) => ({ pair, server })),
        Effect.catchTags({
          SocketServerError: (error) => {
            const cause = error.reason.cause;
            const code = cause instanceof Error && "code" in cause ? String(cause.code) : "error";
            return stop(
              EXIT.failed,
              code === "EADDRINUSE"
                ? `error: ${HOST}:${pair.local} is already in use; give another local port, as in ${pair.local === 65535 ? pair.local - 1 : pair.local + 1}:${pair.remote}`
                : `error: cannot listen on ${HOST}:${pair.local} (${code})`,
            );
          },
        }),
      ),
    { concurrency: 1 },
  );
  for (const { pair } of servers) {
    yield* Render.err(`forwarding ${HOST}:${pair.local} to ${unit} port ${pair.remote}`);
  }
  yield* Render.err("press Ctrl-C to stop");
  yield* endsOnInterrupt;
  yield* Effect.raceFirst(
    Effect.forEach(
      servers,
      ({ pair, server }) =>
        server.run((local) => Effect.scoped(carry(pair, local)).pipe(Effect.ignore)),
      { concurrency: "unbounded", discard: true },
    ),
    Effect.raceFirst(
      Effect.raceFirst(Deferred.await(fatal), reach(contact)),
      Deferred.await(hungUp),
    ),
  );
  // Only a hang-up ends the race without failing.
  return yield* Effect.interrupt;
});

/**
 * Listens for SIGHUP, as when the terminal closes, and gives what it completes. The runtime handles SIGINT and SIGTERM only; on a
 * SIGHUP the process would die at once and the kernel would close each program's connection with a
 * FIN, so a cut download would look whole. Listening also keeps the process alive to reset them.
 */
const hangUp = Effect.gen(function* () {
  const hungUp = yield* Deferred.make<void>();
  const onHangUp = () => Deferred.doneUnsafe(hungUp, Exit.void);
  yield* Effect.acquireRelease(
    Effect.sync(() => process.once("SIGHUP", onHangUp)),
    () => Effect.sync(() => process.off("SIGHUP", onHangUp)),
  );
  return hungUp;
});

export const unitForward = Command.make(
  "forward",
  { unit: Args.unit, ports: pairs },
  ({ unit, ports }) => Effect.scoped(run(unit, ports)),
).pipe(
  Command.withDescription(
    "Forward a local TCP port on 127.0.0.1 to a running server through the node. Requires Network write on the server. HTTP headers pass through unchanged. Browser apps may require the local URL to match their configured origin. Press Ctrl-C to stop. Exits if the node stays unreachable for 30 seconds",
  ),
);
