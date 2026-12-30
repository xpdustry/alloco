/**
 * MCP over HTTP at `/api/mcp` against the seeded fake node on a loopback port, as a client reaches
 * it: a bearer token on every request, sessions that belong to the token that opened them, a 2 MiB
 * body, and tools that call `/api` with the request's own token.
 */
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { freePort } from "@alloco/core/http/TestPorts.ts";
import * as McpHttp from "@alloco/server/api/McpHttp.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as FakeNode from "#FakeNode.ts";

const Origin = Context.Reference<string>("alloco/app/McpHttp.test/Origin", {
  defaultValue: () => "",
});
const DataDir = Context.Reference<string>("alloco/app/McpHttp.test/DataDir", {
  defaultValue: () => "",
});

/** The seeded fake node on its own loopback port, with `settings` for its MCP endpoint. */
const nodeWith = (settings: Layer.Layer<never>, origins: ReadonlyArray<URL> = []) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const port = yield* freePort;
      const dataDir = yield* FakeNode.tempDataDir;
      yield* Layer.build(
        FakeNode.layer({
          port,
          dataDir,
          panelDir: dataDir,
          origins,
        }).pipe(Layer.provide(settings)),
      );
      return Context.make(Origin, `http://127.0.0.1:${port}`).pipe(Context.add(DataDir, dataDir));
    }),
  ).pipe(Layer.provideMerge(TestStore.platform), Layer.provideMerge(Client.layer));

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const decodeMinted = Schema.decodeUnknownEffect(
  Schema.Struct({ secret: Schema.String, token: Schema.Struct({ id: Schema.String }) }),
);

interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}

const send = Effect.fn("send")(function* (request: HttpClientRequest.HttpClientRequest) {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.execute(request);
  const answer: Answer = {
    status: response.status,
    headers: response.headers,
    text: yield* response.text,
  };
  return answer;
});

/** An ID no session has. */
const UNKNOWN_SESSION = "00000000-0000-4000-8000-000000000000";

const ACCEPT = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

/** One JSON-RPC message to `/api/mcp`, with `headers` beside the MCP ones. */
const mcp = Effect.fn("mcp")(function* (
  message: unknown,
  headers: Readonly<Record<string, string>>,
  method: "POST" | "DELETE" = "POST",
) {
  const origin = yield* Origin;
  const body = yield* Effect.orDie(encodeJson(message));
  const request = HttpClientRequest.make(method)(`${origin}${McpHttp.PATH}`).pipe(
    HttpClientRequest.setHeaders({ ...ACCEPT, ...headers }),
    method === "POST" ? HttpClientRequest.bodyText(body, "application/json") : (same) => same,
  );
  return yield* send(request);
});

const bearer = (token: string, session?: string) => ({
  authorization: `Bearer ${token}`,
  ...(session === undefined ? {} : { "mcp-session-id": session }),
});

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "McpHttp.test", version: "1" },
  },
};

/** A session of `token`, initialized. */
const open = Effect.fn("open")(function* (token: string) {
  const opened = yield* mcp(INITIALIZE, bearer(token));
  assert.strictEqual(opened.status, 200, opened.text);
  const session = opened.headers["mcp-session-id"] ?? "";
  yield* mcp({ jsonrpc: "2.0", method: "notifications/initialized" }, bearer(token, session));
  return session;
});

const listing = (token: string, session: string) =>
  mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }, bearer(token, session));

/** A tool's answer: its text, and whether it is an error. */
const call = Effect.fn("call")(function* (
  token: string,
  session: string,
  name: string,
  args: object,
) {
  const answered = yield* mcp(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } },
    bearer(token, session),
  );
  assert.strictEqual(answered.status, 200, answered.text);
  const message = yield* Effect.orDie(decodeJson(answered.text));
  const result = Predicate.hasProperty(message, "result") ? message.result : undefined;
  const content = Predicate.hasProperty(result, "content") ? result.content : [];
  const first = Array.isArray(content) ? content[0] : undefined;
  return {
    isError: Predicate.hasProperty(result, "isError") && result.isError === true,
    text: Predicate.hasProperty(first, "text") && Predicate.isString(first.text) ? first.text : "",
  };
});

/** The seeded admin's session cookie, and what it does on `/api`. */
const admin = Effect.gen(function* () {
  const origin = yield* Origin;
  const signedIn = yield* send(
    HttpClientRequest.post(`${origin}/api/auth/login`).pipe(
      HttpClientRequest.setHeader("origin", origin),
      HttpClientRequest.bodyText(
        '{"username":"admin","password":"alloco-fake-admin"}',
        "application/json",
      ),
    ),
  );
  const cookie = (signedIn.headers["set-cookie"] ?? "").split(";")[0] ?? "";
  const call = Effect.fn("call")(function* (
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
  ) {
    const text = body === undefined ? undefined : yield* Effect.orDie(encodeJson(body));
    return yield* send(
      HttpClientRequest.make(method)(`${origin}${path}`).pipe(
        HttpClientRequest.setHeaders({ cookie, origin }),
        text === undefined ? (same) => same : HttpClientRequest.bodyText(text, "application/json"),
      ),
    );
  });
  /** A token of the admin's: as the admin, or with `grants` only. */
  const mint = Effect.fn("mint")(function* (
    grants: ReadonlyArray<object> | "as-me",
    expiresIn = Duration.days(30),
  ) {
    const now = yield* DateTime.now;
    const answered = yield* call("POST", "/api/me/tokens", {
      name: "mcp-http",
      grants: grants === "as-me" ? [] : grants,
      ...(grants === "as-me" ? { followsOwner: true } : {}),
      expiresAt: DateTime.formatIso(DateTime.addDuration(now, expiresIn)),
    });
    assert.strictEqual(answered.status, 201, answered.text);
    const created = yield* Effect.orDie(Effect.flatMap(decodeJson(answered.text), decodeMinted));
    return { id: created.token.id, secret: created.secret };
  });
  const revoke = (id: string) => call("DELETE", `/api/me/tokens/${id}`);
  return { call, mint, revoke };
});

/** The project and the paper game the fake node seeds, read through `token`. */
const seeded = Effect.fn("seeded")(function* (token: string, session: string) {
  const overview = yield* call(token, session, "alloco_overview", {});
  const project = /"(prj_[0-9a-z]+)"/u.exec(overview.text)?.[1] ?? "";
  const paper = /"id":"(unt_[0-9a-z]+)","name":"paper"/u.exec(overview.text)?.[1] ?? "";
  assert.notStrictEqual(paper, "", overview.text);
  return { project, paper };
});

layer(nodeWith(Layer.empty), { excludeTestServices: true })("labs/node/McpHttp", (it) => {
  describe("who may call", () => {
    it.effect("answers 401 with WWW-Authenticate without a valid bearer, a cookie or not", () =>
      Effect.gen(function* () {
        const { mint } = yield* admin;
        const token = yield* mint("as-me");
        const session = yield* open(token.secret);
        const cookie = "alloco_session=ses_01m83gn9e8ef7bz15dxksj99sv.x";
        for (const [label, headers] of [
          ["none", {}],
          ["cookie only", { cookie }],
          ["cookie and bad bearer", { cookie, authorization: "Bearer alloco_tok_nope" }],
          ["session but no bearer", { "mcp-session-id": session }],
        ] as const) {
          for (const method of ["POST", "DELETE"] as const) {
            const refused = yield* mcp(INITIALIZE, headers, method);
            assert.strictEqual(refused.status, 401, `${label} ${method}`);
            assert.strictEqual(refused.headers["www-authenticate"], 'Bearer realm="alloco"');
          }
        }
        // The session was left alone.
        assert.strictEqual((yield* listing(token.secret, session)).status, 200);
      }),
    );

    it.effect("refuses an expired token, and a revoked one on its live session", () =>
      Effect.gen(function* () {
        const { mint, revoke } = yield* admin;
        const brief = yield* mint("as-me", Duration.seconds(2));
        const session = yield* open(brief.secret);
        // oxlint-disable-next-line alloco/no-real-time-wait-in-tests -- the node runs on the real clock: a token expires only as real time passes.
        yield* Effect.sleep("2500 millis");
        assert.strictEqual((yield* listing(brief.secret, session)).status, 401);
        const token = yield* mint("as-me");
        const live = yield* open(token.secret);
        yield* revoke(token.id);
        const refused = yield* listing(token.secret, live);
        assert.strictEqual(refused.status, 401);
        assert.notInclude(refused.text, token.secret);
      }),
    );

    it.effect("refuses a foreign Origin, and takes the node's own", () =>
      Effect.gen(function* () {
        const { mint } = yield* admin;
        const token = yield* mint("as-me");
        const origin = yield* Origin;
        const foreign = yield* mcp(INITIALIZE, {
          ...bearer(token.secret),
          origin: "https://evil.example",
        });
        assert.strictEqual(foreign.status, 403);
        const own = yield* mcp(INITIALIZE, { ...bearer(token.secret), origin });
        assert.strictEqual(own.status, 200, own.text);
        for (const method of ["GET", "PUT"] as const) {
          const other = yield* send(
            HttpClientRequest.make(method)(`${origin}${McpHttp.PATH}`).pipe(
              HttpClientRequest.setHeaders({ ...ACCEPT, ...bearer(token.secret), origin }),
            ),
          );
          assert.strictEqual(other.status, 405, `${method}: ${other.text}`);
        }
      }),
    );
  });

  describe("sessions", () => {
    it.effect("gives another token's session the 404 of an unknown one, POST and DELETE", () =>
      Effect.gen(function* () {
        const { mint } = yield* admin;
        const a = yield* mint("as-me");
        const b = yield* mint("as-me");
        const session = yield* open(a.secret);
        const unknown = yield* listing(b.secret, UNKNOWN_SESSION);
        const used = yield* listing(b.secret, session);
        assert.strictEqual(used.status, 404);
        assert.strictEqual(used.text, unknown.text);
        const ended = yield* mcp({}, bearer(b.secret, session), "DELETE");
        assert.strictEqual(ended.status, 404);
        assert.strictEqual((yield* listing(a.secret, session)).status, 200, "still A's");
        assert.strictEqual((yield* mcp({}, bearer(a.secret, session), "DELETE")).status, 204);
        assert.strictEqual((yield* listing(a.secret, session)).status, 404);
      }),
    );

    it.effect("knows a session only by the ID its own token got, whole", () =>
      Effect.gen(function* () {
        const { mint } = yield* admin;
        const a = yield* mint("as-me");
        const b = yield* mint("as-me");
        const session = yield* open(a.secret);
        const theirs = yield* open(b.secret);
        const dot = session.lastIndexOf(".");
        assert.isAbove(dot, 0, session);
        assert.match(session, /^[\x21-\x7e]+$/u, "visible ASCII");
        const effectId = session.slice(0, dot);
        const forged = [
          effectId,
          `${effectId}.${theirs.slice(theirs.lastIndexOf(".") + 1)}`,
          session.slice(0, -4),
          `${effectId}.garbage`,
          `${effectId}.`,
          `.${session.slice(dot + 1)}`,
        ];
        const unknown = yield* listing(a.secret, UNKNOWN_SESSION);
        for (const id of forged) {
          for (const token of [a.secret, b.secret]) {
            const answered = yield* listing(token, id);
            assert.strictEqual(answered.status, 404, id);
            assert.strictEqual(answered.text, unknown.text, id);
          }
        }
        assert.strictEqual((yield* listing(b.secret, session)).status, 404, "B with A's ID");
        assert.strictEqual((yield* listing(a.secret, session)).status, 200, "still A's");
      }),
    );
  });

  describe("tools", () => {
    it.effect("calls /api with each request's own token, two tokens at the same time", () =>
      Effect.gen(function* () {
        const { mint } = yield* admin;
        const writer = yield* mint("as-me");
        const writing = yield* open(writer.secret);
        const { project, paper } = yield* seeded(writer.secret, writing);
        const reader = yield* mint([{ scope: `project:${project}`, permission: "files.read" }]);
        const reading = yield* open(reader.secret);
        const write = (token: string, session: string, path: string) =>
          call(token, session, "alloco_files_write", {
            unitId: paper,
            path,
            version: "new",
            content: "x",
          });
        const answers = yield* Effect.forEach(
          Arr.range(1, 8),
          (n) =>
            Effect.all(
              [
                write(reader.secret, reading, `/data/r${n}.txt`),
                write(writer.secret, writing, `/data/w${n}.txt`),
              ],
              { concurrency: "unbounded" },
            ),
          { concurrency: "unbounded" },
        );
        for (const [read, written] of answers) {
          assert.isTrue(read.isError, read.text);
          assert.include(read.text, '"status":403');
          assert.isFalse(written.isError, written.text);
        }
        const listed = yield* call(writer.secret, writing, "alloco_files_list", {
          unitId: paper,
          path: "/data",
        });
        assert.notInclude(listed.text, "r1.txt");
        assert.include(listed.text, "w8.txt");
      }),
    );
  });

  describe("bodies and errors", () => {
    it.effect("answers 413 past 2 MiB, with a Content-Length or without one", () =>
      Effect.gen(function* () {
        const { mint } = yield* admin;
        const token = yield* mint("as-me");
        const session = yield* open(token.secret);
        const origin = yield* Origin;
        const big = `{"x":"${"a".repeat(3 * 1024 * 1024)}"}`;
        const request = HttpClientRequest.post(`${origin}${McpHttp.PATH}`).pipe(
          HttpClientRequest.setHeaders({ ...ACCEPT, ...bearer(token.secret, session) }),
        );
        const sized = yield* send(HttpClientRequest.bodyText(request, big, "application/json"));
        assert.strictEqual(sized.status, 413);
        const chunked = yield* send(
          HttpClientRequest.bodyStream(request, Stream.make(new TextEncoder().encode(big)), {
            contentType: "application/json",
          }),
        );
        assert.strictEqual(chunked.status, 413);
        assert.strictEqual((yield* listing(token.secret, session)).status, 200);
      }),
    );

    it.effect(
      "keeps no session opened with more than 64 KiB, whatever version its header says",
      () =>
        Effect.gen(function* () {
          const { mint } = yield* admin;
          const token = yield* mint("as-me");
          const padded = {
            ...INITIALIZE,
            params: {
              ...INITIALIZE.params,
              clientInfo: { name: "x".repeat(65 * 1024), version: "1" },
            },
          };
          for (const headers of [{}, { "mcp-protocol-version": "2026-07-28" }]) {
            const refused = yield* mcp(padded, { ...bearer(token.secret), ...headers });
            assert.strictEqual(refused.status, 413, refused.text);
            assert.isUndefined(refused.headers["mcp-session-id"]);
          }
        }),
    );
  });
});

const CAP = 4;

layer(nodeWith(Layer.succeed(McpHttp.MaxSessions, CAP)), { excludeTestServices: true })(
  "labs/node/McpHttp at the cap",
  (it) => {
    it.effect("ends one idle session per opening at the cap, the least recently used", () =>
      Effect.gen(function* () {
        const { mint } = yield* admin;
        const a = yield* mint("as-me");
        const b = yield* mint("as-me");
        const first = yield* Effect.forEach(Arr.range(1, CAP), () => open(a.secret), {
          concurrency: 1,
        });
        const statuses = (sessions: ReadonlyArray<string>) =>
          Effect.forEach(
            sessions,
            (id) => Effect.map(listing(a.secret, id), (sent) => sent.status),
            {
              concurrency: 1,
            },
          );
        const before = yield* statuses(first);
        assert.deepStrictEqual(before, [200, 200, 200, 200]);
        const fifth = yield* open(b.secret);
        assert.strictEqual((yield* listing(b.secret, fifth)).status, 200);
        const once = yield* statuses(first);
        assert.deepStrictEqual(once, [404, 200, 200, 200]);
        // Reading the first ones made them recent: the fifth is now the least recently used.
        const sixth = yield* open(b.secret);
        assert.strictEqual((yield* listing(b.secret, fifth)).status, 404);
        const twice = yield* statuses(first);
        assert.deepStrictEqual(twice, [404, 200, 200, 200]);
        assert.strictEqual((yield* listing(b.secret, sixth)).status, 200);
      }),
    );
  },
);
