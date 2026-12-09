import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as UnitProbes from "./UnitProbes.ts";

const HOST = "127.0.0.1";

const check = <A, E, R>(effect: Effect.Effect<A, E, R>, assertion: (actual: A) => void) =>
  Effect.map(effect, assertion);

const listening = <S extends NodeNet.Server>(server: S) =>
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

/** A port nothing listens on: one that was bound, then closed. */
const closedPort = Effect.scoped(listening(NodeNet.createServer()));

describe("lifecycle/UnitProbes", () => {
  it.live("tcp: yes to a port that accepts, and the refusal of one that does not", () =>
    Effect.gen(function* () {
      const sockets = new Set<NodeNet.Socket>();
      const port = yield* listening(
        NodeNet.createServer((socket) => {
          sockets.add(socket);
          socket.on("close", () => sockets.delete(socket));
        }),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const socket of sockets) socket.destroy();
        }),
      );
      yield* check(UnitProbes.live(HOST, { type: "tcp", port }), (actual) =>
        assert.deepStrictEqual(actual, {
          ok: true,
          detail: `Port ${port} accepts connections.`,
        }),
      );
      const closed = yield* closedPort;
      yield* check(UnitProbes.live(HOST, { type: "tcp", port: closed }), (actual) =>
        assert.deepStrictEqual(actual, {
          ok: false,
          detail: `Port ${closed} refused the connection.`,
        }),
      );
    }).pipe(Effect.scoped),
  );

  it.live("http: any 2xx or 3xx by default, else exactly the status asked for", () =>
    Effect.gen(function* () {
      const paths: Array<string> = [];
      const port = yield* listening(
        NodeHttp.createServer((request, response) => {
          paths.push(`${request.method} ${request.url}`);
          response.statusCode =
            request.url === "/health" ? 204 : request.url === "/moved" ? 302 : 503;
          response.end();
        }),
      );
      const ask = (path: string, expectedStatus?: number) =>
        UnitProbes.live(HOST, {
          type: "http",
          port,
          path,
          ...(expectedStatus === undefined ? {} : { expectedStatus }),
        });
      yield* check(ask("/health"), (actual) =>
        assert.deepStrictEqual(actual, {
          ok: true,
          detail: `GET /health on port ${port} answered 204.`,
        }),
      );
      // A redirect is an answer, not followed.
      yield* check(ask("/moved"), (actual) => assert.strictEqual(actual.ok, true));
      yield* check(ask("/down"), (actual) =>
        assert.deepStrictEqual(actual, {
          ok: false,
          detail: `GET /down on port ${port} answered 503.`,
        }),
      );
      yield* check(ask("/down", 503), (actual) => assert.strictEqual(actual.ok, true));
      yield* check(ask("/health", 200), (actual) => assert.strictEqual(actual.ok, false));
      assert.deepStrictEqual(paths, [
        "GET /health",
        "GET /moved",
        "GET /down",
        "GET /down",
        "GET /health",
      ]);
    }).pipe(Effect.scoped),
  );

  it.live(
    "sees only the final status, never follows a redirect, and asks only the address given",
    () =>
      Effect.gen(function* () {
        const asked: Array<string> = [];
        const port = yield* listening(
          NodeHttp.createServer((request, response) => {
            asked.push(`${request.headers.host} ${request.url}`);
            if (request.url === "/slow") {
              response.writeProcessing();
              response.statusCode = 204;
            } else {
              response.statusCode = 301;
              response.setHeader("location", "/elsewhere");
            }
            response.end();
          }),
        );
        const ask = (path: string, expectedStatus?: number) =>
          UnitProbes.live(HOST, {
            type: "http",
            port,
            path,
            ...(expectedStatus === undefined ? {} : { expectedStatus }),
          });
        yield* check(ask("/slow", 204), (actual) =>
          assert.deepStrictEqual(actual, {
            ok: true,
            detail: `GET /slow on port ${port} answered 204.`,
          }),
        );
        yield* check(ask("/slow", 102), (actual) => assert.strictEqual(actual.ok, false));
        yield* check(ask("/moved", 301), (actual) => assert.strictEqual(actual.ok, true));
        // A path that looks like another host is still a path on the unit's own address.
        yield* check(ask("//elsewhere.invalid/x", 301), (actual) =>
          assert.strictEqual(actual.ok, true),
        );
        assert.deepStrictEqual(asked, [
          `${HOST}:${port} /slow`,
          `${HOST}:${port} /slow`,
          `${HOST}:${port} /moved`,
          `${HOST}:${port} //elsewhere.invalid/x`,
        ]);
      }).pipe(Effect.scoped),
  );

  it.live("answers on the status line, reading no body and no more than 8 KiB of headers", () =>
    Effect.gen(function* () {
      const responses = new Set<NodeHttp.ServerResponse>();
      const port = yield* listening(
        NodeHttp.createServer((request, response) => {
          responses.add(response);
          if (request.url === "/huge-headers") {
            response.setHeader("x-padding", "x".repeat(12 * 1024));
            response.end();
            return;
          }
          // An endless body: the answer cannot wait for it.
          response.writeHead(200, { "content-type": "application/octet-stream" });
          const chunk = Buffer.alloc(64 * 1024);
          const pump = () => {
            while (!response.destroyed && response.write(chunk)) {
              // Fills the socket until it pushes back.
            }
          };
          response.on("drain", pump);
          pump();
        }),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const response of responses) response.destroy();
        }),
      );
      const ask = (path: string) =>
        UnitProbes.live(HOST, { type: "http", port, path, probeTimeoutSeconds: 1 });
      yield* check(ask("/endless"), (actual) =>
        assert.deepStrictEqual(actual, {
          ok: true,
          detail: `GET /endless on port ${port} answered 200.`,
        }),
      );
      yield* check(ask("/huge-headers"), (actual) =>
        assert.deepStrictEqual(actual, {
          ok: false,
          detail: `Port ${port} could not be reached (HPE_HEADER_OVERFLOW).`,
        }),
      );
    }).pipe(Effect.scoped),
  );

  it.live("gives up on a server that accepts and never answers, at the check's own timeout", () =>
    Effect.gen(function* () {
      const sockets = new Set<NodeNet.Socket>();
      const port = yield* listening(
        NodeNet.createServer((socket) => {
          sockets.add(socket);
        }),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const socket of sockets) socket.destroy();
        }),
      );
      const answer = yield* UnitProbes.live(HOST, {
        type: "http",
        port,
        path: "/",
        probeTimeoutSeconds: 1,
      });
      assert.deepStrictEqual(answer, {
        ok: false,
        detail: `Port ${port} did not answer within 1 s.`,
      });
    }).pipe(Effect.scoped),
  );
});
