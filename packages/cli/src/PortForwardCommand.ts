import { Forward, Ids, SESSION_COOKIE } from "@alloco/contract";
import * as BunCrypto from "@effect/platform-bun/BunCrypto";
import * as BunHttpClient from "@effect/platform-bun/BunHttpClient";
import * as BunSocket from "@effect/platform-bun/BunSocket";
import * as BunSocketServer from "@effect/platform-bun/BunSocketServer";
import * as Arr from "effect/Array";
import { Argument, CliError, Command } from "effect/cli";
import * as Context from "effect/Context";
import { SecureRandom } from "effect/crypto";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Base64 } from "effect/encoding";
import * as Exit from "effect/Exit";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { CliExit, EXIT, endsOnInterrupt, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Credentials from "./CredentialStore.ts";

const HOST = "127.0.0.1";

const PROBLEM_BYTES = 64 * 1024;

/** How long an upgrade may take before the node counts as unreachable. */
export const Handshake = Context.Reference<Duration.Input>("alloco/cli/Handshake", {
  defaultValue: () => "10 seconds",
});

export const Silence = Context.Reference<Duration.Input>("alloco/cli/Silence", {
  defaultValue: () => "90 seconds",
});

/** How long the node may stay out of reach before the command gives up. */
export const Unreachable = Context.Reference<Duration.Input>("alloco/cli/Unreachable", {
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
 * Fails once the node stayed out of reach for `Unreachable`. Asks `live`, which a node answers
 * while a restart settles, and takes only its own answer: a gateway or a captive portal may reply.
 */
const reach = Effect.fnUntraced(function* (contact: Contact) {
  const api = yield* Client.connect;
  const limit = yield* Unreachable;
  const window = Duration.fromInputUnsafe(limit);
  const tick = Duration.divideUnsafe(window, REACH_CHECKS);
  // Asked every tick for as long as the forward runs: untraced, so it sends the node no trace
  // context, or every check would join one endless trace there.
  const answers = api.health.live().pipe(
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

// Bun exposes the HTTP status in ErrorEvent.message but hides the upgrade response body.
const explain = Effect.fn("Forward.explain")(function* (
  target: Target,
  port: number,
  error: Socket.SocketError,
  timeout: Duration.Input,
) {
  const reason = error.reason;
  const message =
    reason._tag === "SocketOpenError" && reason.kind === "Timeout"
      ? "Opening handshake has timed out"
      : reason._tag === "SocketOpenError" && reason.cause instanceof ErrorEvent
        ? reason.cause.message
        : reason.message;
  const match = /Expected 101 status code: (\d{3})$/u.exec(message);
  if (match === null) return { _tag: "unreachable", message } as const;
  const status = Number(match[1]);
  const details = yield* Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const random = yield* SecureRandom.SecureRandom;
    const key = yield* random.randomBytes(16);
    const url = new URL(pathOf(target, port), target.connection.server);
    // Effect rejects Upgrade in request.headers. Bun fetch accepts it in RequestInit.
    const response = yield* HttpClient.withScope(client)
      .get(url, {
        headers: headersOf(target.connection),
      })
      .pipe(
        Effect.provideService(BunHttpClient.RequestInit, {
          redirect: "manual",
          headers: {
            connection: "Upgrade",
            upgrade: "websocket",
            "sec-websocket-version": "13",
            "sec-websocket-key": Base64.encode(key),
          },
        }),
      );
    if (response.status !== status) return Option.none();
    let size = 0;
    const text = yield* response.stream.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.byteLength;
        return size <= PROBLEM_BYTES;
      }),
      Stream.decodeText,
      Stream.mkString,
    );
    return decodeProblem(text);
  }).pipe(Effect.scoped, Effect.timeout(timeout), Effect.orElseSucceed(Option.none));
  const problem = Option.getOrElse(details, () => ({ title: "WebSocket upgrade failed" }));
  return { _tag: "problem", problem: { ...problem, status } } as const;
});

const dial = Effect.fn("Forward.dial")(function* (
  target: Target,
  port: number,
  finished: { readonly clean: boolean },
) {
  const url = new URL(pathOf(target, port), target.connection.server);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const closed = yield* Deferred.make<Forward.PipeEnded>();
  const ws = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        new WebSocket(url.href, {
          headers: headersOf(target.connection),
          perMessageDeflate: false,
        }),
      catch: (cause): Refused => ({ _tag: "unreachable", message: String(cause) }),
    }),
    (connection) =>
      Effect.sync(() => (finished.clean ? connection.close(1000) : connection.terminate())),
  );
  ws.addEventListener("close", ({ code, reason }) =>
    Deferred.doneUnsafe(closed, Exit.succeed(Forward.PipeEnded.make({ side: "ws", code, reason }))),
  );
  const openTimeout = yield* Handshake;
  const remote = yield* Socket.fromWebSocket(Effect.succeed(ws), {
    disableReconnects: true,
    highWaterMark: 1024 * 1024,
    openTimeout,
  });
  const reader = yield* remote.reader.pipe(
    Effect.catch((error) => Effect.flatMap(explain(target, port, error, openTimeout), Effect.fail)),
  );
  return { ws, reader, closed };
});

export const sendOn = (ws: WebSocket) => (frame: Uint8Array | string) =>
  Effect.try({
    try: () => {
      if (ws.readyState !== WebSocket.OPEN) throw new Error("The WebSocket is not open.");
      ws.send(frame);
    },
    catch: cutShort,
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

const silence = Effect.fnUntraced(function* (ws: WebSocket, contact: Contact) {
  const window = yield* Silence;
  const tick = Duration.divideUnsafe(Duration.fromInputUnsafe(window), QUIET_TICKS);
  let heard = false;
  const hear = () => {
    heard = true;
    contact.heard = true;
  };
  ws.addEventListener("message", hear);
  ws.addEventListener("ping", hear);
  ws.addEventListener("pong", hear);
  let quiet = 0;
  for (;;) {
    yield* Effect.sleep(tick);
    if (ws.readyState === WebSocket.OPEN) ws.ping();
    quiet = heard || ws.isPaused || ws.readyState === WebSocket.CLOSED ? 0 : quiet + 1;
    heard = false;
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
    const conn = yield* Effect.serviceOption(BunSocket.NetSocket);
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
    const opened = yield* Effect.result(dial(target, pair.remote, finished));
    if (opened._tag === "Failure") return yield* refused(opened.failure, listen);
    const { ws, reader: remoteReader, closed } = opened.success;
    contact.heard = true;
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
    }).pipe(Effect.raceFirst(silence(ws, contact)), Effect.result);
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
      BunSocketServer.make({ host: HOST, port: pair.local, allowHalfOpen: true }).pipe(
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
  Command.provide(BunCrypto.layerSecureRandom),
  Command.withDescription(
    "Forward a local TCP port on 127.0.0.1 to a running server through the node. Requires network.forward on the server. HTTP headers pass through unchanged. Browser apps may require the local URL to match their configured origin. Press Ctrl-C to stop. Exits if the node stays unreachable for 30 seconds",
  ),
);
