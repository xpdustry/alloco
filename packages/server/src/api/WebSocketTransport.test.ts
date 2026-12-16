import * as NodeNet from "node:net";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ws from "ws";

import {
  MAX_INBOUND_BYTES,
  MAX_PENDING_BYTES,
  serverOptions,
  serverOptionsWith,
  tolerateSilence,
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

/** Where a peer has to ping within each interval, long enough for a busy machine. */
const SLOW_PING_MS = 400;

/** The first byte of an unmasked ping frame with FIN set. */
const PING_OPCODE = 0x89;

const serverWithOpen = () => serverWith(serverOptionsWith({ pingIntervalMs: PING_MS }));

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

/** A masked ping with no payload, as a client sends one. */
const MASKED_PING = Buffer.from([PING_OPCODE, 0x80, 0, 0, 0, 0]);

/** The next connection on `wss`, made tolerant of silence as a forwarded one is. */
const tolerantConnection = (wss: Ws.WebSocketServer) =>
  Effect.callback<Ws.WebSocket>((resume) => {
    wss.once("connection", (ws, request) => {
      tolerateSilence(request.socket);
      ws.on("error", () => undefined);
      resume(Effect.succeed(ws));
    });
  });

/** Counts the node's pings as `peer` reads them, until five came or the node ended it. */
const serverPings = (peer: NodeNet.Socket) =>
  Effect.callback<number>((resume) => {
    let seen = 0;
    peer.on("data", (chunk: Buffer) => {
      seen += chunk.filter((byte) => byte === PING_OPCODE).length;
      if (seen >= 5) resume(Effect.succeed(seen));
    });
    peer.once("close", () => resume(Effect.succeed(seen)));
    peer.resume();
  });

/** Has `peer` ping the node every `everyMs`, as the CLI does on its own timer. */
const pinging = (peer: NodeNet.Socket, everyMs: number) =>
  Effect.acquireRelease(
    // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- plays a peer outside the node, on its own clock.
    Effect.sync(() => setInterval(() => peer.write(MASKED_PING), everyMs)),
    (timer) => Effect.sync(() => clearInterval(timer)),
  );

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

  it.live("ends a tolerant peer that says nothing while the node reads it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const wss = yield* serverWithOpen();
        const opened = tolerantConnection(wss);
        // Reads every byte but answers nothing, as a peer that vanished without a word looks.
        const peer = deafPeer(portOf(wss));
        yield* Effect.addFinalizer(() => Effect.sync(() => peer.destroy()));
        peer.resume();
        const ws = yield* opened;
        const code = yield* Effect.callback<number>((resume) => {
          ws.once("close", (closed: number) => resume(Effect.succeed(closed)));
        });
        assert.strictEqual(code, 1006, "terminated, with no close frame");
      }),
    ),
  );

  it.live("keeps a tolerant peer that pings, though it never answers", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const wss = yield* serverWith(serverOptionsWith({ pingIntervalMs: SLOW_PING_MS }));
        const opened = tolerantConnection(wss);
        // Its own reading is paused, so it cannot pong; it pings, as the CLI does.
        const peer = deafPeer(portOf(wss));
        yield* Effect.addFinalizer(() => Effect.sync(() => peer.destroy()));
        const ws = yield* opened;
        yield* pinging(peer, SLOW_PING_MS / 10);
        const pings = yield* serverPings(peer);
        assert.isAtLeast(pings, 5);
        assert.strictEqual(ws.readyState, Ws.WebSocket.OPEN, "its pings keep it");
      }),
    ),
  );

  it.live("keeps a tolerant peer whose silence the node's own paused reading explains", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const wss = yield* serverWithOpen();
        const opened = tolerantConnection(wss);
        const peer = deafPeer(portOf(wss));
        yield* Effect.addFinalizer(() => Effect.sync(() => peer.destroy()));
        const ws = yield* opened;
        // The node reads nothing, as when the unit behind it stops reading: no pong could arrive.
        ws.pause();
        const pings = yield* serverPings(peer);
        assert.isAtLeast(pings, 5);
        assert.strictEqual(ws.readyState, Ws.WebSocket.OPEN, "a paused node excuses it");
      }),
    ),
  );

  it.live("queues one pong for a peer that reads nothing, and then answers its last ping", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const wss = yield* server;
        const opened = tolerantConnection(wss);
        const client = new Ws.WebSocket(`ws://127.0.0.1:${portOf(wss)}`);
        yield* Effect.addFinalizer(() => Effect.sync(() => client.terminate()));
        const ws = yield* opened;
        client.pause();
        // Past what the kernel takes, so a pong waits behind the backlog.
        const chunk = Buffer.alloc(64 * 1024);
        while (ws.bufferedAmount < MAX_PENDING_BYTES / 2) ws.send(chunk);
        const backlog = ws.bufferedAmount;
        yield* Effect.callback<void>((resume) => {
          let heard = 0;
          ws.on("ping", () => {
            heard += 1;
            if (heard === 100) resume(Effect.void);
          });
          const ping = () => {
            for (let sent = 1; sent <= 100; sent++) client.ping(`ping ${sent}`);
          };
          if (client.readyState === Ws.WebSocket.OPEN) ping();
          else client.once("open", ping);
        });
        assert.isAtMost(ws.bufferedAmount, backlog + 2 + "ping 100".length);
        const pongs = yield* Effect.callback<ReadonlyArray<string>>((resume) => {
          const seen: Array<string> = [];
          client.on("pong", (data: Buffer) => {
            seen.push(data.toString());
            if (seen.at(-1) === "ping 100") resume(Effect.succeed(seen));
          });
          client.resume();
        });
        assert.deepStrictEqual(pongs, ["ping 1", "ping 100"]);
      }),
    ),
  );

  it.live("cuts a peer that pings but answers none, unless it may be silent", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const wss = yield* serverWithOpen();
        const closed = Effect.callback<number>((resume) => {
          wss.once("connection", (ws) =>
            ws.once("close", (code: number) => resume(Effect.succeed(code))),
          );
        });
        const peer = deafPeer(portOf(wss));
        yield* Effect.addFinalizer(() => Effect.sync(() => peer.destroy()));
        yield* pinging(peer, PING_MS / 4);
        const code = yield* closed;
        assert.strictEqual(code, 1006);
      }),
    ),
  );

  it.live("answers a peer's ping", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const wss = yield* serverWith(serverOptions);
        const client = new Ws.WebSocket(`ws://127.0.0.1:${portOf(wss)}`);
        yield* Effect.addFinalizer(() => Effect.sync(() => client.terminate()));
        yield* Effect.callback<void>((resume) => {
          client.once("open", () => resume(Effect.void));
        });
        const pong = Effect.callback<string>((resume) => {
          client.once("pong", (data: Buffer) => resume(Effect.succeed(data.toString())));
        });
        client.ping("hello");
        const answered = yield* pong;
        assert.strictEqual(answered, "hello");
      }),
    ),
  );

  it.live("still notices a tolerant peer that is gone, while its own reader is paused", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const wss = yield* serverWithOpen();
        const opened = Effect.callback<Ws.WebSocket>((resume) => {
          wss.once("connection", (ws, request) => {
            tolerateSilence(request.socket);
            ws.on("error", () => undefined);
            resume(Effect.succeed(ws));
          });
        });
        const peer = deafPeer(portOf(wss));
        const ws = yield* opened;
        ws.pause();
        // The peer reads all it was sent, then leaves: a FIN the paused node never reads, then a reset for its next ping.
        yield* Effect.callback<void>((resume) => {
          peer.once("data", () => resume(Effect.void));
          peer.resume();
        });
        const closed = Effect.callback<number>((resume) => {
          ws.once("close", (code: number) => resume(Effect.succeed(code)));
        });
        peer.destroy();
        const code = yield* closed;
        assert.strictEqual(code, 1006, "the next ping fails on the closed peer");
      }),
    ),
  );

  it("refuses a ping interval that is not positive", () => {
    for (const pingIntervalMs of [0, -1, Number.NaN]) {
      assert.throws(() => serverOptionsWith({ pingIntervalMs }), RangeError);
    }
  });
});
