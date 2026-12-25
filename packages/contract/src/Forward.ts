/**
 * Each direction starts with windowBytes of credit. A binary frame spends its byte length
 * or minFrameCharge, whichever is larger, to bound the number of queued frames too.
 * After writing to TCP, {"credit":N} returns that credit, even after sending {"type":"eof"}.
 * EOF half-closes TCP. Both directions must finish before the WebSocket closes normally.
 */
import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Socket from "effect/socket/Socket";

export const FORWARD_BOUNDS = {
  perUnit: 32,
  perPerson: 64,
  perNode: 128,
  windowBytes: 256 * 1024,
  minFrameCharge: 256,
  frameBytes: 16 * 1024,
} as const;

export const forwardPath = (unitId: string, containerPort: number) =>
  `/v1/units/${unitId}/ports/${containerPort}/forward`;

export const ForwardPort = Schema.String.check(Schema.isPattern(/^[0-9]{1,5}$/u))
  .pipe(
    Schema.decodeTo(Schema.FiniteFromString),
    Schema.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  )
  .annotate({ identifier: "ForwardPort" });

export const ForwardSession = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/u),
).annotate({ identifier: "ForwardSession" });

export const EOF = '{"type":"eof"}';

export const credit = (bytes: number) => `{"credit":${bytes}}`;

export const creditOf = (text: string) => {
  const match = /^\{"credit":([1-9][0-9]{0,5})\}$/u.exec(text);
  return match === null ? undefined : Number(match[1]);
};

export const ENDINGS = {
  forbidden: { code: 1008, reason: "forbidden" },
  expired: { code: 1008, reason: "expired" },
  stopped: { code: 4000, reason: "stopped" },
  undeclared: { code: 4001, reason: "undeclared" },
  moved: { code: 4002, reason: "moved" },
  broken: { code: 1011, reason: "broken" },
  overflow: { code: 1013, reason: "overflow" },
} as const;
export type Ending = keyof typeof ENDINGS;

type Chunk = Uint8Array | string;

export interface Ends {
  readonly tcp: {
    readonly pull: Effect.Effect<Arr.NonEmptyReadonlyArray<Chunk>, Socket.SocketError>;
    readonly write: (chunk: Uint8Array) => Effect.Effect<void, Socket.SocketError>;
    readonly end: Effect.Effect<void, Socket.SocketError>;
  };
  readonly ws: {
    readonly pull: Effect.Effect<Arr.NonEmptyReadonlyArray<Chunk>, Socket.SocketError>;
    readonly send: (frame: Chunk) => Effect.Effect<void, Socket.SocketError>;
  };
}

export class PipeEnded extends Schema.TaggedError<PipeEnded>()("PipeEnded", {
  side: Schema.Literals(["tcp", "ws"]),
  code: Schema.optionalKey(Schema.Int),
  reason: Schema.optionalKey(Schema.String),
  protocol: Schema.optionalKey(Schema.Boolean),
}) {}

/** Structural subset of a Node net.Socket so `@alloco/contract` stays runtime-agnostic. */
export interface Flushing {
  readonly writableFinished: boolean;
  readonly destroyed: boolean;
  readonly errored: unknown;
  once(event: "finish" | "close", listener: () => void): unknown;
  off(event: "finish" | "close", listener: () => void): unknown;
}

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

export interface Resetting extends Flushing {
  readonly writableEnded: boolean;
  readonly writableLength: number;
  resetAndDestroy(): unknown;
}

/**
 * Node `resetAndDestroy()` fails with EINVAL and leaves the socket open if called while FIN is
 * still flushing. Wait for the empty FIN flush first before resetting.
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

const encoder = new TextEncoder();
const { windowBytes, frameBytes, minFrameCharge } = FORWARD_BOUNDS;
const charge = (size: number) => Math.max(size, minFrameCharge);

export const relay = Effect.fn("Forward.relay")(function* (ends: Ends) {
  const protocol = PipeEnded.make({ side: "ws", protocol: true });
  const send = (frame: Chunk) =>
    Effect.mapError(ends.ws.send(frame), (error) => ended("ws", error));
  const pending = yield* Queue.bounded<Uint8Array | null>(windowBytes / minFrameCharge + 1);
  const writable = yield* Latch.make(true);
  let available: number = windowBytes;
  let remaining: number = windowBytes;
  let receivedFin = false;
  let sentFin = false;

  const pull = Effect.catch(ends.ws.pull, (error) =>
    receivedFin && sentFin && isFin(error) ? Effect.never : Effect.fail(ended("ws", error)),
  );

  const accept = (frame: Chunk) => {
    if (typeof frame === "string" && frame !== EOF) {
      const bytes = creditOf(frame);
      if (bytes === undefined || available + bytes > windowBytes) return false;
      available += bytes;
      if (available >= minFrameCharge) writable.openUnsafe();
      return true;
    }
    if (receivedFin) return false;
    if (typeof frame === "string") {
      receivedFin = true;
      return Queue.offerUnsafe(pending, null);
    }
    if (frame.byteLength === 0 || frame.byteLength > frameBytes) return false;
    remaining -= charge(frame.byteLength);
    return remaining >= 0 && Queue.offerUnsafe(pending, frame);
  };

  const receive = Effect.gen(function* () {
    for (;;) {
      for (const frame of yield* pull) {
        if (!accept(frame)) return yield* protocol;
      }
    }
  });

  const inbound = Effect.gen(function* () {
    let written = 0;
    for (;;) {
      const frame = yield* Queue.take(pending);
      if (frame === null)
        return yield* Effect.mapError(ends.tcp.end, (error) => ended("tcp", error));
      yield* Effect.mapError(ends.tcp.write(frame), (error) => ended("tcp", error));
      written += charge(frame.byteLength);
      if (written >= windowBytes / 2 && !receivedFin) {
        remaining += written;
        yield* send(credit(written));
        written = 0;
      }
    }
  });

  const outbound = Effect.gen(function* () {
    for (;;) {
      yield* writable.await;
      const read = yield* Effect.result(ends.tcp.pull);
      if (read._tag === "Failure") {
        if (!isFin(read.failure)) return yield* ended("tcp", read.failure);
        sentFin = true;
        return yield* send(EOF);
      }
      for (const chunk of read.success) {
        const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
        for (let at = 0; at < bytes.byteLength;) {
          yield* writable.await;
          const size = Math.min(available, frameBytes, bytes.byteLength - at);
          available -= charge(size);
          if (available < minFrameCharge) writable.closeUnsafe();
          yield* send(bytes.subarray(at, at + size));
          at += size;
        }
      }
    }
  });

  yield* Effect.raceFirst(
    receive,
    Effect.all([inbound, outbound], { concurrency: "unbounded", discard: true }),
  );
});
