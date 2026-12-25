import { freePort } from "@alloco/core/http/TestPorts.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

import * as WebSocketTransport from "./WebSocketTransport.ts";

const connect = Effect.fn("WebSocketTransportTest.connect")(function* (
  run: (socket: Socket.Socket) => Effect.Effect<void, Socket.SocketError, Scope.Scope>,
) {
  const port = yield* freePort;
  const handle = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const socket = yield* WebSocketTransport.upgrade(request);
    yield* run(socket).pipe(Effect.ignore);
    return HttpServerResponse.empty();
  });
  yield* Layer.build(
    HttpServer.serve(Effect.interruptible(handle)).pipe(
      Layer.provide(WebSocketTransport.layer(port)),
    ),
  );
  const ws = yield* Effect.acquireRelease(
    Effect.sync(() => new WebSocket(`ws://127.0.0.1:${port}/`)),
    (peer) => Effect.sync(() => peer.terminate()),
  );
  const client = yield* Socket.fromWebSocket(Effect.succeed(ws), { disableReconnects: true });
  const reader = yield* client.reader;
  return { ws, pull: reader.pull };
});

describe("WebSocket transport", () => {
  it.live("echoes a full-size frame and rejects a larger message", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { ws, pull } = yield* connect((socket) =>
          Effect.gen(function* () {
            const reader = yield* socket.reader;
            const writer = yield* socket.writer;
            for (;;) yield* Effect.flatMap(reader.pull, writer.writeAll);
          }),
        );
        const full = "x".repeat(WebSocketTransport.MAX_INBOUND_BYTES);
        ws.send(full);
        const echoed = yield* pull;
        assert.deepStrictEqual(echoed, [full]);
        ws.send(full + "x");
        const closed = yield* Effect.flip(pull);
        assert.strictEqual(closed.reason._tag === "SocketCloseError" && closed.reason.code, 1009);
      }),
    ),
  );

  it.live("closes when the reader falls behind the inbound limit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const { ws, pull } = yield* connect((socket) =>
          Effect.gen(function* () {
            yield* socket.reader;
            yield* Deferred.await(release);
          }),
        );
        const frame = new Uint8Array(WebSocketTransport.MAX_INBOUND_BYTES);
        for (let n = 0; n < 65; n++) ws.send(frame);
        const closed = yield* Effect.flip(pull);
        yield* Deferred.succeed(release, undefined);
        assert.strictEqual(closed.reason._tag === "SocketCloseError" && closed.reason.code, 1008);
      }),
    ),
  );

  it.live("cuts off a client that stops reading", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const closed = yield* Deferred.make<void>();
        const { ws } = yield* connect((socket) =>
          Effect.gen(function* () {
            const reader = yield* socket.reader;
            const writer = yield* socket.writer;
            yield* reader.pull;
            const frame = new Uint8Array(WebSocketTransport.MAX_INBOUND_BYTES);
            for (let n = 0; n < 1024; n++) yield* writer.write(frame);
            yield* Effect.orDie(Effect.flip(reader.pull));
            yield* Deferred.succeed(closed, undefined);
          }),
        );
        ws.pause();
        ws.send("start");
        yield* Deferred.await(closed);
      }),
    ),
  );
});
