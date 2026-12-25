import * as NodeNet from "node:net";

import { Forward } from "@alloco/contract";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { freePort } from "@alloco/core/http/TestPorts.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Bun from "bun";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import { Handshake, sendOn, Silence, Unreachable } from "./PortForwardCommand.ts";
import { type Answer, alloco, node, UNIT } from "./TestApi.ts";
import { watched } from "./TestOutput.ts";

const HOST = "127.0.0.1";

/** Listens on a free loopback port until the scope closes. */
const listening = (server: NodeNet.Server) =>
  Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.listen(0, HOST, () => {
        const address = server.address();
        resume(Effect.succeed(typeof address === "object" && address !== null ? address.port : 0));
      });
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      }),
  );

/** Connects to `port` and waits until the other end closes. */
const connectAndWaitClose = (port: number) =>
  Effect.callback<void>((resume) => {
    const socket = NodeNet.connect({ host: HOST, port });
    socket.on("error", () => resume(Effect.void));
    socket.on("close", () => resume(Effect.void));
    socket.resume();
  });

interface Script {
  message?: (data: Buffer | string) => void;
  credit?: (bytes: number) => void;
  close?: (code: number) => void;
  ping?: () => void;
}

type Peer = Bun.ServerWebSocket<Script>;

const scriptedNode = Effect.fn("ForwardTest.scriptedNode")(function* (
  open: (ws: Peer) => void,
  refuse?: (request: Request) => Response | undefined,
) {
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve<Script>({
        hostname: HOST,
        port: 0,
        fetch(request, server) {
          if (request.headers.get("upgrade") !== "websocket")
            return new Response(null, { status: 426 });
          const refusal = refuse?.(request);
          if (refusal !== undefined) return refusal;
          return server.upgrade(request, { data: {} })
            ? undefined
            : new Response(null, { status: 426 });
        },
        websocket: {
          open,
          message(ws, data) {
            const credit = typeof data === "string" ? Forward.creditOf(data) : undefined;
            if (credit === undefined) ws.data.message?.(data);
            else ws.data.credit?.(credit);
          },
          close(ws, code) {
            ws.data.close?.(code);
          },
          ping(ws) {
            ws.data.ping?.();
          },
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  );
  return server.port ?? 0;
});

/** A run forwarding a free local port to the node at `nodePort`: what it printed, the port, its fiber. */
const forwarding = Effect.fn("ForwardTest.forwarding")(function* (
  nodePort: number,
  http = node(() => ADMITTED),
) {
  const local = yield* freePort;
  const printed = watched();
  const running = yield* Effect.forkChild(
    alloco(["unit", "forward", UNIT, `${local}:5432`], http, {
      printed,
      env: { ALLOCO_URL: `http://${HOST}:${nodePort}` },
    }),
  );
  let hangUps = 0;
  yield* printed.until((line) => {
    if (line !== "press Ctrl-C to stop") return false;
    // Read as the line is printed: a terminal may close right then.
    hangUps = process.listenerCount("SIGHUP");
    return true;
  });
  return { printed, local, running, hangUps };
});

/**
 * A local program on `port`, as a database client is: it writes `send`, ends its side when
 * `finish`, and reads nothing while `paused`. `ended` is what it read and how its connection ended
 * for it: `FIN`, or the error it saw. `closed` is all it saw, once the socket closed.
 */
const program = Effect.fn("ForwardTest.program")(function* (
  port: number,
  options: { readonly send?: string; readonly finish?: boolean; readonly paused?: boolean } = {},
) {
  const ended = yield* Deferred.make<{ readonly read: string; readonly end: string }>();
  const closed = yield* Deferred.make<ReadonlyArray<string>>();
  const seen: Array<string> = [];
  const socket = yield* Effect.acquireRelease(
    Effect.sync(() => NodeNet.connect({ host: HOST, port, allowHalfOpen: true })),
    (socket) => Effect.sync(() => socket.destroy()),
  );
  let read = "";
  let bytes = 0;
  const end = (how: string) => {
    seen.push(how);
    Deferred.doneUnsafe(ended, Exit.succeed({ read, end: how }));
  };
  socket.on("data", (chunk: Buffer) => {
    bytes += chunk.byteLength;
    if (read.length < 64) read += chunk.toString("latin1").slice(0, 64);
  });
  socket.on("end", () => end("FIN"));
  socket.on("error", (error: NodeJS.ErrnoException) => end(error.code ?? "error"));
  socket.on("close", () => {
    end("closed");
    Deferred.doneUnsafe(closed, Exit.succeed(seen));
  });
  if (options.paused === true) socket.pause();
  if (options.send !== undefined) socket.write(options.send);
  if (options.finish === true) socket.end();
  return {
    socket,
    ended: Deferred.await(ended),
    closed: Deferred.await(closed),
    bytes: () => bytes,
  };
});

/**
 * A run against a node that upgrades every connection and cuts a download short, with one
 * local client connected: what it printed, its local port, and its fiber.
 */
const endedBy = Effect.fn("ForwardTest.endedBy")(function* (ending: {
  readonly code: number;
  readonly reason: string;
}) {
  const nodePort = yield* scriptedNode((ws) => {
    ws.send(Buffer.from("partial"));
    ws.close(ending.code, ending.reason);
  });
  const run = yield* forwarding(nodePort);
  const client = yield* program(run.local);
  assert.strictEqual((yield* client.ended).end, "ECONNRESET");
  return run;
});

/** Notes what a scripted node hears on `ws`: its bytes, and `EOF` once the CLI sends one. */
const hearing = (ws: Peer, heard: Array<string>, then: () => void = () => undefined) => {
  ws.data.message = (data) => {
    heard.push(
      typeof data === "string" ? (data === Forward.EOF ? "EOF" : "?") : data.toString("latin1"),
    );
    then();
  };
};

const BLOB = Buffer.alloc(Forward.FORWARD_BOUNDS.frameBytes, 0x61);
const FLOOD_BYTES = 32 * 1024 * 1024;

const flood = (ws: Peer, bytes = FLOOD_BYTES, finish = false) => {
  let available = 0;
  let sent = 0;
  const pump = (credit: number) => {
    available += credit;
    while (available >= BLOB.byteLength && sent < bytes) {
      sent += BLOB.byteLength;
      available -= BLOB.byteLength;
      ws.send(BLOB);
    }
    if (finish && sent === bytes) {
      ws.send(Forward.EOF);
      delete ws.data.credit;
    }
  };
  ws.data.credit = pump;
  pump(Forward.FORWARD_BOUNDS.windowBytes);
  return () => sent;
};

/** Fails unless `effect` completes within `ms`. */
const within = <A, E, R>(ms: number, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: ms,
      orElse: () => Effect.die(`still running after ${ms} ms`),
    }),
  );

const problem = (status: number, title: string, extra: Readonly<Record<string, unknown>> = {}) => ({
  status,
  json: { type: "https://alloco.dev/problems/x", title, status, ...extra },
});

const ADMITTED: Answer = { status: 426, json: problem(426, "Upgrade to a WebSocket.").json };

const LIVE = "/v1/live";
const HEALTHY: Answer = { status: 200, json: { status: "ok", version: "0.0.0", buildId: "test" } };

/** A node that admits every forward and answers its health checks, counted from 1, as `health` says. */
const checked = (health: (asked: number) => Answer) => {
  let asked = 0;
  return node(({ path }) => (path === LIVE ? health(++asked) : ADMITTED));
};

const forward = (argv: ReadonlyArray<string>, answer: Answer) => {
  const fake = node(({ method, path }) =>
    method === "GET" && path.startsWith(`/v1/units/${UNIT}/ports/`) ? answer : undefined,
  );
  return alloco(["unit", "forward", UNIT, ...argv], fake);
};

describe("cli/api unit forward", () => {
  it.live("refuses ports it cannot read, before asking the node anything", () =>
    Effect.gen(function* () {
      const looseNumbers = ["0x50", "1e2", "80.0", "+80", " 80", "8080:0x50", "65536"];
      for (const given of ["80:80:80", "0", "web", "8080:70000", ...looseNumbers]) {
        const result = yield* forward([given], ADMITTED);
        assert.strictEqual(result.code, 2, given);
        assert.deepStrictEqual(result.sent, []);
      }
      const twice = yield* forward(["8080:80", "8080:443"], ADMITTED);
      assert.strictEqual(twice.code, 2);
      assert.deepStrictEqual(twice.err, ["error: each local port may be given once"]);
    }),
  );

  it.live("asks for each port under one session, and names the right it lacks", () =>
    Effect.gen(function* () {
      const result = yield* forward(
        ["8080:80", "5432"],
        problem(403, "Permission denied", {
          detail: "This needs network.forward.",
          missing: [{ kind: "permission", permission: "network.forward", scope: `unit:${UNIT}` }],
          extendUrl: "https://alloco.example/tokens/extend?x=1",
        }),
      );
      assert.strictEqual(result.code, 3);
      const [asked] = result.sent;
      assert.match(
        asked?.path ?? "",
        new RegExp(`^/v1/units/${UNIT}/ports/80/forward\\?session=[0-9a-z]{26}$`),
      );
      assert.deepStrictEqual(result.err, [
        "error: Permission denied (403)",
        "  detail: This needs network.forward.",
        `  missing: “Connect to private ports” (network.forward) on server ${UNIT}`,
        "  the token's owner can add it at:",
        "https://alloco.example/tokens/extend?x=1",
      ]);
    }),
  );

  it.live("exits as the node's refusal says for a port or a server that cannot be reached", () =>
    Effect.gen(function* () {
      const undeclared = yield* forward(
        ["80"],
        problem(404, "Port not declared", {
          detail: "The server declares no TCP port 80. Its TCP ports: 5432.",
        }),
      );
      assert.strictEqual(undeclared.code, 4);
      assert.include(undeclared.err.join("\n"), "Its TCP ports: 5432.");
      const stopped = yield* forward(
        ["5432"],
        problem(409, "Conflict", {
          code: "unit_not_running",
          detail: "The server is not running. Start it and try again.",
        }),
      );
      assert.strictEqual(stopped.code, 5);
      const gone = yield* forward(["5432"], { status: 0 });
      assert.strictEqual(gone.code, 1);
      assert.match(gone.err[0] ?? "", /^error: cannot reach node/u);
    }),
  );

  it.live("says when its local port is taken", () =>
    Effect.gen(function* () {
      const taken = NodeNet.createServer();
      const port = yield* Effect.acquireRelease(
        Effect.callback<number>((resume) => {
          taken.listen(0, HOST, () => {
            const address = taken.address();
            resume(
              Effect.succeed(typeof address === "object" && address !== null ? address.port : 0),
            );
          });
        }),
        () => Effect.callback<void>((resume) => void taken.close(() => resume(Effect.void))),
      );
      const result = yield* forward([`${port}:5432`], ADMITTED);
      assert.strictEqual(result.code, 1);
      assert.deepStrictEqual(result.err, [
        `error: ${HOST}:${port} is already in use; give another local port, as in ${port + 1}:5432`,
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("keeps listening when the node cannot be reached for a connection", () =>
    Effect.gen(function* () {
      const local = yield* freePort;
      const closed = yield* freePort;
      const printed = watched();
      const fake = node(() => ADMITTED);
      const running = yield* Effect.forkChild(
        alloco(["unit", "forward", UNIT, `${local}:5432`], fake, {
          printed,
          env: { ALLOCO_URL: `http://${HOST}:${closed}` },
        }),
      );
      yield* printed.until((line) => line === "press Ctrl-C to stop");
      assert.deepStrictEqual(printed.err.slice(0, 1), [
        `forwarding ${HOST}:${local} to ${UNIT} port 5432`,
      ]);
      // A client connects; the node is not there, so its connection ends and the command stays.
      yield* connectAndWaitClose(local);
      yield* printed.until((line) => line.startsWith("cannot reach the node"));
      assert.include(printed.err.at(-1) ?? "", `still listening on ${HOST}:${local}`);
      assert.isUndefined(running.pollUnsafe());
      yield* Fiber.interrupt(running);
    }),
  );

  it.live.each<readonly [string, Answer]>([
    ["is gone", { status: 0 }],
    ["never answers", { ...HEALTHY, delay: "1 hour" }],
    ["is down behind its gateway", { status: 502 }],
    ["is hidden by a redirect", { status: 302 }],
    ["is hidden by a captive portal", { status: 200, json: { login: "required" } }],
  ])("gives up once the node %s", ([, health]) =>
    Effect.gen(function* () {
      const local = yield* freePort;
      const fake = checked(() => health);
      const result = yield* within(
        10_000,
        alloco(["unit", "forward", UNIT, `${local}:5432`], fake),
      ).pipe(Effect.provideService(Unreachable, "300 millis"));
      assert.strictEqual(result.code, 1);
      assert.deepStrictEqual(
        result.err.filter((line) => line.startsWith("error:")),
        ["error: could not reach the node for 300ms; stopped forwarding"],
      );
      // Six misses, and the fresh check that decides.
      assert.strictEqual(result.sent.filter(({ path }) => path === LIVE).length, 7);
      const late = yield* program(local);
      assert.strictEqual((yield* late.ended).end, "ECONNREFUSED");
    }).pipe(Effect.scoped),
  );

  it.live("keeps listening when the node is back by the last check, again and again", () =>
    Effect.gen(function* () {
      const local = yield* freePort;
      const enough = yield* Deferred.make<void>();
      const fake = checked((asked) => {
        if (asked === 22) Deferred.doneUnsafe(enough, Exit.void);
        return asked % 7 === 0 ? HEALTHY : { status: 0 };
      });
      const running = yield* Effect.forkChild(
        alloco(["unit", "forward", UNIT, `${local}:5432`], fake).pipe(
          Effect.provideService(Unreachable, "300 millis"),
        ),
      );
      yield* within(10_000, Deferred.await(enough));
      assert.isUndefined(running.pollUnsafe());
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live("counts a connection the node just opened, though it sends nothing on it", () =>
    Effect.gen(function* () {
      const nodePort = yield* scriptedNode(() => undefined);
      const local = yield* freePort;
      const nearly = yield* Deferred.make<void>();
      const past = yield* Deferred.make<void>();
      const fake = checked((asked) => {
        if (asked === 3) Deferred.doneUnsafe(nearly, Exit.void);
        // Without the connection, the seventh check is the last.
        if (asked === 9) Deferred.doneUnsafe(past, Exit.void);
        return { status: 0 };
      });
      const running = yield* Effect.forkChild(
        alloco(["unit", "forward", UNIT, `${local}:5432`], fake, {
          env: { ALLOCO_URL: `http://${HOST}:${nodePort}` },
        }).pipe(Effect.provideService(Unreachable, "1800 millis")),
      );
      yield* within(10_000, Deferred.await(nearly));
      yield* program(local, { send: "upload" });
      yield* within(10_000, Deferred.await(past));
      assert.isUndefined(running.pollUnsafe());
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live("never gives up on a node still sending on a connection", () =>
    Effect.gen(function* () {
      const nodePort = yield* scriptedNode((ws) => {
        ws.data.message = (data) => {
          ws.send(data);
          if (typeof data !== "string")
            ws.send(Forward.credit(Forward.FORWARD_BOUNDS.minFrameCharge));
        };
      });
      const local = yield* freePort;
      const connected = yield* Deferred.make<void>();
      const enough = yield* Deferred.make<void>();
      let missed = 0;
      let down = false;
      const fake = checked(() => {
        if (!down) return HEALTHY;
        missed += 1;
        if (missed === 15) Deferred.doneUnsafe(enough, Exit.void);
        return { status: 0 };
      });
      const printed = watched();
      const running = yield* Effect.forkChild(
        alloco(["unit", "forward", UNIT, `${local}:5432`], fake, {
          printed,
          env: { ALLOCO_URL: `http://${HOST}:${nodePort}` },
        }).pipe(Effect.provideService(Unreachable, "600 millis")),
      );
      yield* printed.until((line) => line === "press Ctrl-C to stop");
      // One byte goes round and round between the program and the node.
      const client = yield* program(local, { send: "x" });
      client.socket.on("data", (chunk: Buffer) => {
        Deferred.doneUnsafe(connected, Exit.void);
        client.socket.write(chunk);
      });
      yield* within(5000, Deferred.await(connected));
      down = true;
      yield* within(10_000, Deferred.await(enough));
      assert.isUndefined(running.pollUnsafe());
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live.each([
    [409, "Conflict", "The node has reached its connection limit."],
    [502, "The server did not take the connection", "Port 5432 refused the connection."],
  ] as const)(
    "reports the rejected upgrade (%i) even if the node admits a plain GET",
    ([status, title, detail]) =>
      Effect.gen(function* () {
        const keys = new Set<string>();
        const nodePort = yield* scriptedNode(
          () => undefined,
          (request) => {
            const key = request.headers.get("sec-websocket-key");
            if (
              key === null ||
              Buffer.from(key, "base64").length !== 16 ||
              request.headers.get("sec-websocket-version") !== "13" ||
              request.headers.get("connection")?.toLowerCase() !== "upgrade" ||
              request.headers.get("authorization") !== "Bearer agent-secret"
            )
              return new Response(null, { status: 400 });
            keys.add(key);
            const extra = status === 409 ? { detail, code: "forward_limit" } : { detail };
            return Response.json(problem(status, title, extra).json, { status });
          },
        );
        const { printed, local, running } = yield* forwarding(nodePort, {
          ...node(() => undefined),
          layer: Client.layer,
        });
        yield* connectAndWaitClose(local);
        yield* printed.until((line) => line.includes("still listening"));
        assert.deepStrictEqual(printed.err.slice(2), [
          `error: ${title} (${status})`,
          `  detail: ${detail}`,
          ...(status === 409 ? ["  code: forward_limit"] : []),
          `  still listening on ${HOST}:${local}`,
        ]);
        assert.strictEqual(keys.size, 2);
        yield* Fiber.interrupt(running);
      }).pipe(Effect.scoped),
  );

  it.live("closes a diagnostic retry when the upgrade now succeeds", () =>
    Effect.gen(function* () {
      const closed = yield* Deferred.make<void>();
      let attempts = 0;
      const nodePort = yield* scriptedNode(
        (ws) => {
          ws.data.close = () => Deferred.doneUnsafe(closed, Exit.void);
        },
        () => (++attempts === 1 ? new Response(null, { status: 502 }) : undefined),
      );
      const { printed, local, running } = yield* forwarding(nodePort, {
        ...node(() => undefined),
        layer: Client.layer,
      });
      yield* connectAndWaitClose(local);
      yield* within(2000, Deferred.await(closed));
      assert.deepStrictEqual(printed.err.slice(2), [
        "error: WebSocket upgrade failed (502)",
        `  still listening on ${HOST}:${local}`,
      ]);
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live.each([
    [
      "undeclared",
      "port 5432 is no longer a TCP port of the server, which ended its connections; still listening on",
    ],
    ["moved", "the server's address changed, which ended its connections; still listening on"],
    ["stopped", "the server stopped or restarted, which ended its connections; still listening on"],
    ["broken", "the connection failed on the server's side; still listening on"],
    [
      "overflow",
      "the node was too busy and ended a connection; connecting again works; still listening on",
    ],
    ["restart", "the node ended a connection (1012 restarting); still listening on"],
  ] as const)("explains a connection the node ended as %s, and keeps listening", ([ending, said]) =>
    Effect.gen(function* () {
      const { printed, local, running } = yield* endedBy(
        ending === "restart" ? { code: 1012, reason: "restarting" } : Forward.ENDINGS[ending],
      );
      yield* printed.until((line) => line.startsWith(said));
      assert.strictEqual(printed.err.at(-1), `${said} ${HOST}:${local}`);
      assert.isUndefined(running.pollUnsafe());
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live.each([
    ["expired", "error: your credential expired; sign in again or use another token"],
    ["forbidden", "error: you may no longer forward this server's ports, or it was deleted"],
  ] as const)("exits 3 when a download ends as %s", ([ending, message]) =>
    Effect.gen(function* () {
      const { printed, running } = yield* endedBy(Forward.ENDINGS[ending]);
      const result = yield* Fiber.join(running);
      assert.strictEqual(result.code, 3);
      assert.strictEqual(printed.err.at(-1), message);
    }).pipe(Effect.scoped),
  );

  it.live("carries the local program's FIN as a FIN, and keeps reading after it", () =>
    Effect.gen(function* () {
      const heard: Array<string> = [];
      const nodePort = yield* scriptedNode((ws) =>
        hearing(ws, heard, () => {
          if (heard.at(-1) !== "EOF") return;
          // The server answers after the client's FIN, as a request-then-close protocol does.
          ws.send(Buffer.from("1 row"));
          ws.send(Forward.EOF);
        }),
      );
      const { local, running } = yield* forwarding(nodePort);
      const client = yield* program(local, { send: "SELECT 1;", finish: true });
      const ended = yield* client.ended;
      assert.deepStrictEqual(ended, { read: "1 row", end: "FIN" });
      assert.deepStrictEqual(heard, ["SELECT 1;", "EOF"]);
      const closed = yield* client.closed;
      assert.deepStrictEqual(closed, ["FIN", "closed"]);
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live("carries the server's FIN as a FIN, and keeps writing after it", () =>
    Effect.gen(function* () {
      const heard: Array<string> = [];
      const done = yield* Deferred.make<void>();
      const nodePort = yield* scriptedNode((ws) => {
        ws.send(Buffer.from("hello"));
        ws.send(Forward.EOF);
        hearing(ws, heard, () => {
          if (heard.at(-1) === "EOF") Deferred.doneUnsafe(done, Exit.void);
        });
      });
      const { local, running } = yield* forwarding(nodePort);
      const client = yield* program(local);
      const ended = yield* client.ended;
      assert.deepStrictEqual(ended, { read: "hello", end: "FIN" });
      client.socket.end("bye");
      yield* Deferred.await(done);
      assert.deepStrictEqual(heard, ["bye", "EOF"]);
      const closed = yield* client.closed;
      assert.deepStrictEqual(closed, ["FIN", "closed"]);
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live.each([
    ["broken", Forward.ENDINGS.broken],
    ["forbidden", Forward.ENDINGS.forbidden],
    ["expired", Forward.ENDINGS.expired],
    ["lost", undefined],
  ] as const)("resets a partial upload when the connection ends as %s", ([, ending]) =>
    Effect.gen(function* () {
      const nodePort = yield* scriptedNode((ws) => {
        ws.data.message = () =>
          ending === undefined ? ws.terminate() : ws.close(ending.code, ending.reason);
      });
      const { local, running } = yield* forwarding(nodePort);
      const client = yield* program(local, { send: "partial" });
      assert.strictEqual((yield* client.ended).end, "ECONNRESET");
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live("names the node's reason even when a send meets its close first", () =>
    Effect.gen(function* () {
      // The node fails the server's side while the local program is still sending.
      const nodePort = yield* scriptedNode((ws) => {
        ws.data.message = () => ws.close(Forward.ENDINGS.broken.code, "broken");
      });
      const { printed, local, running } = yield* forwarding(nodePort);
      const client = yield* program(local, { send: "x".repeat(4 * 1024 * 1024) });
      assert.strictEqual((yield* client.ended).end, "ECONNRESET");
      yield* printed.until((line) => line.includes("still listening"));
      assert.strictEqual(
        printed.err.at(-1),
        `the connection failed on the server's side; still listening on ${HOST}:${local}`,
      );
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live("never tells the node a connection its local program reset ended well", () =>
    Effect.gen(function* () {
      const codes = yield* Deferred.make<number>();
      const heard = yield* Deferred.make<void>();
      const nodePort = yield* scriptedNode((ws) => {
        ws.data.message = () => Deferred.doneUnsafe(heard, Exit.void);
        ws.data.close = (code) => Deferred.doneUnsafe(codes, Exit.succeed(code));
      });
      const { local, running } = yield* forwarding(nodePort);
      const client = yield* program(local, { send: "half" });
      yield* Deferred.await(heard);
      client.socket.resetAndDestroy();
      const code = yield* Deferred.await(codes);
      assert.strictEqual(code, 1006);
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live("ends at once on Ctrl-C while a local program reads nothing, resetting it", () =>
    Effect.gen(function* () {
      const nodePort = yield* scriptedNode(flood);
      const { local, running } = yield* forwarding(nodePort);
      const client = yield* program(local, { paused: true });
      // oxlint-disable-next-line alloco/no-real-time-wait-in-tests -- nothing marks the moment the CLI starts holding bytes a paused program will not take: the node's sends just stop.
      yield* Effect.sleep("500 millis");
      yield* within(1000, Fiber.interrupt(running));
      client.socket.resume();
      assert.strictEqual((yield* client.ended).end, "ECONNRESET");
    }).pipe(Effect.scoped),
  );

  it.live(
    "exits at once when another connection loses the right while a program reads nothing",
    () =>
      Effect.gen(function* () {
        const nodePort = yield* scriptedNode((ws) => {
          ws.data.message = () => ws.close(Forward.ENDINGS.forbidden.code, "forbidden");
          flood(ws);
        });
        const { local, running } = yield* forwarding(nodePort);
        const stalled = yield* program(local, { paused: true });
        // oxlint-disable-next-line alloco/no-real-time-wait-in-tests -- nothing marks the moment the CLI starts holding bytes a paused program will not take: the node's sends just stop.
        yield* Effect.sleep("500 millis");
        // A second program speaks first; the node answers it with the lost right.
        yield* program(local, { send: "hi" });
        const result = yield* within(5000, Fiber.join(running));
        assert.strictEqual(result.code, 3);
        stalled.socket.resume();
        assert.strictEqual((yield* stalled.ended).end, "ECONNRESET");
      }).pipe(Effect.scoped),
  );

  it.live("says when the node is gone without a word", () =>
    Effect.gen(function* () {
      const nodePort = yield* scriptedNode((ws) => {
        ws.send(Buffer.from("partial"));
        ws.terminate();
      });
      const { printed, local, running } = yield* forwarding(nodePort);
      const client = yield* program(local);
      assert.strictEqual((yield* client.ended).end, "ECONNRESET");
      yield* printed.until((line) => line.startsWith("lost the connection to the node"));
      assert.isUndefined(running.pollUnsafe());
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live("keeps the other connections when the node drops one", () =>
    Effect.gen(function* () {
      const nodePort = yield* scriptedNode((ws) => {
        ws.data.message = (data) => {
          if (data.toString() === "drop") ws.terminate();
          else ws.send(data);
        };
      });
      const { printed, local, running } = yield* forwarding(nodePort);
      const healthy = yield* program(local);
      const echoed = (text: string) =>
        within(
          5000,
          Effect.callback<string>((resume) => {
            healthy.socket.once("data", (chunk: Buffer) =>
              resume(Effect.succeed(chunk.toString())),
            );
            healthy.socket.write(text);
          }),
        );
      const before = yield* echoed("before");
      assert.strictEqual(before, "before");
      const dropped = yield* program(local, { send: "drop" });
      assert.strictEqual((yield* within(5000, dropped.ended)).end, "ECONNRESET");
      yield* printed.until((line) => line.startsWith("lost the connection to the node"));
      const after = yield* echoed("after");
      assert.strictEqual(after, "after");
      assert.isUndefined(running.pollUnsafe());
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live("ends a connection whose node goes silent, resetting the local program", () =>
    Effect.gen(function* () {
      // Bun always answers pings. Drop everything after the upgrade at a TCP proxy.
      const upstream = yield* scriptedNode(() => undefined);
      const nodePort = yield* listening(
        NodeNet.createServer((client) => {
          const node = NodeNet.connect({ host: HOST, port: upstream });
          client.pipe(node);
          node.once("data", (response) => client.write(response));
          client.once("close", () => node.destroy());
          node.once("close", () => client.destroy());
        }),
      );
      const { printed, local, running } = yield* forwarding(nodePort).pipe(
        Effect.provideService(Silence, "200 millis"),
      );
      const client = yield* program(local);
      assert.strictEqual((yield* within(2000, client.ended)).end, "ECONNRESET");
      yield* printed.until((line) => line.startsWith("the node went silent"));
      assert.strictEqual(
        printed.err.at(-1),
        `the node went silent, so its connection was ended; still listening on ${HOST}:${local}`,
      );
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live(
    "resumes a credit-limited download after a local program pauses for several silence windows",
    () =>
      Effect.gen(function* () {
        const nodePort = yield* scriptedNode((ws) => flood(ws, FLOOD_BYTES, true));
        const { local, running } = yield* forwarding(nodePort).pipe(
          Effect.provideService(Silence, "200 millis"),
        );
        const client = yield* program(local, { paused: true });
        // oxlint-disable-next-line alloco/no-real-time-wait-in-tests -- the program must stay paused for several silence windows.
        yield* Effect.sleep("1500 millis");
        client.socket.resume();
        const { end } = yield* client.ended;
        assert.strictEqual(end, "FIN");
        assert.strictEqual(client.bytes(), FLOOD_BYTES);
        yield* Fiber.interrupt(running);
      }).pipe(Effect.scoped),
  );

  it.live("exits 1 with a plain error when the node answers a forward with 2xx", () =>
    Effect.gen(function* () {
      const result = yield* forward(["5432"], { status: 200, json: {} });
      assert.strictEqual(result.code, 1);
      assert.match(
        result.err[0] ?? "",
        /^error: the node answered 200 where it should ask to upgrade/u,
      );
    }),
  );

  it.live("suggests a local port that exists when 65535 is taken", () =>
    Effect.gen(function* () {
      const taken = NodeNet.createServer();
      // Busy either way: this listener holds it, or something else already does.
      yield* Effect.acquireRelease(
        Effect.callback<void>((resume) => {
          taken.once("error", () => resume(Effect.void));
          taken.listen(65535, HOST, () => resume(Effect.void));
        }),
        () => Effect.callback<void>((resume) => void taken.close(() => resume(Effect.void))),
      );
      const result = yield* forward(["65535:5432"], ADMITTED);
      assert.deepStrictEqual(result.err, [
        `error: ${HOST}:65535 is already in use; give another local port, as in 65534:5432`,
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("fails a send on a WebSocket that is closing or closed", () =>
    Effect.gen(function* () {
      const nodePort = yield* scriptedNode(() => undefined);
      const ws = yield* Effect.callback<WebSocket>((resume) => {
        const opened = new WebSocket(`ws://${HOST}:${nodePort}`);
        opened.addEventListener("open", () => resume(Effect.succeed(opened)), { once: true });
      });
      ws.close(1000);
      const closing = yield* Effect.flip(sendOn(ws)(Forward.EOF));
      assert.strictEqual(closing.reason._tag, "SocketWriteError");
      yield* Effect.callback<void>((resume) =>
        ws.addEventListener("close", () => resume(Effect.void), { once: true }),
      );
      const closed = yield* Effect.flip(sendOn(ws)(new Uint8Array(1)));
      assert.strictEqual(closed.reason._tag, "SocketWriteError");
    }).pipe(Effect.scoped),
  );

  it.live("pings the node on its own, even while its program reads nothing", () =>
    Effect.gen(function* () {
      const pinged = yield* Deferred.make<void>();
      const nodePort = yield* scriptedNode((ws) => {
        let seen = 0;
        ws.data.ping = () => {
          seen += 1;
          if (seen === 3) Deferred.doneUnsafe(pinged, Exit.void);
        };
        flood(ws);
      });
      const { local, running } = yield* forwarding(nodePort).pipe(
        Effect.provideService(Silence, "200 millis"),
      );
      yield* program(local, { paused: true });
      yield* within(3000, Deferred.await(pinged));
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live("keeps a connection through a burst of 100 pings", () =>
    Effect.gen(function* () {
      const nodePort = yield* scriptedNode((ws) => {
        ws.data.message = (data) => {
          if (data === Forward.EOF) ws.send(Forward.EOF);
          else if (data.toString() === "hi")
            ws.cork(() => {
              for (let ping = 0; ping < 100; ping++) ws.ping();
              ws.send(Buffer.from("hello"));
            });
        };
      });
      const { local, running } = yield* forwarding(nodePort);
      const client = yield* program(local, { send: "hi" });
      client.socket.once("data", () => client.socket.end("bye"));
      const ended = yield* client.ended;
      assert.deepStrictEqual(ended, { read: "hello", end: "FIN" });
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live("ends on a hang-up as on Ctrl-C, resetting its programs", () =>
    Effect.gen(function* () {
      const nodePort = yield* scriptedNode(flood);
      const before = process.listenerCount("SIGHUP");
      const { local, running, hangUps } = yield* forwarding(nodePort);
      assert.strictEqual(hangUps, before + 1, "listens before it says it is ready");
      const client = yield* program(local);
      yield* Effect.callback<void>((resume) => {
        client.socket.once("data", () => resume(Effect.void));
      });
      // As when the terminal closes; the default would end the process and FIN the program.
      process.emit("SIGHUP", "SIGHUP");
      yield* within(1000, Fiber.await(running));
      assert.strictEqual((yield* client.ended).end, "ECONNRESET");
    }).pipe(Effect.scoped),
  );

  it.live("gives up on a node that takes the connection but never upgrades it", () =>
    Effect.gen(function* () {
      // Reads the upgrade request, so it sees the CLI leave, and never answers it.
      const mute = NodeNet.createServer((socket) => socket.on("error", () => undefined).resume());
      const nodePort = yield* listening(mute);
      const { printed, local, running } = yield* forwarding(nodePort).pipe(
        Effect.provideService(Handshake, "200 millis"),
      );
      const client = yield* program(local);
      assert.strictEqual((yield* within(2000, client.ended)).end, "ECONNRESET");
      yield* printed.until((line) => line.startsWith("cannot reach the node"));
      assert.strictEqual(
        printed.err.at(-1),
        `cannot reach the node (Opening handshake has timed out); still listening on ${HOST}:${local}`,
      );
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live("drains the last bytes after a normal WebSocket close while the program is paused", () =>
    Effect.gen(function* () {
      const closed = yield* Deferred.make<{ code: number; bytes: number }>();
      const nodePort = yield* scriptedNode((ws) => {
        ws.data.message = (data) => {
          if (data !== Forward.EOF) return;
          const sent = flood(ws);
          let previous = 0;
          ws.data.ping = () => {
            if (previous === sent()) {
              delete ws.data.credit;
              ws.send(Forward.EOF);
              ws.close(1000);
            }
            previous = sent();
          };
          ws.data.close = (code) =>
            Deferred.doneUnsafe(closed, Exit.succeed({ code, bytes: sent() }));
        };
      });
      const { printed, local, running } = yield* forwarding(nodePort).pipe(
        Effect.provideService(Silence, "200 millis"),
      );
      const client = yield* program(local, { finish: true, paused: true });
      const { code, bytes } = yield* within(3000, Deferred.await(closed));
      assert.strictEqual(code, 1000);
      assert.isBelow(bytes, FLOOD_BYTES);
      const silent = yield* Effect.timeoutOption(
        printed.until((line) => line.includes("went silent")),
        "500 millis",
      );
      client.socket.resume();
      assert.strictEqual((yield* within(3000, client.ended)).end, "FIN");
      assert.strictEqual(client.bytes(), bytes);
      assert.strictEqual(silent._tag, "None");
      yield* Fiber.interrupt(running);
    }).pipe(Effect.scoped),
  );

  it.live("resets a program stalled on the last bytes when Ctrl-C comes", () =>
    Effect.gen(function* () {
      // A program that asked, ended its side, and stopped reading. Only a reply a little larger
      // than the sockets between hold leaves bytes waiting in the CLI once both EOFs passed, so
      // this looks for the largest reply that still ended cleanly while the program waits.
      const reply = { blobs: 0, closedWith: 0 };
      const nodePort = yield* scriptedNode((ws) => {
        reply.closedWith = 0;
        ws.data.close = (code) => (reply.closedWith = code);
        flood(ws, reply.blobs * BLOB.byteLength, true);
      });
      const attempt = (blobs: number, stop: boolean) =>
        Effect.scoped(
          Effect.gen(function* () {
            reply.blobs = blobs;
            const { local, running } = yield* forwarding(nodePort);
            const client = yield* program(local, { send: "q", finish: true, paused: true });
            // oxlint-disable-next-line alloco/no-real-time-wait-in-tests -- nothing marks a connection that will never end while its program waits; this is long enough for one that does.
            yield* Effect.sleep("300 millis");
            const finished = reply.closedWith === 1000;
            // Ctrl-C: it must not wait for the program to read.
            if (stop) yield* within(1000, Fiber.interrupt(running));
            client.socket.resume();
            const { end } = yield* client.ended;
            assert.strictEqual(end, stop && !finished ? "ECONNRESET" : "FIN");
            yield* Fiber.interrupt(running);
            return finished;
          }),
        );
      let low = 16;
      let high = 1600;
      while (high - low > 1) {
        const middle = Math.floor((low + high) / 2);
        const finished = yield* attempt(middle, false);
        if (finished) low = middle;
        else high = middle;
      }
      for (let blobs = low - 2; blobs <= low + 2; blobs++) yield* attempt(blobs, true);
    }).pipe(Effect.scoped),
  );
});
