import {
  Access,
  Backups,
  Catalog,
  Console,
  Events,
  Ids,
  Runtime,
  SESSION_COOKIE,
  System,
} from "@alloco/contract";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import {
  Cookies,
  HttpEffect,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  type HttpServerResponse,
} from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import { Authorizer } from "#access/Authorizer.ts";
import { ADMIN } from "#access/TestAccess.ts";
import * as Builds from "#builds/Builds.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestSystem from "#system/TestSystem.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";
import * as UnitChanges from "#units/UnitChanges.ts";

import * as Router from "./Router.ts";

export const PORT = 4180;
const WORKER_IMAGE = "alloco/alloco:1";
export const HOST = `127.0.0.1:${PORT}`;
export const ORIGIN = `http://${HOST}`;

export const isCursor = Schema.is(Events.Cursor);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
export const as =
  <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  (input: unknown) =>
    Schema.decodeUnknownEffect(schema)(input).pipe(Effect.orDie);

export const bodyAs = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  Effect.flatMap((sent: Sent) => as(schema)(sent.json));

export const asUnit = <E, R>(call: Effect.Effect<Sent, E, R>) =>
  call.pipe(
    bodyAs(Catalog.UnitChange),
    Effect.map((change) => change.unit),
  );

export const Problem = Schema.Struct({
  type: Schema.String,
  title: Schema.String,
  status: Schema.Int,
});
export const Created = Schema.Struct({ secret: Schema.String, token: Access.AgentToken });

export interface Request {
  readonly method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly json?: unknown;
  readonly text?: string;
  readonly bytes?: Uint8Array;
  readonly stream?: ReadableStream<Uint8Array>;
  readonly cookie?: string;
  readonly bearer?: string;
  /** `false` omits `Origin`; cookie mutations default to `ORIGIN`. */
  readonly origin?: string | false;
  readonly host?: string;
  readonly remoteAddress?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface Sent {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly response: HttpServerResponse.HttpServerResponse;
  readonly json: unknown;
  readonly bytes: Uint8Array;
}

const when = <A>(value: A | undefined, render: (present: A) => string) =>
  value === undefined ? undefined : render(value);

const originOf = (request: Request) => {
  if (request.origin === false) return undefined;
  const method = request.method ?? "GET";
  const cookieMutation = method !== "GET" && method !== "HEAD" && request.bearer === undefined;
  return request.origin ?? (cookieMutation ? ORIGIN : undefined);
};

const headersOf = (request: Request): Record<string, string> =>
  Record.filter(
    {
      host: request.host ?? HOST,
      "content-type":
        request.json !== undefined
          ? "application/json"
          : (when(request.text, () => "text/plain") ??
            when(request.bytes ?? request.stream, () => "application/octet-stream")),
      cookie: when(request.cookie, (cookie) => `${SESSION_COOKIE}=${cookie}`),
      authorization: when(request.bearer, (bearer) => `Bearer ${bearer}`),
      origin: originOf(request),
      ...request.headers,
    },
    Predicate.isNotUndefined,
  );

export const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const answerText = (json: unknown) =>
  encodeJson(json).pipe(
    Effect.orDie,
    Effect.map((text) =>
      text.replaceAll(/urn:alloco:request:[0-9a-z]+/gu, "urn:alloco:request:<id>"),
    ),
  );

export const harnessOf = Effect.fn("Api.harnessOf")(function* <E, R, DA, DE, DR>(
  routes: Layer.Layer<never, E, R>,
  domain: Layer.Layer<DA, DE, DR>,
) {
  const logged = yield* Ref.make<ReadonlyArray<string>>([]);
  const logger = Layer.succeed(
    Logger,
    Logger.of({
      emit: (event, fields) =>
        Effect.flatMap(encodeJson({ event, ...fields }).pipe(Effect.orDie), (line) =>
          Ref.update(logged, (all) => [...all, line]),
        ),
    }),
  );
  const broker = yield* ConsoleBroker;
  const app = yield* HttpRouter.toHttpEffect(
    routes.pipe(
      Layer.provide(logger),
      Layer.provide(HttpServer.layerServices),
      Layer.provide(domain),
    ),
  );

  const webOf = Effect.fn("Api.webOf")(function* (path: string, request: Request) {
    const body =
      request.json !== undefined
        ? yield* encodeJson(request.json).pipe(Effect.orDie)
        : (request.text ?? request.bytes);
    const method = request.method ?? "GET";
    return new globalThis.Request(`${ORIGIN}${path}`, {
      method,
      headers: headersOf(request),
      ...(body === undefined ? {} : { body }),
      ...(request.stream === undefined ? {} : { body: request.stream, duplex: "half" }),
    });
  });

  const sentOf = Effect.fn("Api.sentOf")(function* (
    response: HttpServerResponse.HttpServerResponse,
  ) {
    const bytes = response.body._tag === "Uint8Array" ? response.body.body : new Uint8Array();
    const text = new TextDecoder().decode(bytes);
    const json =
      text === "" ? null : yield* decodeJson(text).pipe(Effect.orElseSucceed(() => text));
    const sent: Sent = {
      status: response.status,
      headers: response.headers,
      response,
      json,
      bytes,
    };
    return sent;
  });

  const send = Effect.fn("Api.send")(function* (path: string, request: Request = {}) {
    const method = request.method ?? "GET";
    const web = yield* webOf(path, request);
    const answered = yield* Deferred.make<HttpServerResponse.HttpServerResponse>();
    const serverRequest =
      request.remoteAddress === undefined
        ? HttpServerRequest.fromWeb(web)
        : new Proxy(HttpServerRequest.fromWeb(web), {
            get: (target, key) =>
              key === "remoteAddress"
                ? Option.some(request.remoteAddress)
                : Reflect.get(target, key, target),
          });
    yield* HttpEffect.toHandled(app, (_request, response) =>
      Deferred.succeed(
        answered,
        method === "HEAD" ? response : HttpEffect.scopeTransferToStream(response),
      ),
    ).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, serverRequest),
      // Refusals write their response before re-raising for server logging.
      Effect.exit,
    );
    return yield* Effect.flatMap(Deferred.await(answered), sentOf);
  });

  const connect = Effect.fn("Api.connect")(function* (path: string, request: Request = {}) {
    const web = yield* webOf(path, {
      ...request,
      origin: request.origin ?? (request.cookie === undefined ? false : ORIGIN),
      headers: { upgrade: "websocket", connection: "Upgrade", ...request.headers },
    });
    const client = yield* socketPair();
    const answered = yield* Deferred.make<HttpServerResponse.HttpServerResponse>();
    const upgraded: HttpServerRequest.HttpServerRequest = new Proxy(
      HttpServerRequest.fromWeb(web),
      {
        get: (target, key) =>
          key === "upgrade" ? client.upgrade : Reflect.get(target, key, target),
      },
    );
    const handled = yield* HttpEffect.toHandled(app, (_request, response) =>
      Deferred.succeed(answered, response),
    ).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, upgraded),
      Effect.exit,
      Effect.forkScoped,
    );
    /** Resolves once the request is over, its scope's finalizers run. */
    const done = Effect.asVoid(Fiber.await(handled));
    const opened = yield* Effect.raceFirst(
      Effect.as(Deferred.await(client.opened), true),
      Effect.as(Deferred.await(answered), false),
    );
    if (opened) return { sent: undefined, client: client.end, done };
    const sent = yield* Effect.flatMap(Deferred.await(answered), sentOf);
    return { sent, client: undefined, done };
  });

  // Shortcuts for the cookie requests most tests make. Keep send(path, options) for raw requests.
  const http = Object.assign(send, {
    get: (path: string, cookie: string) => send(path, { cookie }),
    post: (path: string, cookie: string, json?: unknown) =>
      send(path, { method: "POST", cookie, json }),
    put: (path: string, cookie: string, json: unknown) =>
      send(path, { method: "PUT", cookie, json }),
    patch: (path: string, cookie: string, json: unknown) =>
      send(path, { method: "PATCH", cookie, json }),
    delete: (path: string, cookie: string) => send(path, { method: "DELETE", cookie }),
  });
  return { send: http, connect, broker, logged: Ref.get(logged) };
});

export const ROUTER_OPTIONS = { port: PORT, origins: [] };

/** The node's routes as the harness wires them, answering for loopback `port`. */
export const routesOn = (port: number) =>
  Router.layer({ ...ROUTER_OPTIONS, port }).pipe(
    Layer.provide(
      UnitChanges.layer({ workerImage: WORKER_IMAGE }).pipe(Layer.provideMerge(Builds.layer)),
    ),
  );

export const routes = routesOn(PORT);

export const harness = harnessOf(routes, TestSystem.layer());

export const harnessWithAuthorizer = (authorizer: Layer.Layer<Authorizer, never, Authorizer>) =>
  harnessOf(routes.pipe(Layer.provide(authorizer)), TestSystem.layer());

const decodeFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(Console.ConsoleServerFrame));

export interface Closed {
  readonly code: number;
  readonly reason: string | undefined;
}

export interface Client {
  readonly next: Effect.Effect<Console.ConsoleServerFrame, Closed>;
  readonly say: (frame: unknown) => Effect.Effect<void>;
  /** The next frame as the server wrote it, text or bytes. */
  readonly frame: Effect.Effect<string | Uint8Array, Closed>;
  /** Sends text or bytes as given. */
  readonly put: (chunk: string | Uint8Array) => Effect.Effect<void>;
  /** Closes the client's side with `code`, as a peer that leaves does. */
  readonly leave: (code?: number) => Effect.Effect<void>;
}

type Item = string | Uint8Array | Closed;

const isClosed = (item: Item): item is Closed =>
  typeof item === "object" && !(item instanceof Uint8Array);

const textOf = (chunk: string | Uint8Array) =>
  typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);

export const socketPair = Effect.fn("Api.socketPair")(function* (capacity?: number) {
  const toServer = yield* Queue.unbounded<Item>();
  const toClient = yield* capacity === undefined
    ? Queue.unbounded<Item>()
    : Queue.bounded<Item>(capacity);
  const opened = yield* Deferred.make<void>();
  const socket = Socket.make({
    reader: Effect.succeed({
      pull: Effect.flatMap(Queue.take(toServer), (item) =>
        isClosed(item)
          ? Effect.fail(
              Socket.SocketError.make({
                reason: Socket.SocketCloseError.make({ code: item.code }),
              }),
            )
          : Effect.succeed([item] as const),
      ),
      upgrade: Socket.SocketUpgradeError.unsupported,
    }),
    writer: Effect.succeed({
      write: (chunk) =>
        Queue.offer(
          toClient,
          Socket.isCloseEvent(chunk) ? { code: chunk.code, reason: chunk.reason } : chunk,
        ),
      writeAll: (chunks) => Effect.asVoid(Queue.offerAll(toClient, chunks)),
    }),
  });
  const frame = Queue.take(toClient).pipe(
    Effect.filterOrFail(
      (item): item is string | Uint8Array => !isClosed(item),
      (item): Closed => (isClosed(item) ? item : { code: 1006, reason: undefined }),
    ),
  );
  const end: Client = {
    next: Effect.flatMap(frame, (chunk) => Effect.orDie(decodeFrame(textOf(chunk)))),
    say: (said) =>
      Effect.flatMap(
        typeof said === "string" ? Effect.succeed(said) : Effect.orDie(encodeJson(said)),
        (text) => Queue.offer(toServer, text),
      ),
    frame,
    put: (chunk) => Effect.asVoid(Queue.offer(toServer, chunk)),
    leave: (code = 1000) => Effect.asVoid(Queue.offer(toServer, { code, reason: undefined })),
  };
  return { upgrade: Effect.as(Deferred.succeed(opened, undefined), socket), opened, end };
});

/**
 * Response headers that differ between any two answers: when it was sent, which request it was,
 * and the length of a body naming IDs of other lengths. Anything else two answers differ in tells.
 */
const VARYING_HEADERS: ReadonlySet<string> = new Set(["date", "x-request-id", "content-length"]);

/** `sent`'s headers but the varying ones, sorted, one `name: value` per line. */
export const headerLines = (sent: Sent) =>
  Arr.join(
    Arr.flatMap(Object.keys(sent.headers).toSorted(), (name) =>
      VARYING_HEADERS.has(name) ? [] : [`${name}: ${sent.headers[name] ?? ""}`],
    ),
    "\n",
  );

export const answers = <E, R>(call: Effect.Effect<Sent, E, R>, status: number) =>
  Effect.map(call, (sent) => assert.strictEqual(sent.status, status));

export const answersProblem = <E, R>(call: Effect.Effect<Sent, E, R>, status: number) =>
  Effect.flatMap(call, (sent) =>
    Effect.gen(function* () {
      assert.strictEqual(sent.status, status);
      assert.strictEqual(sent.headers["content-type"], "application/problem+json");
      const problem = yield* as(Problem)(sent.json);
      assert.strictEqual(problem.status, status);
      return problem;
    }),
  );

export type Send = Effect.Success<typeof harness>["send"];

export const sessionOf = (sent: Sent) =>
  Option.getOrThrow(Cookies.get(sent.response.cookies, SESSION_COOKIE));

export const signIn = Effect.fn("Api.signIn")(function* (
  send: Send,
  username: string = ADMIN.username,
) {
  const sent = yield* send("/v1/auth/login", {
    method: "POST",
    json: { username, password: PASSWORD },
  });
  assert.strictEqual(sent.status, 200);
  return sessionOf(sent).value;
});

export const PROJECT = { name: "main" };
export const MiB = 1024 * 1024;

const Refusal = Schema.Struct({ code: Schema.String, detail: Schema.String });

export const refused = <E, R>(call: Effect.Effect<Sent, E, R>, status: 409 | 422) =>
  Effect.flatMap(call, (sent) =>
    Effect.andThen(answersProblem(Effect.succeed(sent), status), as(Refusal)(sent.json)),
  );

const Denial = Schema.Struct({
  missing: Schema.Array(Access.MissingRight),
  extendUrl: Schema.optionalKey(Schema.String),
});

/** Asserts a 403 Problem and returns what it says is missing, and the link to add it if any. */
export const forbidden = <E, R>(call: Effect.Effect<Sent, E, R>) =>
  Effect.flatMap(call, (sent) =>
    Effect.andThen(answersProblem(Effect.succeed(sent), 403), as(Denial)(sent.json)),
  );

const Accepted = Schema.Struct({ operationId: Ids.OperationId });

/**
 * Follows a `202` answer to its operation's end, then reads that operation as a client would: its
 * `state`, and the `problem` a refusal left.
 */
const followed = Effect.fn("Api.followed")(function* <E, R>(
  send: Send,
  cookie: string,
  call: Effect.Effect<Sent, E, R>,
) {
  const sent = yield* call;
  assert.strictEqual(sent.status, 202);
  const { operationId } = yield* as(Accepted)(sent.json);
  const operationRunner = yield* OperationRunner;
  yield* Effect.orDie(operationRunner.awaitOperation(operationId));
  const read = yield* send.get(`/v1/operations/${operationId}`, cookie);
  return (yield* as(Runtime.OperationSnapshot)(read.json)).operation;
});

/** Follows a `202` and asserts its operation was done. */
export const done = <E, R>(send: Send, cookie: string, call: Effect.Effect<Sent, E, R>) =>
  Effect.map(followed(send, cookie, call), (operation) =>
    assert.strictEqual(operation.state, "done", operation.error ?? ""),
  );

/** Follows a `202` and returns the problem its failed operation recorded. */
export const refusedLater = <E, R>(send: Send, cookie: string, call: Effect.Effect<Sent, E, R>) =>
  Effect.map(followed(send, cookie, call), (operation) => {
    assert.strictEqual(operation.state, "failed");
    if (operation.problem === null) return assert.fail(`no problem: ${operation.error ?? ""}`);
    return operation.problem;
  });

export const PASSWORD = "correct horse battery staple";

const Revised = Schema.Struct({ revision: Schema.Int });

export const revisionAt = (send: Send, cookie: string, url: string, field: string) =>
  send.get(url, cookie).pipe(
    bodyAs(Schema.Record(Schema.String, Schema.Unknown)),
    Effect.flatMap((json) => as(Revised)(json[field])),
    Effect.map((read) => read.revision),
  );

export const createPerson = (send: Send, cookie: string, username: string) =>
  send.post("/v1/people", cookie, { username, password: PASSWORD }).pipe(
    Effect.tap((sent) => Effect.sync(() => assert.strictEqual(sent.status, 201))),
    bodyAs(System.Person),
  );

export const grantNode = (send: Send, cookie: string, personId: Ids.PersonId, roleId: Ids.RoleId) =>
  send.post("/v1/memberships", cookie, { personId, scope: Access.NODE_SCOPE, roleId }).pipe(
    Effect.tap((sent) => Effect.sync(() => assert.strictEqual(sent.status, 201))),
    bodyAs(Access.Membership),
  );

export const acceptedOperation = Effect.fn("Api.acceptedOperation")(function* <E, R>(
  call: Effect.Effect<Sent, E, R>,
) {
  const sent = yield* call;
  assert.strictEqual(sent.status, 202);
  const { operationId } = yield* as(Backups.OperationAccepted)(sent.json);
  const operations = yield* OperationRunner;
  yield* Effect.orDie(operations.awaitOperation(operationId));
  return operationId;
});

export const inviteBob = Effect.fn("Api.inviteBob")(function* (
  send: Send,
  cookie: string,
  scope: Access.Scope,
  roleId: Ids.RoleId = Access.VIEWER_ROLE_ID,
  username = "bob",
) {
  const invite = yield* send
    .post("/v1/invites", cookie, { scope, roleId })
    .pipe(bodyAs(Access.InviteCreated));
  return yield* send("/v1/invites/accept", {
    method: "POST",
    json: { code: invite.code, username, password: PASSWORD },
  }).pipe(bodyAs(Access.Membership));
});

/** Invites `username` into `scope` and signs them in, returning both their cookie and membership. */
export const joinAs = Effect.fn("Api.joinAs")(function* (
  send: Send,
  cookie: string,
  scope: Access.Scope,
  roleId: Ids.RoleId = Access.VIEWER_ROLE_ID,
  username = "bob",
) {
  const membership = yield* inviteBob(send, cookie, scope, roleId, username);
  return { cookie: yield* signIn(send, username), membership };
});

export const createOrg = (send: Send, cookie: string, name = "beta") =>
  send.post("/v1/orgs", cookie, { name, budget: ADMIN.budget }).pipe(bodyAs(Access.Organisation));

export const createRole = (
  send: Send,
  cookie: string,
  home: Ids.OrgId | typeof Access.NODE_SCOPE,
  name: string,
  permissions: ReadonlyArray<string>,
) =>
  send
    .post(home === Access.NODE_SCOPE ? "/v1/node/roles" : `/v1/orgs/${home}/roles`, cookie, {
      name,
      permissions,
    })
    .pipe(bodyAs(Access.Role));

export const mintToken = (
  send: Send,
  cookie: string,
  grants: ReadonlyArray<{ readonly scope: Access.Scope; readonly roleId: Ids.RoleId }>,
  options: { readonly name?: string; readonly expiresAt?: string | null } = {},
) =>
  send
    .post("/v1/me/tokens", cookie, {
      name: options.name ?? "bot",
      grants,
      expiresAt: options.expiresAt ?? null,
    })
    .pipe(bodyAs(Created));

/** Opens an SSE stream on `scope`, asserts 200 and the opening `: open` frame, and returns its watcher. */
export const openEvents = Effect.fn("Api.openEvents")(function* (
  send: Send,
  scope: string,
  auth: string | { readonly cookie: string } | { readonly bearer: string },
  query = "",
) {
  const sent = yield* send(
    `/v1/events?scope=${scope}${query}`,
    typeof auth === "string" ? { cookie: auth } : auth,
  );
  assert.strictEqual(sent.status, 200);
  const live = yield* watch(sent);
  const opened = yield* live.next;
  assert.strictEqual(opened, ": open");
  return live;
});

export const seed = Effect.fn("Api.seed")(function* (send: Send, cookie: string, org: Ids.OrgId) {
  const project = yield* send
    .post(`/v1/orgs/${org}/projects`, cookie, PROJECT)
    .pipe(bodyAs(Catalog.Project));
  const unit = (name: string) =>
    send.post(`/v1/projects/${project.id}/units`, cookie, { name, kind: "game" }).pipe(asUnit);
  return { project, first: yield* unit("first"), second: yield* unit("second") };
});

/** The harness, its admin signed in. */
export const asAdmin = Effect.gen(function* () {
  const { send } = yield* harness;
  return { send, cookie: yield* signIn(send) };
});

/** `asAdmin`, with `seed`'s project and two servers in `org`. */
export const seeded = Effect.fn("Api.seeded")(function* (org: Ids.OrgId) {
  const { send, cookie } = yield* asAdmin;
  return { send, cookie, ...(yield* seed(send, cookie, org)) };
});

/** Build a fresh fake node and its fixture for each it.effect callback. */
export const testWith =
  <F, E, R>(
    setup: (world: TestLifecycle.World) => Effect.Effect<F, E, R>,
    defaults?: TestLifecycle.Options,
  ) =>
  <A, Y extends Effect.Effect<unknown, unknown, unknown>>(
    test: (fixture: F, world: TestLifecycle.World) => Generator<Y, A, unknown>,
    options = defaults,
  ) =>
  () =>
    TestLifecycle.world(
      (world) => Effect.flatMap(setup(world), (fixture) => Effect.fnUntraced(test)(fixture, world)),
      options,
    );

export const withApi = testWith(() => harness);
export const withAdmin = testWith(() => asAdmin);
export const withSeed = testWith(({ org }) => seeded(org));

export const makeVolume = (send: Send, cookie: string, project: Ids.ProjectId, name: string) =>
  send
    .post(`/v1/projects/${project}/volumes`, cookie, {
      name,
      capBytes: 64 * MiB,
      ownerUid: 1000,
      ownerGid: 1000,
    })
    .pipe(bodyAs(Runtime.Volume));

export const elsewhere = Effect.fn("Api.elsewhere")(function* (send: Send, cookie: string) {
  const org = yield* send
    .post("/v1/orgs", cookie, { name: "elsewhere", budget: ADMIN.budget })
    .pipe(bodyAs(Access.Organisation));
  const { project, first } = yield* seed(send, cookie, org.id);
  return { org, project, unit: first };
});

export const jsonText = (value: unknown) => Effect.orDie(encodeJson(value));

export const expectNext = (client: Client, expected: object) =>
  Effect.map(Effect.orDie(client.next), (frame) => {
    assert.deepInclude(frame, expected);
    return frame;
  });

export const expectClosed = (client: Client, code: number, reason: string) =>
  Effect.map(untilClosed(client), ({ frames, closed }) =>
    assert.deepStrictEqual({ frames, closed }, { frames: [], closed: { code, reason } }),
  );

export const expectRefused = (
  connected: { readonly sent: Sent | undefined; readonly client: Client | undefined },
  status: number,
) =>
  connected.sent === undefined
    ? Effect.die(`upgraded instead of answering ${status}`)
    : answersProblem(Effect.succeed(connected.sent), status);

export const untilClosed = Effect.fn("Api.untilClosed")(function* (client: Client) {
  const frames: Array<Console.ConsoleServerFrame> = [];
  for (;;) {
    const next = yield* Effect.result(client.next);
    if (next._tag === "Failure") return { frames, closed: next.failure };
    frames.push(next.success);
  }
});

export const lazyBody = (total: number, chunk = 64 * 1024) => {
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull: (controller) => {
      if (pulled >= total) return controller.close();
      const size = Math.min(chunk, total - pulled);
      pulled += size;
      controller.enqueue(new Uint8Array(size));
    },
  });
  return { stream, pulled: () => pulled };
};

export const framesOf = (sent: Sent) => {
  const { body } = sent.response;
  if (body._tag !== "Stream") return Stream.die("not a stream");
  return body.stream.pipe(
    Stream.orDie,
    Stream.decodeText,
    Stream.splitLines,
    Stream.mapAccum(
      (): ReadonlyArray<string> => [],
      (lines, line) => (line === "" ? [[], [Arr.join(lines, "\n")]] : [[...lines, line], []]),
    ),
  );
};

export const watch = Effect.fn("Api.watch")(function* (sent: Sent) {
  const frames = yield* Queue.make<string, Cause.Done>();
  yield* framesOf(sent).pipe(
    Stream.runForEach((frame) => Queue.offer(frames, frame)),
    Effect.ensuring(Queue.end(frames)),
    Effect.forkScoped,
  );
  return {
    next: Queue.take(frames).pipe(Effect.orDie),
    rest: Stream.fromQueue(frames).pipe(Stream.runCollect, Effect.map(Arr.fromIterable)),
  };
});

export const typeOf = (frame: string) => {
  const lines = Str.split(frame, "\n");
  const field = (name: string) =>
    Option.getOrUndefined(
      Arr.findFirst(lines, (line) => Str.startsWith(`${name}: `)(line)).pipe(
        Option.map((line) => Str.slice(name.length + 2)(line)),
      ),
    );
  return field("event") ?? frame;
};
