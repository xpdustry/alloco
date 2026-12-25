import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Socket from "effect/socket/Socket";

import * as Forward from "./Forward.ts";

/** Fails unless `effect` succeeds with `expected`. */
const yields = <A, E, R>(effect: Effect.Effect<A, E, R>, expected: A) =>
  Effect.map(effect, (actual) => assert.deepStrictEqual(actual, expected));

type Chunk = Uint8Array | string;

const fin = Socket.SocketError.make({ reason: Socket.SocketCloseError.make({ code: 1000 }) });

/** Ends fed from queues; a `null` read is the peer's FIN (TCP) or close (WebSocket). */
const ends = Effect.gen(function* () {
  const tcpIn = yield* Queue.unbounded<Chunk | null>();
  const wsIn = yield* Queue.unbounded<Chunk | null>();
  const tcpOut = yield* Queue.unbounded<Chunk>();
  const wsOut = yield* Queue.unbounded<Chunk>();
  const tcpReads = yield* Ref.make(0);
  /** Each WebSocket send waits for one permit, as a slow peer would make it. */
  const sendPermits = yield* Queue.unbounded<void>();
  const pullFrom = (queue: Queue.Queue<Chunk | null>) =>
    Effect.flatMap(Queue.take(queue), (chunk) =>
      chunk === null ? Effect.fail(fin) : Effect.succeed([chunk] as const),
    );
  const pipe: Forward.Ends = {
    tcp: {
      pull: Effect.andThen(
        Ref.update(tcpReads, (n) => n + 1),
        pullFrom(tcpIn),
      ),
      write: (chunk) => Queue.offer(tcpOut, chunk),
      end: Effect.asVoid(Queue.offer(tcpOut, "FIN")),
    },
    ws: {
      pull: pullFrom(wsIn),
      send: (frame) => Effect.andThen(Queue.take(sendPermits), Queue.offer(wsOut, frame)),
    },
  };
  return { pipe, tcpIn, wsIn, tcpOut, wsOut, tcpReads, sendPermits };
});

describe("Forward.relay", () => {
  it.effect("reads the TCP side again only once the WebSocket took the last read", () =>
    Effect.gen(function* () {
      const at = yield* ends;
      const running = yield* Effect.forkChild(Forward.relay(at.pipe));
      yield* Queue.offerAll(at.tcpIn, [new Uint8Array(10), new Uint8Array(10)]);
      yield* Effect.yieldNow;
      // The first read waits on a send the peer has not taken.
      yield* yields(Ref.get(at.tcpReads), 1);
      yield* Queue.offer(at.sendPermits, undefined);
      yield* Queue.take(at.wsOut);
      yield* Effect.yieldNow;
      yield* yields(Ref.get(at.tcpReads), 2);
      yield* Fiber.interrupt(running);
    }),
  );

  it.effect("sends frames of at most the node's frame size", () =>
    Effect.gen(function* () {
      const at = yield* ends;
      yield* Queue.offerAll(at.sendPermits, [undefined, undefined, undefined]);
      const running = yield* Effect.forkChild(Forward.relay(at.pipe));
      const size = Forward.FORWARD_BOUNDS.frameBytes;
      yield* Queue.offer(at.tcpIn, new Uint8Array(2 * size + 1));
      const sizes = [];
      for (let i = 0; i < 3; i++) {
        const frame = yield* Queue.take(at.wsOut);
        sizes.push(typeof frame === "string" ? -1 : frame.byteLength);
      }
      assert.deepStrictEqual(sizes, [size, size, 1]);
      yield* Fiber.interrupt(running);
    }),
  );

  it.effect("waits at the window and processes credit even while a TCP write is blocked", () =>
    Effect.gen(function* () {
      const at = yield* ends;
      const { windowBytes, frameBytes } = Forward.FORWARD_BOUNDS;
      const frames = windowBytes / frameBytes;
      const writing = yield* Deferred.make<void>();
      const running = yield* Effect.forkChild(
        Forward.relay({
          ws: at.pipe.ws,
          tcp: {
            ...at.pipe.tcp,
            write: () => Effect.andThen(Deferred.succeed(writing, undefined), Effect.never),
          },
        }),
      );
      yield* Queue.offer(at.wsIn, new Uint8Array([42]));
      yield* Deferred.await(writing);
      yield* Queue.offerAll(
        at.sendPermits,
        Array.from({ length: frames + 1 }, () => undefined),
      );
      yield* Queue.offerAll(at.tcpIn, [new Uint8Array(windowBytes), new Uint8Array([42])]);
      for (let i = 0; i < frames; i++) yield* Queue.take(at.wsOut);
      yield* Effect.yieldNow;
      yield* yields(Ref.get(at.tcpReads), 1);
      yield* Queue.offerAll(at.wsIn, [
        Forward.EOF,
        Forward.credit(Forward.FORWARD_BOUNDS.minFrameCharge),
      ]);
      yield* yields(Queue.take(at.wsOut), new Uint8Array([42]));
      yield* Fiber.interrupt(running);
    }),
  );

  it.effect("rejects unearned credit and an upload exceeding the unread window", () =>
    Effect.gen(function* () {
      const invalid = yield* ends;
      yield* Queue.offer(invalid.wsIn, Forward.credit(1));
      const extra = yield* Effect.flip(Forward.relay(invalid.pipe));
      assert.strictEqual(extra.protocol, true);

      const at = yield* ends;
      const { windowBytes, frameBytes } = Forward.FORWARD_BOUNDS;
      const chunk = new Uint8Array(frameBytes);
      yield* Queue.offerAll(
        at.wsIn,
        Array.from({ length: windowBytes / frameBytes + 1 }, () => chunk),
      );
      const overflow = yield* Effect.flip(
        Forward.relay({
          ws: at.pipe.ws,
          tcp: { ...at.pipe.tcp, write: () => Effect.never },
        }),
      );
      assert.strictEqual(overflow.protocol, true);
    }),
  );

  it.effect("passes each FIN on as EOF and ends once both sides sent theirs", () =>
    Effect.gen(function* () {
      const at = yield* ends;
      yield* Queue.offerAll(at.sendPermits, [undefined, undefined]);
      const done = yield* Deferred.make<void, Forward.PipeEnded>();
      yield* Effect.forkChild(
        Effect.exit(Forward.relay(at.pipe)).pipe(
          Effect.flatMap((exit) => Deferred.done(done, exit)),
        ),
      );
      yield* Queue.offerAll(at.wsIn, [new Uint8Array([1]), Forward.EOF]);
      yield* yields(Queue.take(at.tcpOut), new Uint8Array([1]));
      yield* yields(Queue.take(at.tcpOut), "FIN");
      // Half-closed: the other way still flows.
      yield* Queue.offerAll(at.tcpIn, [new Uint8Array([2]), null]);
      yield* yields(Queue.take(at.wsOut), new Uint8Array([2]));
      yield* yields(Queue.take(at.wsOut), Forward.EOF);
      yield* Deferred.await(done);
    }),
  );

  it.effect("fails on data after EOF, and on a WebSocket closed first", () =>
    Effect.gen(function* () {
      const after = yield* ends;
      yield* Queue.offerAll(after.wsIn, [Forward.EOF, new Uint8Array([1])]);
      const late = yield* Effect.flip(Forward.relay(after.pipe));
      assert.strictEqual(late.protocol, true);

      const left = yield* ends;
      yield* Queue.offer(left.wsIn, null);
      const gone = yield* Effect.flip(Forward.relay(left.pipe));
      assert.deepStrictEqual({ side: gone.side, code: gone.code }, { side: "ws", code: 1000 });
    }),
  );
});
