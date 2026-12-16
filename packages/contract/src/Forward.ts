/**
 * Wire for `GET /v1/units/:unitId/ports/:containerPort/forward`: one WebSocket per TCP connection to
 * a declared TCP port of a running unit, reached from the node at the unit's own address.
 *
 * Every refusal is a problem answered before the upgrade, so a plain `GET` that would be admitted
 * answers `426` without touching the unit. Once upgraded, binary frames carry the bytes each way and
 * a text `{"type":"eof"}` says that side sent all it will (TCP's FIN); the socket closes once both
 * did, or with one of `ENDINGS` when the node ends it. `relay` carries one connection, the same on
 * the node and in the CLI: each side reads only once the other took what it read, so neither
 * buffers more than its sockets do.
 */
import type * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Socket from "effect/socket/Socket";

export const FORWARD_BOUNDS = {
  perUnit: 32,
  perPerson: 64,
  perNode: 128,
  /** The node takes frames of at most this many bytes (`WebSocketTransport.MAX_INBOUND_BYTES`). */
  frameBytes: 16 * 1024,
} as const;

export const forwardPath = (unitId: string, containerPort: number) =>
  `/v1/units/${unitId}/ports/${containerPort}/forward`;

/**
 * A port as the path and the CLI write it: decimal digits only, as `Number` would also take `0x50`,
 * `1e2`, `80.0` and ` 80`.
 */
export const ForwardPort = Schema.String.check(Schema.isPattern(/^[0-9]{1,5}$/u))
  .pipe(
    Schema.decodeTo(Schema.FiniteFromString),
    Schema.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  )
  .annotate({ identifier: "ForwardPort" });

/**
 * Names one run of a client, so history files one entry for it and not one per connection.
 */
export const ForwardSession = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/u),
).annotate({ identifier: "ForwardSession" });

/** The one text frame either side sends: it sent all it will. */
export const EOF = '{"type":"eof"}';

/** Close reasons the node ends a forwarded connection with, beside a normal `1000`. */
export const ENDINGS = {
  /** The caller lost the right, or the server was deleted. */
  forbidden: { code: 1008, reason: "forbidden" },
  /** The caller's credential ran out. */
  expired: { code: 1008, reason: "expired" },
  /** The server stopped or began to restart. */
  stopped: { code: 4000, reason: "stopped" },
  /** The port is no longer one of the server's TCP ports. */
  undeclared: { code: 4001, reason: "undeclared" },
  /** The server's address changed. */
  moved: { code: 4002, reason: "moved" },
  /** The server's side of the connection failed. */
  broken: { code: 1011, reason: "broken" },
  /** The node fell behind on its own events; connecting again works. */
  overflow: { code: 1013, reason: "overflow" },
} as const;
export type Ending = keyof typeof ENDINGS;

type Chunk = Uint8Array | string;

export interface Ends {
  readonly tcp: {
    readonly pull: Effect.Effect<Arr.NonEmptyReadonlyArray<Chunk>, Socket.SocketError>;
    /** Resolves once the socket took `chunk` without going past its buffer. */
    readonly write: (chunk: Uint8Array) => Effect.Effect<void, Socket.SocketError>;
    /** Sends FIN, and may wait until it and the bytes before it left; reading goes on. */
    readonly end: Effect.Effect<void, Socket.SocketError>;
  };
  readonly ws: {
    readonly pull: Effect.Effect<Arr.NonEmptyReadonlyArray<Chunk>, Socket.SocketError>;
    /** Resolves once the frame is sent or queued under the socket's bound. */
    readonly send: (frame: Chunk) => Effect.Effect<void, Socket.SocketError>;
  };
}

/** Why a connection ended before both sides sent all they had. */
export class PipeEnded extends Schema.TaggedError<PipeEnded>()("PipeEnded", {
  side: Schema.Literals(["tcp", "ws"]),
  /** The WebSocket's close code and reason, when it closed. */
  code: Schema.optionalKey(Schema.Int),
  reason: Schema.optionalKey(Schema.String),
  /** A text frame other than `EOF`, or data after it. */
  protocol: Schema.optionalKey(Schema.Boolean),
}) {}

/** What `flushedOf` reads of a Node socket, so the contract needs no Node types. */
export interface Flushing {
  readonly writableFinished: boolean;
  readonly destroyed: boolean;
  readonly errored: unknown;
  once(event: "finish" | "close", listener: () => void): unknown;
  off(event: "finish" | "close", listener: () => void): unknown;
}

/**
 * Resolves once `socket`'s kernel took every byte written and the FIN, after its writer ended; fails
 * with `cut` when it closes first. A peer that stops reading holds it, as it holds a write.
 */
export const flushedOf = <E>(socket: Flushing, cut: (cause: unknown) => E) =>
  Effect.callback<void, E>((resume) => {
    if (socket.writableFinished) return resume(Effect.void);
    if (socket.destroyed) return resume(Effect.fail(cut(socket.errored)));
    const onFinish = () => {
      cleanup();
      resume(Effect.void);
    };
    const onClose = () => {
      cleanup();
      resume(Effect.fail(cut(socket.errored)));
    };
    const cleanup = () => {
      socket.off("finish", onFinish);
      socket.off("close", onClose);
    };
    socket.once("finish", onFinish);
    socket.once("close", onClose);
    return Effect.sync(cleanup);
  });

/** What `resetOf` needs of a Node socket. */
export interface Resetting extends Flushing {
  readonly writableEnded: boolean;
  readonly writableLength: number;
  resetAndDestroy(): unknown;
}

/**
 * Resets `socket`'s connection. While its FIN is on the way `resetAndDestroy` fails with EINVAL and
 * never closes the socket, so the FIN goes first: nothing is left to write then, so it goes at once.
 */
export const resetOf = (socket: Resetting) =>
  Effect.suspend(() => {
    const finning = socket.writableEnded && !socket.writableFinished && socket.writableLength === 0;
    return Effect.andThen(
      finning ? Effect.ignore(flushedOf(socket, () => "cut" as const)) : Effect.void,
      Effect.sync(() => {
        if (!socket.destroyed) socket.resetAndDestroy();
      }),
    );
  });

/** A TCP read that ended with the peer's FIN or a clean close. */
const isFin = (error: Socket.SocketError) =>
  error.reason._tag === "SocketCloseError" && error.reason.code === 1000;

const ended = (side: "tcp" | "ws", error: Socket.SocketError) =>
  error.reason._tag === "SocketCloseError"
    ? PipeEnded.make({
        side,
        code: error.reason.code,
        ...(error.reason.closeReason === undefined ? {} : { reason: error.reason.closeReason }),
      })
    : PipeEnded.make({ side });

const pieces = (chunk: Uint8Array) => {
  const size = FORWARD_BOUNDS.frameBytes;
  if (chunk.byteLength <= size) return [chunk];
  const out: Array<Uint8Array> = [];
  for (let at = 0; at < chunk.byteLength; at += size) out.push(chunk.subarray(at, at + size));
  return out;
};

const encoder = new TextEncoder();

/**
 * Pumps both ways until both sides sent `EOF`, then succeeds; fails with `PipeEnded` once either
 * socket fails or the WebSocket closes first.
 */
export const relay = Effect.fn("Forward.relay")(function* (ends: Ends) {
  const finished = yield* Deferred.make<void>();
  const eofs = yield* Ref.make(0);
  const sawEof = Effect.flatMap(
    Ref.updateAndGet(eofs, (seen) => seen + 1),
    (seen) => (seen === 2 ? Deferred.succeed(finished, undefined) : Effect.void),
  );
  const protocol = PipeEnded.make({ side: "ws", protocol: true });

  /** WebSocket to TCP: keeps reading after `EOF`, to see the close. */
  const inbound = Effect.gen(function* () {
    let done = false;
    for (;;) {
      const frames = yield* Effect.mapError(ends.ws.pull, (error) => ended("ws", error));
      for (const frame of frames) {
        if (done) return yield* protocol;
        if (typeof frame === "string") {
          if (frame !== EOF) return yield* protocol;
          done = true;
          yield* Effect.mapError(ends.tcp.end, (error) => ended("tcp", error));
          yield* sawEof;
        } else {
          yield* Effect.mapError(ends.tcp.write(frame), (error) => ended("tcp", error));
        }
      }
    }
  });

  /** TCP to WebSocket: ends with `EOF` at the peer's FIN. */
  const outbound = Effect.gen(function* () {
    for (;;) {
      const read = yield* Effect.result(ends.tcp.pull);
      if (read._tag === "Failure") {
        if (!isFin(read.failure)) return yield* ended("tcp", read.failure);
        yield* Effect.mapError(ends.ws.send(EOF), (error) => ended("ws", error));
        yield* sawEof;
        return yield* Effect.never;
      }
      for (const chunk of read.success) {
        const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
        for (const piece of pieces(bytes)) {
          yield* Effect.mapError(ends.ws.send(piece), (error) => ended("ws", error));
        }
      }
    }
  });

  yield* Effect.raceFirst(Deferred.await(finished), Effect.raceFirst(inbound, outbound));
});
