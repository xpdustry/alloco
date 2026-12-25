/**
 * MCP over HTTP at `/v1/mcp` against the seeded fake node on a loopback port, as a client reaches
 * it: a bearer token on every request, sessions that belong to the token that opened them, a 2 MiB
 * body, and tools that call `/v1` with the request's own token.
 */
import { Runtime } from "@alloco/contract";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { freePort } from "@alloco/core/http/TestPorts.ts";
import * as Skills from "@alloco/mcp/SkillResources.ts";
import * as LogFile from "@alloco/runtime/host/LogFile.ts";
import * as McpHttp from "@alloco/server/api/McpHttp.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, describe, it, layer } from "@effect/vitest";
import * as McpClient from "effect/ai/McpClient";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Latch from "effect/Latch";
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

/** Holds the node's `*.slow.*` archive jobs until a test opens it. */
const Archives = Context.Reference<Latch.Latch>("alloco/app/McpHttp.test/Archives", {
  defaultValue: () => Latch.makeUnsafe(true),
});

/** The seeded fake node on its own loopback port, with `settings` for its MCP endpoint. */
const nodeWith = (settings: Layer.Layer<never>, origins: ReadonlyArray<URL> = []) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const port = yield* freePort;
      const dataDir = yield* FakeNode.tempDataDir;
      const archives = yield* Latch.make();
      yield* Layer.build(
        FakeNode.layer({
          port,
          dataDir,
          panelDir: dataDir,
          origins,
          archives: archives.await,
        }).pipe(Layer.provide(settings)),
      );
      return Context.make(Origin, `http://127.0.0.1:${port}`).pipe(
        Context.add(DataDir, dataDir),
        Context.add(Archives, archives),
      );
    }),
  ).pipe(Layer.provideMerge(TestStore.platform), Layer.provideMerge(Client.layer));

/** The node's `http.request` lines for `requestId`, as the statuses they logged. */
const loggedStatuses = Effect.fn("loggedStatuses")(function* (requestId: string) {
  const fs = yield* FileSystem.FileSystem;
  const log = yield* fs.readFileString(`${yield* DataDir}/${LogFile.DIRECTORY}/${LogFile.FILE}`);
  return log
    .split("\n")
    .filter((line) => line.includes('"http.request"') && line.includes(`"${requestId}"`))
    .map((line) => Number(/"status":(\d+)/u.exec(line)?.[1] ?? "0"));
});

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeOperations = Schema.decodeUnknownEffect(Schema.fromJsonString(Runtime.OperationList));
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

/** One JSON-RPC message to `/v1/mcp`, with `headers` beside the MCP ones. */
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

/** The seeded admin's session cookie, and what it does on `/v1`. */
const admin = Effect.gen(function* () {
  const origin = yield* Origin;
  const signedIn = yield* send(
    HttpClientRequest.post(`${origin}/v1/auth/login`).pipe(
      HttpClientRequest.setHeader("origin", origin),
      HttpClientRequest.bodyText(
        '{"username":"admin","password":"alloco-fake-admin"}',
        "application/json",
      ),
    ),
  );
  const cookie = (signedIn.headers["set-cookie"] ?? "").split(";")[0] ?? "";
  const v1 = Effect.fn("v1")(function* (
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
    const answered = yield* v1("POST", "/v1/me/tokens", {
      name: "mcp-http",
      grants: grants === "as-me" ? [] : grants,
      ...(grants === "as-me" ? { followsOwner: true } : {}),
      expiresAt: DateTime.formatIso(DateTime.addDuration(now, expiresIn)),
    });
    assert.strictEqual(answered.status, 201, answered.text);
    const created = yield* Effect.orDie(Effect.flatMap(decodeJson(answered.text), decodeMinted));
    return { id: created.token.id, secret: created.secret };
  });
  const revoke = (id: string) => v1("DELETE", `/v1/me/tokens/${id}`);
  const archiving = Effect.fn("archiving")(function* (tokenId: string) {
    const latest = Effect.gen(function* () {
      const listed = yield* v1("GET", "/v1/operations?limit=1");
      assert.strictEqual(listed.status, 200, listed.text);
      const { operations } = yield* Effect.orDie(decodeOperations(listed.text));
      return operations[0];
    });
    const job = yield* Effect.repeat(latest, {
      until: (op) =>
        op?.kind === "files.helper" && op.actor === `token:${tokenId}` && op.state === "running",
    });
    const state = Effect.gen(function* () {
      const current = yield* latest;
      assert.strictEqual(current?.id, job?.id);
      return current?.state;
    });
    const finish = Effect.gen(function* () {
      const archives = yield* Archives;
      yield* archives.open;
      yield* Effect.repeat(state, { until: (value) => value !== "running" }).pipe(
        Effect.tap((value) => Effect.sync(() => assert.strictEqual(value, "done"))),
        Effect.ensuring(archives.close),
      );
    });
    return { state, finish };
  });
  return { v1, mint, revoke, archiving };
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

    it.effect("leaves a session alone when a wrong secret names its token, logging one line", () =>
      Effect.gen(function* () {
        const { mint } = yield* admin;
        const a = yield* mint("as-me");
        const session = yield* open(a.secret);
        const prefix = a.secret.slice(0, a.secret.indexOf(".") + 1);
        const refused = yield* listing(`${prefix}not-the-secret-${"x".repeat(32)}`, session);
        assert.strictEqual(refused.status, 401);
        const requestId = refused.headers["x-request-id"] ?? "";
        const logged = yield* loggedStatuses(requestId);
        assert.deepStrictEqual(logged, [401]);
        assert.include(refused.text, `urn:alloco:request:${requestId}`);
        assert.strictEqual((yield* listing(a.secret, session)).status, 200);
      }),
    );
  });

  describe("tools", () => {
    it.effect("calls /v1 with each request's own token, two tokens at the same time", () =>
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

    it.effect("serves an MCP client as it connects anywhere: initialize, list, call", () =>
      Effect.gen(function* () {
        const { mint } = yield* admin;
        const token = yield* mint("as-me");
        const origin = yield* Origin;
        // Effect's MCP client stands in for any other here; experimental, as the server side was.
        // @effect-diagnostics-next-line experimentalApiUsage:off
        const connected = McpClient.layerHttp({
          name: "alloco-test",
          version: "0",
          url: `${origin}${McpHttp.PATH}`,
          protocol: McpProtocol.v2025_11_25,
          headers: { authorization: `Bearer ${token.secret}` },
        });
        const services = yield* Layer.build(connected);
        // @effect-diagnostics-next-line experimentalApiUsage:off
        const client = Context.get(services, McpClient.McpClient);
        assert.strictEqual(client.serverInfo?.name, "alloco");
        const tools = yield* client.listTools();
        const overview = tools.find((tool) => tool.name === "alloco_overview");
        assert.isDefined(overview);
        if (overview === undefined) return;
        const result = yield* client.callTool({ tool: overview, arguments: {} });
        assert.notStrictEqual(result.isError, true);
        const content = yield* encodeJson(result.content);
        assert.include(content, "paper");
      }).pipe(Effect.scoped),
    );

    it.effect.each([McpProtocol.v2026_07_28, McpProtocol.v2025_11_25])(
      "publishes agent skills over $protocolVersion with verified digests",
      (protocol) =>
        Effect.gen(function* () {
          const { mint } = yield* admin;
          const token = yield* mint("as-me");
          const origin = yield* Origin;
          // Effect's MCP client stands in for any other here; experimental, as the server side was.
          // @effect-diagnostics-next-line experimentalApiUsage:off
          const connected = McpClient.layerHttp({
            name: "alloco-skills-test",
            version: "0",
            url: `${origin}${McpHttp.PATH}`,
            protocol,
            extensions: { skills: true },
            headers: { authorization: `Bearer ${token.secret}` },
          });
          const services = yield* Layer.build(connected);
          // @effect-diagnostics-next-line experimentalApiUsage:off
          const client = Context.get(services, McpClient.McpClient);
          const skills = yield* client.listSkills();
          const deploy = skills.find((entry) => entry.uri === Skills.DEPLOY_GITHUB_ACTION_URI);
          assert.isDefined(deploy);
          if (deploy === undefined) return;
          assert.strictEqual(deploy.frontmatter.name, "deploy-from-github-actions");
          const fetched = yield* client.getSkill({ uri: Skills.DEPLOY_GITHUB_ACTION_URI });
          assert.deepStrictEqual(fetched, deploy);
          const read = yield* client.readSkillResource({
            skill: deploy,
            uri: Skills.DEPLOY_GITHUB_ACTION_URI,
          });
          assert.strictEqual(read.contents.length, 1);
          const [first] = read.contents;
          assert.isDefined(first);
          if (first === undefined || !("text" in first)) return;
          assert.include(first.text, "xpdustry/alloco");
          assert.include(first.text, "power.update");
        }).pipe(Effect.scoped),
    );

    it.effect("stops waiting when the client goes away, and the operation goes on", () =>
      Effect.gen(function* () {
        const { mint, archiving } = yield* admin;
        const token = yield* mint("as-me");
        const session = yield* open(token.secret);
        const { paper } = yield* seeded(token.secret, session);
        yield* call(token.secret, session, "alloco_files_write", {
          unitId: paper,
          path: "/data/gone.txt",
          version: "new",
          content: "x",
        });
        const waiting = yield* Effect.forkChild(
          call(token.secret, session, "alloco_files_edit", {
            unitId: paper,
            edit: {
              op: "compress",
              sources: ["/data/gone.txt"],
              archive: "/data/gone.slow.tar.gz",
              replace: false,
            },
            waitMs: 30_000,
          }),
        );
        const archive = yield* archiving(token.id);
        yield* Fiber.interrupt(waiting);
        const left = yield* archive.state;
        assert.strictEqual(left, "running", "leaving cancels nothing");
        yield* archive.finish;
        assert.strictEqual((yield* listing(token.secret, session)).status, 200, "session lives");
      }),
    );

    it.effect("ends a wait on the token's revocation, not when the wait is over", () =>
      Effect.gen(function* () {
        const { mint, revoke, archiving } = yield* admin;
        const token = yield* mint("as-me");
        const session = yield* open(token.secret);
        const { paper } = yield* seeded(token.secret, session);
        yield* call(token.secret, session, "alloco_files_write", {
          unitId: paper,
          path: "/data/revoked.txt",
          version: "new",
          content: "x",
        });
        const waiting = yield* Effect.forkChild(
          call(token.secret, session, "alloco_files_edit", {
            unitId: paper,
            edit: {
              op: "compress",
              sources: ["/data/revoked.txt"],
              archive: "/data/revoked.slow.tar.gz",
              replace: false,
            },
            waitMs: 30_000,
          }),
        );
        const archive = yield* archiving(token.id);
        yield* revoke(token.id);
        const answered = yield* Fiber.join(waiting);
        const job = yield* archive.state;
        assert.strictEqual(job, "running");
        assert.isFalse(answered.isError, answered.text);
        const snapshot = yield* Effect.orDie(decodeJson(answered.text));
        assert.include(
          answered.text,
          Predicate.hasProperty(snapshot, "operation") ? "is still running" : "could not be read",
        );
        assert.include(answered.text, "do not send the request again");
        assert.strictEqual((yield* listing(token.secret, session)).status, 401);
        yield* archive.finish;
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

    it.effect("takes an initialize of at most 64 KiB, even with a 2026-07-28 header", () =>
      Effect.gen(function* () {
        const { mint } = yield* admin;
        const token = yield* mint("as-me");
        const padded = { ...INITIALIZE, params: { ...INITIALIZE.params, pad: "a".repeat(70_000) } };
        const refused = yield* mcp(padded, bearer(token.secret));
        assert.strictEqual(refused.status, 413);
        assert.isUndefined(refused.headers["mcp-session-id"]);
        const spoofed = yield* mcp(padded, {
          ...bearer(token.secret),
          "mcp-protocol-version": McpProtocol.v2026_07_28.protocolVersion,
        });
        assert.strictEqual(spoofed.status, 413);
        assert.isUndefined(spoofed.headers["mcp-session-id"]);
        const small = { ...INITIALIZE, params: { ...INITIALIZE.params, pad: "a".repeat(60_000) } };
        assert.strictEqual((yield* mcp(small, bearer(token.secret))).status, 200);
      }),
    );

    it.effect("leaves Effect's JSON-RPC errors as they are, with a request ID and no-store", () =>
      Effect.gen(function* () {
        const { mint } = yield* admin;
        const token = yield* mint("as-me");
        const unknown = yield* listing(token.secret, UNKNOWN_SESSION);
        assert.strictEqual(unknown.status, 404);
        assert.include(unknown.text, '"jsonrpc":"2.0"');
        assert.isDefined(unknown.headers["x-request-id"]);
        assert.strictEqual(unknown.headers["cache-control"], "no-store");
        const origin = yield* Origin;
        const wrongAccept = yield* send(
          HttpClientRequest.post(`${origin}${McpHttp.PATH}`).pipe(
            HttpClientRequest.setHeaders({ ...bearer(token.secret), accept: "text/html" }),
            HttpClientRequest.bodyText("{}", "application/json"),
          ),
        );
        assert.strictEqual(wrongAccept.status, 406);
        assert.include(wrongAccept.text, '"jsonrpc":"2.0"');
      }),
    );
  });
});

// A node of its own: no slow job of another test holds the unit while this one waits.
layer(nodeWith(Layer.empty), { excludeTestServices: true })("labs/node/McpHttp responses", (it) => {
  it.effect(
    "logs and marks what is really sent: a 202, and a 404 for a session ended mid-call",
    () =>
      Effect.gen(function* () {
        const { mint, archiving } = yield* admin;
        const token = yield* mint("as-me");
        const opened = yield* mcp(INITIALIZE, bearer(token.secret));
        const session = opened.headers["mcp-session-id"] ?? "";
        const noted = yield* mcp(
          { jsonrpc: "2.0", method: "notifications/initialized" },
          bearer(token.secret, session),
        );
        assert.strictEqual(noted.status, 202);
        const { paper } = yield* seeded(token.secret, session);
        yield* call(token.secret, session, "alloco_files_write", {
          unitId: paper,
          path: "/data/ended.txt",
          version: "new",
          content: "x",
        });
        const waiting = yield* Effect.forkChild(
          mcp(
            {
              jsonrpc: "2.0",
              id: 9,
              method: "tools/call",
              params: {
                name: "alloco_files_edit",
                arguments: {
                  unitId: paper,
                  edit: {
                    op: "compress",
                    sources: ["/data/ended.txt"],
                    archive: "/data/ended.slow.tar.gz",
                    replace: false,
                  },
                  waitMs: 30_000,
                },
              },
            },
            bearer(token.secret, session),
          ),
        );
        const archive = yield* archiving(token.id);
        assert.strictEqual((yield* mcp({}, bearer(token.secret, session), "DELETE")).status, 204);
        const ended = yield* Fiber.join(waiting);
        assert.strictEqual(ended.status, 404);
        yield* archive.finish;
        for (const sent of [noted, ended]) {
          const requestId = sent.headers["x-request-id"] ?? "";
          assert.notStrictEqual(requestId, "");
          assert.strictEqual(sent.headers["cache-control"], "no-store");
          assert.strictEqual(sent.headers["x-content-type-options"], "nosniff");
          const logged = yield* loggedStatuses(requestId);
          assert.deepStrictEqual(logged, [sent.status]);
        }
      }),
  );
});

const ORIGINS = [new URL("https://extra.example:4443"), new URL("http://lan.example:8080")];

layer(nodeWith(Layer.empty, ORIGINS), { excludeTestServices: true })(
  "labs/node/McpHttp links",
  (it) => {
    it.effect("links to the node as the client reached it", () =>
      Effect.gen(function* () {
        const { mint, v1 } = yield* admin;
        const named = yield* v1("PUT", "/v1/node/gateway/panel-hostname", {
          hostname: "panel.example.test",
        });
        assert.strictEqual(named.status, 200, named.text);
        const token = yield* mint("as-me");
        const origin = yield* Origin;
        const loopback = new URL(origin).host;
        for (const [host, expected] of [
          ["Panel.Example.TEST", "https://panel.example.test/"],
          ["EXTRA.example:4443", "https://extra.example:4443/"],
          ["lan.example:8080", "http://lan.example:8080/"],
          [loopback, `${origin}/`],
        ] as const) {
          const at = { host };
          const opened = yield* mcp(INITIALIZE, { ...bearer(token.secret), ...at });
          assert.strictEqual(opened.status, 200, `${host}: ${opened.text}`);
          const session = opened.headers["mcp-session-id"] ?? "";
          const answered = yield* mcp(
            {
              jsonrpc: "2.0",
              id: 5,
              method: "tools/call",
              params: { name: "alloco_token_extend_url", arguments: { add: ["node.settings"] } },
            },
            { ...bearer(token.secret, session), ...at },
          );
          assert.include(answered.text, `${expected}account/tokens/`, host);
        }
      }),
    );
  },
);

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

    it.effect("keeps a busy session while others open past the cap, and delivers its result", () =>
      Effect.gen(function* () {
        const { mint, archiving } = yield* admin;
        const a = yield* mint("as-me");
        const b = yield* mint("as-me");
        const busy = yield* open(a.secret);
        const { paper } = yield* seeded(a.secret, busy);
        yield* call(a.secret, busy, "alloco_files_write", {
          unitId: paper,
          path: "/data/busy.txt",
          version: "new",
          content: "x",
        });
        const waiting = yield* Effect.forkChild(
          call(a.secret, busy, "alloco_files_edit", {
            unitId: paper,
            edit: {
              op: "compress",
              sources: ["/data/busy.txt"],
              archive: "/data/busy.slow.tar.gz",
              replace: false,
            },
            waitMs: 30_000,
          }),
        );
        const archive = yield* archiving(a.id);
        yield* Effect.forEach(Arr.range(1, CAP * 2), () => open(b.secret), { concurrency: 1 });
        yield* archive.finish;
        const answered = yield* Fiber.join(waiting);
        assert.isFalse(answered.isError, answered.text);
        assert.include(answered.text, '"state":"done"');
      }),
    );
  },
);

/** The node on `port` with `dataDir` until its scope closes. */
const restartable = (port: number, dataDir: string, seed?: "none") =>
  Layer.build(FakeNode.layer({ port, dataDir, panelDir: dataDir, seed }));

describe("labs/node/McpHttp restart", () => {
  it.live("forgets its sessions on a restart, and opens new ones for the same token", () =>
    Effect.gen(function* () {
      const port = yield* freePort;
      const dataDir = yield* FakeNode.tempDataDir;
      const restarted = Effect.gen(function* () {
        const before = yield* Effect.gen(function* () {
          yield* restartable(port, dataDir);
          const { mint } = yield* admin;
          const token = yield* mint("as-me");
          const session = yield* open(token.secret);
          return { token: token.secret, session };
        }).pipe(Effect.scoped);
        yield* restartable(port, dataDir, "none");
        assert.strictEqual((yield* listing(before.token, before.session)).status, 404);
        const session = yield* open(before.token);
        assert.strictEqual((yield* listing(before.token, session)).status, 200);
      });
      yield* Effect.provideService(restarted, Origin, `http://127.0.0.1:${port}`);
    }).pipe(Effect.scoped, Effect.provide([TestStore.platform, Client.layer])),
  );
});
