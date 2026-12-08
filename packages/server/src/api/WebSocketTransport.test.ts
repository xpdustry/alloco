import * as NodeNet from "node:net";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ws from "ws";

import {
  MAX_INBOUND_BYTES,
  MAX_PENDING_BYTES,
  serverOptions,
  serverOptionsWith,
} from "./WebSocketTransport.ts";

/** A `ws` server with the node's limits on a loopback port, closed when the test ends. */
const serverWith = (options: typeof serverOptions) =>
  Effect.acquireRelease(
    Effect.callback<Ws.WebSocketServer>((resume) => {
      const wss = new Ws.WebSocketServer({ host: "127.0.0.1", port: 0, ...options });
      wss.once("listening", () => resume(Effect.succeed(wss)));
    }),
    (wss) => Effect.callback<void>((resume) => wss.close(() => resume(Effect.void))),
  );

const server = serverWith(serverOptions);

const PING_MS = 40;

/** Opens a raw upgrade on `port` that never reads, so it never answers a ping either. */
const deafPeer = (port: number) => {
  const peer = NodeNet.connect({ host: "127.0.0.1", port });
  peer.write(
    "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
  );
  peer.pause();
  return peer;
};

const portOf = (wss: Ws.WebSocketServer) => {
  const address = wss.address();
  return typeof address === "object" && address !== null ? address.port : 0;
};

interface Flood {
  readonly sentBytes: number;
  readonly maxBuffered: number;
  readonly cutOff: boolean;
}

const KIB = new Uint8Array(1024).fill(0x61);
const CEILING = 64 * 1024 * 1024;

/** Sends without yielding, as a busy console does, until the peer is cut off or 64 MiB went. */
const flood = (ws: Ws.WebSocket): Flood => {
  let sentBytes = 0;
  let maxBuffered = 0;
  while (ws.readyState === Ws.WebSocket.OPEN && sentBytes < CEILING) {
    ws.send(KIB);
    sentBytes += KIB.byteLength;
    maxBuffered = Math.max(maxBuffered, ws.bufferedAmount);
  }
  return { sentBytes, maxBuffered, cutOff: ws.readyState !== Ws.WebSocket.OPEN };
};

describe("websocket transport", () => {
  it.live("cuts off a peer that stops reading before its backlog passes the cap", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const wss = yield* server;
        const flooded = Effect.callback<Flood>((resume) => {
          wss.once("connection", (ws) => resume(Effect.succeed(flood(ws))));
        });
        const peer = NodeNet.connect({ host: "127.0.0.1", port: portOf(wss) });
        yield* Effect.addFinalizer(() => Effect.sync(() => peer.destroy()));
        peer.write(
          "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
        );
        peer.pause();
        const result = yield* flooded;
        assert.isTrue(result.cutOff);
        assert.isAtMost(result.maxBuffered, MAX_PENDING_BYTES);
        assert.isBelow(result.sentBytes, CEILING);
      }),
    ),
  );

  it.live("closes with 1009 on a message larger than the inbound limit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const wss = yield* server;
        const received: Array<number> = [];
        wss.on("connection", (ws) => {
          ws.on("message", (data: Uint8Array) => received.push(data.length));
          // The refusal surfaces here as well; Effect's socket listens for it in production.
          ws.on("error", () => undefined);
        });
        const code = yield* Effect.callback<number>((resume) => {
          const client = new Ws.WebSocket(`ws://127.0.0.1:${portOf(wss)}`);
          client.once("open", () => {
            client.send("x".repeat(MAX_INBOUND_BYTES - 64));
            client.send(`{"type":"command","line":"say hi","pad":"${"x".repeat(64 * 1024)}"}`);
          });
          client.once("close", (closed) => resume(Effect.succeed(closed)));
        });
        assert.strictEqual(code, 1009);
        assert.deepStrictEqual(received, [MAX_INBOUND_BYTES - 64]);
      }),
    ),
  );

  it.live("pings an idle peer on every interval, and keeps it while it answers", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const wss = yield* serverWith(serverOptionsWith({ pingIntervalMs: PING_MS }));
        const client = new Ws.WebSocket(`ws://127.0.0.1:${portOf(wss)}`);
        yield* Effect.addFinalizer(() => Effect.sync(() => client.terminate()));
        const pinged = yield* Effect.callback<number>((resume) => {
          let pings = 0;
          client.on("ping", () => {
            pings += 1;
            if (pings === 4) resume(Effect.succeed(pings));
          });
        });
        assert.strictEqual(pinged, 4);
        assert.strictEqual(client.readyState, Ws.WebSocket.OPEN, "an answering peer stays");
      }),
    ),
  );

  it.live("terminates a peer that misses a pong window", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const wss = yield* serverWith(serverOptionsWith({ pingIntervalMs: PING_MS }));
        const opened = Effect.callback<Ws.WebSocket>((resume) => {
          wss.once("connection", (ws) => resume(Effect.succeed(ws)));
        });
        const peer = deafPeer(portOf(wss));
        yield* Effect.addFinalizer(() => Effect.sync(() => peer.destroy()));
        const ws = yield* opened;
        const code = yield* Effect.callback<number>((resume) => {
          ws.once("close", (closed: number) => resume(Effect.succeed(closed)));
        });
        assert.strictEqual(code, 1006, "terminated, with no close frame");
      }),
    ),
  );

  it("refuses a ping interval that is not positive", () => {
    for (const pingIntervalMs of [0, -1, Number.NaN]) {
      assert.throws(() => serverOptionsWith({ pingIntervalMs }), RangeError);
    }
  });
});
