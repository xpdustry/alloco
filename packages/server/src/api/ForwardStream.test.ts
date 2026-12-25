import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";

import { Access, Catalog, Forward, type Ids } from "@alloco/contract";
import { freePort } from "@alloco/core/http/TestPorts.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import { TestClock } from "effect/testing";

import * as TestAccess from "#access/TestAccess.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as TestSystem from "#system/TestSystem.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import * as ForwardStream from "./ForwardStream.ts";
import * as Router from "./Router.ts";
import {
  answers,
  answersProblem,
  as,
  asUnit,
  bodyAs,
  type Client,
  Created,
  elsewhere,
  expectRefused,
  forbidden,
  harnessOf,
  inviteBob,
  PASSWORD,
  type Request,
  routes,
  routesOn,
  seed,
  sessionOf,
  signIn,
} from "./TestHttp.ts";
import * as WebSocketTransport from "./WebSocketTransport.ts";

/** Fails unless `effect` succeeds with `expected`. */
const yields = <A, E, R>(effect: Effect.Effect<A, E, R>, expected: A) =>
  Effect.map(effect, (actual) => assert.deepStrictEqual(actual, expected));

const PORT = 5432;
const SESSION = "cli-run-one";

const encoder = new TextEncoder();
const textOf = (chunk: string | Uint8Array) =>
  typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);

const Problem = Schema.Struct({ detail: Schema.optionalKey(Schema.String) });
const Coded = Schema.Struct({ status: Schema.Int, code: Schema.String });

/**
 * What the unit took from a connection: its bytes, then `FIN` once the client ended its side, or
 * `RST` once the node reset it.
 */
type Heard = string;

/**
 * A unit behind `Dial`: each connection writes what it hears to `heard`, and says what `says` holds:
 * `FIN` ends its side, `RESET` fails it as a reset does.
 */
const fakeUnit = Effect.gen(function* () {
  const dialed = yield* Queue.unbounded<string>();
  const heard = yield* Queue.unbounded<Heard>();
  const says = yield* Queue.unbounded<string>();
  const refusing = { now: false };
  /** While set, a dial waits for it, as a slow connect does. */
  const holding: { gate: Deferred.Deferred<void> | undefined } = { gate: undefined };
  /** While set, bytes written to the unit stay unflushed until it is done, as it reads nothing. */
  const unread: { gate: Deferred.Deferred<void, Socket.SocketError> | undefined } = {
    gate: undefined,
  };
  const dial = (address: string, port: number) => {
    const state = { reset: false };
    const socket = Socket.make({
      reader: Effect.andThen(
        holding.gate === undefined ? Effect.void : Deferred.await(holding.gate),
        refusing.now
          ? Effect.fail(
              Socket.SocketError.make({
                reason: Socket.SocketOpenError.make({
                  kind: "Unknown",
                  cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
                }),
              }),
            )
          : Effect.succeed({
              pull: Effect.flatMap(Queue.take(says), (said) =>
                said === "FIN"
                  ? Effect.fail(
                      Socket.SocketError.make({
                        reason: Socket.SocketCloseError.make({ code: 1000 }),
                      }),
                    )
                  : said === "RESET"
                    ? Effect.fail(
                        Socket.SocketError.make({
                          reason: Socket.SocketReadError.make({
                            cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
                          }),
                        }),
                      )
                    : Effect.succeed([encoder.encode(said)] as const),
              ),
              upgrade: Socket.SocketUpgradeError.unsupported,
            }),
      ),
      writer: Effect.acquireRelease(
        Effect.succeed({
          write: (chunk: Uint8Array | string | Socket.CloseEvent) =>
            Socket.isCloseEvent(chunk) ? Effect.void : Queue.offer(heard, textOf(chunk)),
          writeAll: (chunks: ReadonlyArray<Uint8Array | string | Socket.CloseEvent>) =>
            Effect.forEach(
              chunks,
              (chunk) =>
                Socket.isCloseEvent(chunk) ? Effect.void : Queue.offer(heard, textOf(chunk)),
              { concurrency: 1, discard: true },
            ),
        }),
        () => (state.reset ? Effect.void : Queue.offer(heard, "FIN")),
      ),
    });
    const reset = Effect.suspend(() => {
      state.reset = true;
      return Queue.offer(heard, "RST");
    });
    const flushed = Effect.suspend(() =>
      unread.gate === undefined ? Effect.void : Deferred.await(unread.gate),
    );
    return Effect.as(Queue.offer(dialed, `${address}:${port}`), { socket, reset, flushed });
  };
  return { dial, dialed, heard, says, holding, unread, refuse: () => (refusing.now = true) };
});

/** A running unit with TCP port `PORT`, a stopped one with the same, and the admin's cookie. */
const scene = Effect.fn("ForwardTest.scene")(function* (world: TestLifecycle.World) {
  const unit = yield* fakeUnit;
  const http = yield* harnessOf(
    routes.pipe(Layer.provide(Layer.succeed(ForwardStream.Dial, unit.dial))),
    TestSystem.layer(),
  );
  const cookie = yield* signIn(http.send);
  const { project, first, second } = yield* seed(http.send, cookie, world.org);
  const ports = yield* Effect.forEach(
    [first, second],
    (server) =>
      http.send
        .post(`/v1/units/${server.id}/ports`, cookie, { containerPort: PORT, protocol: "tcp" })
        .pipe(bodyAs(Catalog.UnitPort)),
    { concurrency: 1 },
  );
  yield* answers(
    http.send.post(`/v1/units/${first.id}/ports`, cookie, {
      containerPort: 27015,
      protocol: "udp",
    }),
    201,
  );
  yield* TestLifecycle.desire(first.id);
  yield* answers(http.send.post(`/v1/units/${first.id}/actions/start`, cookie), 200);
  yield* TestLifecycle.started(first.id);
  const running = yield* http.send
    .get(`/v1/units/${first.id}`, cookie)
    .pipe(bodyAs(Catalog.UnitSnapshot));
  const portId = ports[0]?.id ?? "";
  return { ...http, ...unit, cookie, project, portId, running: running.unit, stopped: second };
});

type Scene = Effect.Success<ReturnType<typeof scene>>;

const pathOf = (unit: string, port = PORT, session: string | null = SESSION) =>
  `${Forward.forwardPath(unit, port)}${session === null ? "" : `?session=${session}`}`;

const open = Effect.fn("ForwardTest.open")(function* (
  at: Scene,
  request: Request = { cookie: at.cookie },
  path = pathOf(at.running.id),
) {
  const { client, sent } = yield* at.connect(path, request);
  if (client === undefined) {
    return yield* Effect.die(`refused with ${sent?.status ?? "nothing"}: ${String(sent?.json)}`);
  }
  return client;
});

/** `open`, with a way to wait until the node is done with the connection, its slot freed. */
const openTracked = Effect.fn("ForwardTest.openTracked")(function* (
  at: Scene,
  request: Request,
  path: string,
) {
  const { client, done } = yield* at.connect(path, request);
  if (client === undefined) return yield* Effect.die("refused");
  return { client, done };
});

/** Connects, and fails unless the node refuses with `status` before the upgrade. */
const refusedAt = (at: Scene, status: number, path: string, request: Request) =>
  Effect.flatMap(at.connect(path, request), (connected) => expectRefused(connected, status));

const frame = (client: Client) => Effect.map(Effect.orDie(client.frame), textOf);

const closed = (client: Client) =>
  Effect.flip(client.frame).pipe(
    Effect.map((ended) => ({ code: ended.code, reason: ended.reason ?? "" })),
  );

/** Bob, an Owner of the organisation, signed in. */
const bobIn = Effect.fn("ForwardTest.bobIn")(function* (at: Scene, org: Ids.OrgId) {
  yield* inviteBob(at.send, at.cookie, Access.orgScope(org), Access.OWNER_ROLE_ID);
  return yield* signIn(at.send, "bob");
});

/** Carol, a third person and an Owner of the organisation, signed in. */
const carolIn = Effect.fn("ForwardTest.carolIn")(function* (at: Scene, org: Ids.OrgId) {
  const invite = yield* at.send
    .post("/v1/invites", at.cookie, { scope: Access.orgScope(org), roleId: Access.OWNER_ROLE_ID })
    .pipe(bodyAs(Access.InviteCreated));
  yield* at
    .send("/v1/invites/accept", {
      method: "POST",
      json: { code: invite.code, username: "carol", password: PASSWORD },
    })
    .pipe(bodyAs(Access.Membership));
  return yield* signIn(at.send, "carol");
});

/** A token of the person signed in with `cookie`, an Owner of `org`. */
const mintFor = (at: Scene, org: Ids.OrgId, cookie: string, name: string, expiresAt?: string) =>
  at
    .send("/v1/me/tokens", {
      method: "POST",
      cookie,
      json: {
        expiresAt: null,
        name,
        grants: [{ scope: Access.orgScope(org), roleId: Access.OWNER_ROLE_ID }],
        ...(expiresAt === undefined ? {} : { expiresAt }),
      },
    })
    .pipe(bodyAs(Created));

/** A running server with TCP port `PORT`, made beside the scene's. */
const another = Effect.fn("ForwardTest.another")(function* (at: Scene, name: string) {
  const unit = yield* at.send
    .post(`/v1/projects/${at.project.id}/units`, at.cookie, { name, kind: "game" })
    .pipe(asUnit);
  yield* answers(
    at.send.post(`/v1/units/${unit.id}/ports`, at.cookie, { containerPort: PORT, protocol: "tcp" }),
    201,
  );
  yield* TestLifecycle.desire(unit.id);
  yield* answers(at.send.post(`/v1/units/${unit.id}/actions/start`, at.cookie), 200);
  yield* TestLifecycle.started(unit.id);
  return unit.id;
});

const HOST = "127.0.0.1";
const CHUNK = new Uint8Array(16 * 1024).fill(0x61);
/** More than loopback's socket buffers hold, so backpressure reaches both ends. */
const STALLED_BYTES = 32 * 1024 * 1024;

/**
 * A real TCP service. `upload`: its first connection reads nothing until `release`, then counts
 * what it gets until FIN. `download`: its first connection sends `STALLED_BYTES`, then FIN. Any
 * later connection just stays open. `ended` says how the first connection ended for it: `FIN`, or
 * the error it saw.
 */
const realUnit = Effect.fn("ForwardTest.realUnit")(function* (mode: "upload" | "download") {
  const received = yield* Deferred.make<number>();
  const ended = yield* Deferred.make<string>();
  const taken = yield* Deferred.make<NodeNet.Socket>();
  const sockets = new Set<NodeNet.Socket>();
  let first: NodeNet.Socket | undefined;
  const server = NodeNet.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    if (first !== undefined) return void socket.resume();
    first = socket;
    Deferred.doneUnsafe(taken, Exit.succeed(socket));
    socket.on("end", () => Deferred.doneUnsafe(ended, Exit.succeed("FIN")));
    socket.on("error", (error: NodeJS.ErrnoException) =>
      Deferred.doneUnsafe(ended, Exit.succeed(error.code ?? "error")),
    );
    if (mode === "download") {
      let sent = 0;
      const pump = () => {
        while (sent < STALLED_BYTES) {
          sent += CHUNK.byteLength;
          if (!socket.write(CHUNK)) return;
        }
        socket.end();
      };
      socket.on("drain", pump);
      socket.resume();
      return pump();
    }
    let count = 0;
    socket.pause();
    socket.on("data", (chunk: Buffer) => (count += chunk.byteLength));
    socket.on("end", () => Deferred.doneUnsafe(received, Exit.succeed(count)));
  });
  const port = yield* Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.listen(0, HOST, () => {
        const address = server.address();
        resume(Effect.succeed(typeof address === "object" && address !== null ? address.port : 0));
      });
    }),
    () =>
      Effect.sync(() => {
        for (const socket of sockets) socket.destroy();
        server.close();
      }),
  );
  return {
    port,
    release: () => first?.resume(),
    /** Resets the first connection, once it is there. */
    reset: Effect.map(Deferred.await(taken), (socket) => void socket.resetAndDestroy()),
    received: Deferred.await(received),
    ended: Deferred.await(ended),
  };
});

/** Descriptors this process holds open: a socket Node marked destroyed but never closed stays. */
const openFds = () => NodeFS.readdirSync("/proc/self/fd").length;

/** How many sockets each leak check opens; a leak of each shows far above the noise. */
const LEAK_RUNS = 20;

const maskedText = (text: string) =>
  Buffer.concat([Buffer.from([0x81, 0x80 | text.length, 0, 0, 0, 0]), Buffer.from(text)]);

const strayAfterEof = (port: number, path: string, token: string) =>
  Effect.callback<void>((resume) => {
    const socket = NodeNet.connect(port, HOST, () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: ${HOST}:${port}\r\nAuthorization: Bearer ${token}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    let headers = "";
    socket.on("data", (chunk: Buffer) => {
      if (!headers.includes("\r\n\r\n")) {
        headers += chunk.toString("latin1");
        if (!headers.includes("\r\n\r\n")) return;
        if (!headers.startsWith("HTTP/1.1 101")) return resume(Effect.die(headers));
        socket.write(Buffer.concat([maskedText(Forward.EOF), maskedText("stray")]));
      } else {
        socket.end();
      }
    });
    socket.once("error", (error) => resume(Effect.die(error)));
    socket.once("close", () => resume(Effect.void));
    return Effect.sync(() => socket.destroy());
  });

/** A TCP service that reads all it gets and says once `count` of its connections closed. */
const closingUnit = Effect.fn("ForwardTest.closingUnit")(function* (count: number) {
  const allClosed = yield* Deferred.make<void>();
  let closed = 0;
  const server = NodeNet.createServer((socket) => {
    socket.on("error", () => undefined);
    socket.on("close", () => {
      closed += 1;
      if (closed === count) Deferred.doneUnsafe(allClosed, Exit.void);
    });
    socket.resume();
  });
  const port = yield* Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.listen(0, HOST, () => {
        const address = server.address();
        resume(Effect.succeed(typeof address === "object" && address !== null ? address.port : 0));
      });
    }),
    () => Effect.sync(() => server.close()),
  );
  return { port, allClosed: Deferred.await(allClosed) };
});

const realNode = Effect.fn("ForwardTest.realNode")(function* (
  unitPort: number,
  emit: Logger["Service"]["emit"] = () => Effect.void,
) {
  const port = yield* freePort;
  const dial = () => ForwardStream.dialNet(HOST, unitPort);
  yield* Layer.build(
    HttpRouter.serve(
      routesOn(port).pipe(Layer.provide(Layer.succeed(ForwardStream.Dial, dial))),
      Router.SERVE,
    ).pipe(
      Layer.provide(WebSocketTransport.layer(port)),
      Layer.provide(Layer.succeed(Logger, Logger.of({ emit }))),
      Layer.provide(TestSystem.layer()),
    ),
  );
  return port;
});

const wsTo = Effect.fn("ForwardTest.wsTo")(function* (port: number, path: string, bearer: string) {
  const ws = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new WebSocket(`ws://${HOST}:${port}${path}`, {
          headers: { authorization: `Bearer ${bearer}` },
        }),
    ),
    (socket) => Effect.sync(() => socket.terminate()),
  );
  const socket = yield* Socket.fromWebSocket(Effect.succeed(ws), {
    highWaterMark: 1024 * 1024,
    disableReconnects: true,
  });
  const reader = yield* socket.reader;
  return { ws, pull: reader.pull };
});

const ping = (ws: WebSocket) =>
  Effect.callback<void, string>((resume) => {
    const pong = () => resume(Effect.void);
    const close = () => resume(Effect.fail("closed before pong"));
    ws.addEventListener("pong", pong, { once: true });
    ws.addEventListener("close", close, { once: true });
    ws.ping("alive");
    return Effect.sync(() => {
      ws.removeEventListener("pong", pong);
      ws.removeEventListener("close", close);
    });
  });

const filed = TestAccess.select`SELECT detail_json FROM history_entry WHERE verb = 'unit.forward'`;

layer(TestStore.platform, { buildPerTest: true })("forward", (it) => {
  describe("admission", () => {
    it.effect("answers 426 to a plain GET it would admit, and never dials for it", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          yield* answers(at.send.get(pathOf(at.running.id), at.cookie), 426);
          // Node upgrades only a request that names both headers.
          yield* refusedAt(at, 426, pathOf(at.running.id), {
            cookie: at.cookie,
            headers: { connection: "keep-alive" },
          });
          yield* yields(Queue.size(at.dialed), 0);
        }),
      ),
    );

    it.effect("refuses before the upgrade, with a problem that says why", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const id = at.running.id;
          yield* answersProblem(at.send(pathOf(id)), 401);
          yield* refusedAt(at, 400, pathOf(id, PORT, null), { cookie: at.cookie });
          const udp = yield* refusedAt(at, 404, pathOf(id, 27015), { cookie: at.cookie });
          assert.include(udp.title, "Port not declared");
          // Only decimal digits name a port, though `Number` reads all of these as it.
          for (const written of [`${PORT}.0`, `0x${PORT.toString(16)}`, `+${PORT}`, `${PORT}e0`]) {
            const path = `/v1/units/${id}/ports/${written}/forward?session=${SESSION}`;
            yield* refusedAt(at, 404, path, { cookie: at.cookie });
            const loose = yield* at
              .connect(path, { cookie: at.cookie })
              .pipe(Effect.flatMap(({ sent }) => as(Problem)(sent?.json)));
            assert.strictEqual(loose.detail, "A port is 1 to 65535.", written);
          }
          const missing = yield* at
            .connect(pathOf(id, 80), { cookie: at.cookie })
            .pipe(Effect.flatMap(({ sent }) => as(Problem)(sent?.json)));
          assert.strictEqual(
            missing.detail,
            `The server declares no TCP port 80. Its TCP ports: ${PORT}.`,
          );
          yield* refusedAt(at, 409, pathOf(at.stopped.id), { cookie: at.cookie });
          yield* refusedAt(at, 404, pathOf("unt_00000000000000000000000000"), {
            cookie: at.cookie,
          });
          at.refuse();
          const refused = yield* at
            .connect(pathOf(id), { cookie: at.cookie })
            .pipe(Effect.flatMap(({ sent }) => as(Problem)(sent?.json)));
          assert.strictEqual(refused.detail, `Port ${PORT} refused the connection.`);
          yield* yields(filed, []);
        }),
      ),
    );

    it.effect("only dials the selected unit and declared TCP port", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const other = yield* another(at, "other");
          const path = pathOf(at.running.id);
          const request = { cookie: at.cookie };
          for (const extra of [
            "host=127.0.0.1",
            `address=${at.stopped.bridgeIp}`,
            "port=80",
            `unitId=${other}`,
          ]) {
            yield* refusedAt(at, 400, `${path}&${extra}`, request);
          }
          yield* refusedAt(at, 404, pathOf(at.running.id, 27015), request);
          yield* refusedAt(at, 404, pathOf(at.running.id, 80), request);
          yield* yields(Queue.size(at.dialed), 0);
          yield* open(at, request, path);
          yield* yields(Queue.take(at.dialed), `${at.running.bridgeIp}:${PORT}`);
        }),
      ),
    );

    it.effect("ends the token's forward when its owner loses network.forward", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const membership = yield* inviteBob(
            at.send,
            at.cookie,
            Access.orgScope(world.org),
            Access.OWNER_ROLE_ID,
          );
          const bob = yield* signIn(at.send, "bob");
          const mint = yield* mintFor(at, world.org, bob, "forward");
          const request = { bearer: mint.secret };
          const client = yield* open(at, request);
          yield* Queue.take(at.dialed);
          yield* answers(
            at.send.patch(`/v1/memberships/${membership.id}`, at.cookie, {
              roleId: Access.OPERATOR_ROLE_ID,
            }),
            200,
          );
          yield* yields(closed(client), Forward.ENDINGS.forbidden);
          yield* yields(Queue.take(at.heard), "RST");
          const path = pathOf(at.running.id);
          const refusal = yield* forbidden(at.send(path, request));
          assert.isUndefined(refusal.extendUrl);
          yield* refusedAt(at, 403, path, request);
          yield* yields(Queue.size(at.dialed), 0);
        }),
      ),
    );

    it.effect("needs network.forward on the server, and names it when missing", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          yield* inviteBob(at.send, at.cookie, Access.orgScope(world.org), Access.OPERATOR_ROLE_ID);
          const bob = yield* signIn(at.send, "bob");
          const refused = yield* refusedAt(at, 403, pathOf(at.running.id), { cookie: bob });
          assert.deepInclude(refused, { title: "Permission denied" });
          const missing = yield* at.send
            .get(pathOf(at.running.id), bob)
            .pipe(bodyAs(Schema.Struct({ missing: Schema.Array(Access.MissingRight) })));
          assert.deepStrictEqual(missing.missing, [
            {
              kind: "permission",
              permission: "network.forward",
              scope: Access.unitScope(at.running.id),
            },
          ]);
        }),
      ),
    );

    it.effect("caps the connections open to one server", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const first = yield* openTracked(at, { cookie: at.cookie }, pathOf(at.running.id));
          yield* Effect.forEach(Arr.range(2, Forward.FORWARD_BOUNDS.perUnit), () => open(at), {
            concurrency: 1,
          });
          const over = yield* at
            .connect(pathOf(at.running.id), { cookie: at.cookie })
            .pipe(Effect.flatMap(({ sent }) => as(Coded)(sent?.json)));
          assert.deepStrictEqual(over, { status: 409, code: "forward_limit" });
          // A connection that ends gives its slot back.
          yield* first.client.leave(1000);
          yield* first.done;
          yield* open(at);
        }),
      ),
    );

    it.effect("caps the connections open on the node, whoever opens them", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const { perNode, perUnit } = Forward.FORWARD_BOUNDS;
          const units: Array<Ids.UnitId> = [];
          for (const name of ["two", "three", "four", "five"]) {
            const made = yield* another(at, name);
            units.push(made);
          }
          const [two, three, four, five] = units;
          if (five === undefined) return yield* Effect.die("units missing");
          const bob = yield* bobIn(at, world.org);
          const carol = yield* carolIn(at, world.org);
          // The admin and Bob each fill two servers: as many as each may open, and the node holds.
          const fill = (unit: Ids.UnitId, request: Request, count: number = perUnit) =>
            Effect.forEach(Arr.range(1, count), () => open(at, request, pathOf(unit)), {
              concurrency: 1,
            });
          const leaving = yield* openTracked(at, { cookie: at.cookie }, pathOf(at.running.id));
          const opened = [
            leaving.client,
            ...(yield* fill(at.running.id, { cookie: at.cookie }, perUnit - 1)),
            ...(yield* fill(two ?? five, { cookie: at.cookie })),
            ...(yield* fill(three ?? five, { cookie: bob })),
            ...(yield* fill(four ?? five, { cookie: bob })),
          ];
          assert.strictEqual(opened.length, perNode);
          // Carol has none open, nor has the fifth server, yet the node is full.
          const fifth = pathOf(five);
          const over = yield* at
            .connect(fifth, { cookie: carol })
            .pipe(Effect.flatMap(({ sent }) => as(Coded)(sent?.json)));
          assert.deepStrictEqual(over, { status: 409, code: "forward_limit" });
          yield* leaving.client.leave(1000);
          yield* leaving.done;
          yield* open(at, { cookie: carol }, fifth);
        }),
      ),
    );

    it.effect("hides a server from someone who may not see it, as if it did not exist", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const bob = yield* bobIn(at, world.org);
          // A server in an organisation Bob is no member of.
          const away = yield* elsewhere(at.send, at.cookie);
          const bodyAt = (unit: string) =>
            at
              .connect(pathOf(unit), { cookie: bob })
              .pipe(Effect.map(({ sent }) => ({ ...Object(sent?.json), instance: undefined })));
          const nowhere = "unt_00000000000000000000000000";
          const hidden = yield* bodyAt(away.unit.id);
          const missing = yield* bodyAt(nowhere);
          // The same answer as for no server at all, naming only what was asked, not its project.
          assert.deepStrictEqual(hidden, { ...missing, id: away.unit.id });
          assert.strictEqual(missing.id, nowhere);
        }),
      ),
    );
  });

  describe("connection", () => {
    it.effect("carries bytes both ways to the unit's own address, with half-close", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const client = yield* open(at);
          yield* yields(Queue.take(at.dialed), `${at.running.bridgeIp}:${PORT}`);
          yield* client.put(encoder.encode("SELECT 1;"));
          yield* yields(Queue.take(at.heard), "SELECT 1;");
          yield* client.put(Forward.EOF);
          yield* yields(Queue.take(at.heard), "FIN");
          // The unit answers after the client's FIN, as a request-then-close protocol does.
          yield* Queue.offer(at.says, "1 row");
          yield* yields(frame(client), "1 row");
          yield* Queue.offer(at.says, "FIN");
          yield* yields(frame(client), Forward.EOF);
          yield* yields(closed(client), { code: 1000, reason: "" });
        }),
      ),
    );

    it.effect("files one history entry per client session and port, not per connection", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          yield* open(at);
          yield* open(at);
          yield* yields(filed, [[`{"port":${PORT}}`]]);
          yield* open(at, { cookie: at.cookie }, pathOf(at.running.id, PORT, "cli-run-two"));
          yield* yields(
            Effect.map(filed, (rows) => rows.length),
            2,
          );
        }),
      ),
    );

    it.effect("closes with 1002 on a text frame other than EOF", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const client = yield* open(at);
          yield* client.put("hello");
          const ended = yield* closed(client);
          assert.strictEqual(ended.code, 1002);
          yield* yields(Queue.take(at.heard), "RST");
        }),
      ),
    );

    it.effect.each([
      ["the server stops", Forward.ENDINGS.stopped],
      ["the port is no longer declared", Forward.ENDINGS.undeclared],
      ["the server's address changes", Forward.ENDINGS.moved],
    ] as const)("ends its connections when %s", ([change, ending]) =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const client = yield* open(at);
          if (change === "the server stops") {
            yield* TestLifecycle.stopNow(world.admin, at.running.id);
          } else if (change === "the port is no longer declared") {
            yield* answers(
              at.send.delete(`/v1/units/${at.running.id}/ports/${at.portId}`, at.cookie),
              204,
            );
          } else {
            yield* TestStore.write(
              WriteSql.use(
                (sql) => sql`UPDATE unit SET bridge_ip = '10.99.0.9' WHERE id = ${at.running.id}`,
              ),
            );
            // Any change to the server makes open connections weigh it again.
            yield* answers(
              at.send.patch(`/v1/units/${at.running.id}`, at.cookie, {
                name: "renamed",
                revision: at.running.revision,
              }),
              200,
            );
          }
          yield* yields(closed(client), ending);
          yield* yields(Queue.take(at.heard), "RST");
        }),
      ),
    );

    it.effect("ends its connections when the caller's token is revoked", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          yield* inviteBob(at.send, at.cookie, Access.orgScope(world.org), Access.OWNER_ROLE_ID);
          const login = yield* at.send("/v1/auth/login", {
            method: "POST",
            json: { username: "bob", password: PASSWORD },
          });
          const cookie = sessionOf(login).value;
          const mint = yield* at
            .send("/v1/me/tokens", {
              method: "POST",
              cookie,
              json: {
                expiresAt: null,
                name: "tunnel",
                grants: [{ scope: Access.orgScope(world.org), roleId: Access.OWNER_ROLE_ID }],
              },
            })
            .pipe(bodyAs(Created));
          const client = yield* open(at, { bearer: mint.secret });
          yield* client.put(encoder.encode("before"));
          yield* yields(Queue.take(at.heard), "before");
          yield* answers(
            at.send(`/v1/me/tokens/${mint.token.id}`, { method: "DELETE", cookie }),
            204,
          );
          yield* yields(closed(client), Forward.ENDINGS.forbidden);
          yield* yields(Queue.take(at.heard), "RST");
        }),
      ),
    );

    it.effect("carries nothing while its session views the node as someone else", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const org = Access.orgScope(world.org);
          // Bob may forward himself: what ends it is the view.
          yield* inviteBob(at.send, at.cookie, org, Access.OWNER_ROLE_ID);
          const people = yield* TestAccess.select`SELECT id FROM person WHERE username = 'bob'`;
          const client = yield* open(at);
          yield* Queue.take(at.dialed);
          yield* answers(at.send.post(`/v1/people/${String(people[0]?.[0])}/view`, at.cookie), 204);
          yield* yields(closed(client), Forward.ENDINGS.forbidden);
          yield* yields(Queue.take(at.heard), "RST");
          yield* refusedAt(at, 403, pathOf(at.running.id), { cookie: at.cookie });
          yield* yields(Queue.size(at.dialed), 0);

          yield* answers(at.send("/v1/me/view", { method: "DELETE", cookie: at.cookie }), 204);
          yield* open(at);
          yield* yields(Queue.take(at.dialed), `${at.running.bridgeIp}:${PORT}`);
        }),
      ),
    );

    it.effect("resets the unit's side when the client leaves before its FIN", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const client = yield* open(at);
          yield* client.put(encoder.encode("half a request"));
          yield* yields(Queue.take(at.heard), "half a request");
          yield* client.leave(1006);
          yield* yields(Queue.take(at.heard), "RST");
        }),
      ),
    );

    it.effect("closes 1011 when the unit's side fails, and resets it", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const client = yield* open(at);
          yield* Queue.offer(at.says, "partial");
          yield* yields(frame(client), "partial");
          yield* Queue.offer(at.says, "RESET");
          yield* yields(closed(client), Forward.ENDINGS.broken);
          yield* yields(Queue.take(at.heard), "RST");
        }),
      ),
    );

    it.effect("closes 1011 when the unit fails before it took the last bytes", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const client = yield* open(at);
          const gate = yield* Deferred.make<void, Socket.SocketError>();
          at.unread.gate = gate;
          yield* Queue.offer(at.says, "FIN");
          yield* yields(frame(client), Forward.EOF);
          yield* client.put(encoder.encode("the tail"));
          yield* client.put(Forward.EOF);
          yield* yields(Queue.take(at.heard), "the tail");
          yield* yields(Queue.take(at.heard), "FIN");
          yield* Deferred.fail(
            gate,
            Socket.SocketError.make({ reason: Socket.SocketWriteError.make({ cause: "reset" }) }),
          );
          yield* yields(closed(client), Forward.ENDINGS.broken);
          yield* yields(Queue.take(at.heard), "RST");
        }),
      ),
    );

    it.effect("closes as expired, not forbidden, when the credential runs out", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const cookie = yield* bobIn(at, world.org);
          const now = yield* DateTime.now;
          const mint = yield* mintFor(
            at,
            world.org,
            cookie,
            "short",
            DateTime.formatIso(DateTime.add(now, { hours: 1 })),
          );
          const client = yield* open(at, { bearer: mint.secret });
          yield* TestClock.adjust("61 minutes");
          yield* yields(closed(client), Forward.ENDINGS.expired);
          yield* yields(Queue.take(at.heard), "RST");
        }),
      ),
    );

    it.effect("weighs the caller again after the dial, before any byte flows", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const cookie = yield* bobIn(at, world.org);
          const mint = yield* mintFor(at, world.org, cookie, "tunnel");
          // The session is filed already, so filing has nothing left to weigh.
          yield* open(at, { bearer: mint.secret });
          yield* Queue.take(at.dialed);
          const gate = yield* Deferred.make<void>();
          at.holding.gate = gate;
          const opening = yield* Effect.forkChild(
            at.connect(pathOf(at.running.id), { bearer: mint.secret }),
          );
          yield* Queue.take(at.dialed);
          yield* answers(
            at.send(`/v1/me/tokens/${mint.token.id}`, { method: "DELETE", cookie }),
            204,
          );
          yield* Deferred.succeed(gate, undefined);
          const refused = yield* Fiber.join(opening);
          yield* expectRefused(refused, 401);
        }),
      ),
    );

    it.effect.each([
      ["its port is no longer declared", 404, "Port not declared"],
      ["it stopped", 409, "Request conflicts with the current state"],
      ["its address changed", 409, "The server moved"],
    ] as const)("refuses after the dial when %s meanwhile", ([change, status, title]) =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const gate = yield* Deferred.make<void>();
          at.holding.gate = gate;
          const opening = yield* Effect.forkChild(
            at.connect(pathOf(at.running.id), {
              cookie: at.cookie,
            }),
          );
          yield* Queue.take(at.dialed);
          if (change === "its port is no longer declared") {
            yield* answers(
              at.send.delete(`/v1/units/${at.running.id}/ports/${at.portId}`, at.cookie),
              204,
            );
          } else if (change === "it stopped") {
            yield* TestLifecycle.stopNow(world.admin, at.running.id);
          } else {
            yield* TestStore.write(
              WriteSql.use(
                (sql) => sql`UPDATE unit SET bridge_ip = '10.99.0.9' WHERE id = ${at.running.id}`,
              ),
            );
          }
          yield* Deferred.succeed(gate, undefined);
          const refused = yield* Fiber.join(opening);
          const problem = yield* expectRefused(refused, status);
          assert.include(problem.title, title);
          yield* yields(filed, []);
        }),
      ),
    );

    it.effect("counts a person's tokens together against the cap per person", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const second = yield* another(at, "other");
          const third = yield* another(at, "third");
          const cookie = yield* bobIn(at, world.org);
          const one = yield* mintFor(at, world.org, cookie, "one");
          const two = yield* mintFor(at, world.org, cookie, "two");
          const fill = (unit: Ids.UnitId, bearer: string) =>
            Effect.forEach(
              Arr.range(1, Forward.FORWARD_BOUNDS.perUnit),
              () => open(at, { bearer }, pathOf(unit)),
              { concurrency: 1 },
            );
          yield* fill(at.running.id, one.secret);
          const leaving = yield* openTracked(at, { bearer: two.secret }, pathOf(second));
          yield* Effect.forEach(
            Arr.range(2, Forward.FORWARD_BOUNDS.perUnit),
            () => open(at, { bearer: two.secret }, pathOf(second)),
            { concurrency: 1 },
          );
          const over = yield* at
            .connect(pathOf(third), { bearer: two.secret })
            .pipe(Effect.flatMap(({ sent }) => as(Coded)(sent?.json)));
          assert.deepStrictEqual(over, { status: 409, code: "forward_limit" });
          // Somebody else still gets in.
          yield* open(at, { cookie: at.cookie }, pathOf(third));
          // And Bob does once one of his connections ends.
          yield* leaving.client.leave(1000);
          yield* leaving.done;
          yield* open(at, { bearer: two.secret }, pathOf(third));
        }),
      ),
    );
  });

  describe("history", () => {
    it.effect("files an entry even when its caller leaves while it waits to commit", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const commits = yield* CommitCoordinator;
          const inside = yield* Deferred.make<void>();
          const held = yield* Deferred.make<void>();
          // Another commit holds the writer, as a busy node's does.
          const busy = yield* Effect.forkChild(
            commits.commit(
              Effect.andThen(
                Deferred.succeed(inside, undefined),
                Effect.as(Deferred.await(held), { result: undefined }),
              ),
            ),
          );
          yield* Deferred.await(inside);
          const leaving = yield* Effect.forkChild(
            Effect.scoped(at.connect(pathOf(at.running.id), { cookie: at.cookie })),
          );
          yield* Queue.take(at.dialed);
          yield* Fiber.interrupt(leaving).pipe(Effect.forkChild);
          yield* Deferred.succeed(held, undefined);
          yield* Fiber.join(busy);
          const client = yield* open(at);
          yield* client.put(encoder.encode("seen"));
          yield* yields(Queue.take(at.heard), "seen");
          yield* yields(filed, [[`{"port":${PORT}}`]]);
        }),
      ),
    );

    it.effect("lets no connection of a session carry bytes before its entry commits", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const commits = yield* CommitCoordinator;
          const inside = yield* Deferred.make<void>();
          const held = yield* Deferred.make<void>();
          const busy = yield* Effect.forkChild(
            commits.commit(
              Effect.andThen(
                Deferred.succeed(inside, undefined),
                Effect.as(Deferred.await(held), { result: undefined }),
              ),
            ),
          );
          yield* Deferred.await(inside);
          const first = yield* Effect.forkChild(open(at));
          yield* Queue.take(at.dialed);
          const second = yield* Effect.forkChild(open(at));
          yield* Queue.take(at.dialed);
          yield* Effect.repeat(Effect.yieldNow, { times: 200 });
          assert.isUndefined(second.pollUnsafe(), "the second waits for the first's entry");
          yield* yields(filed, []);
          yield* Deferred.succeed(held, undefined);
          yield* Fiber.join(busy);
          yield* Fiber.join(first);
          yield* Fiber.join(second);
          yield* yields(
            Effect.map(filed, (rows) => rows.length),
            1,
          );
        }),
      ),
    );

    it.effect("files a session again after a day", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          yield* open(at);
          yield* TestClock.adjust("23 hours");
          yield* open(at);
          yield* yields(
            Effect.map(filed, (rows) => rows.length),
            1,
          );
          yield* TestClock.adjust("1 hour");
          yield* open(at);
          yield* yields(
            Effect.map(filed, (rows) => rows.length),
            2,
          );
        }),
      ),
    );
  });

  describe("over a real socket", () => {
    it.effect("cancels a pending connection when the unit does not answer", () =>
      Effect.gen(function* () {
        const pending = new NodeNet.Socket();
        const dialed = yield* ForwardStream.dialNet(HOST, PORT, () => pending);
        const opening = yield* Effect.forkChild(Effect.flip(dialed.socket.reader), {
          startImmediately: true,
        });
        yield* TestClock.adjust("5 seconds");
        // Let a broken timeout fail the assertion without leaving the test waiting on connect.
        const cancelled = pending.destroyed;
        if (!cancelled) pending.destroy(new Error("still connecting"));
        const failure = yield* Fiber.join(opening);
        assert.include(failure.reason, { _tag: "SocketOpenError", kind: "Timeout" });
        assert.isTrue(cancelled);
      }),
    );

    it.effect("holds a finished upload until the unit took all of it", () =>
      Effect.gen(function* () {
        const unit = yield* realUnit("upload");
        yield* Effect.gen(function* () {
          const dialed = yield* ForwardStream.dialNet(HOST, unit.port);
          yield* dialed.socket.reader;
          const writes = yield* Scope.make();
          const writer = yield* Scope.provide(dialed.socket.writer, writes);
          // Far past every buffer, so most of it still waits in the node when its side ends.
          yield* Effect.forkChild(writer.write(new Uint8Array(STALLED_BYTES)), {
            startImmediately: true,
          });
          yield* Scope.close(writes, Exit.void);
          const flushing = yield* Effect.forkChild(dialed.flushed, { startImmediately: true });
          assert.isUndefined(flushing.pollUnsafe());
          unit.release();
          yield* Fiber.join(flushing);
        }).pipe(Effect.scoped);
        yield* yields(unit.received, STALLED_BYTES);
        yield* yields(unit.ended, "FIN");
      }),
    );

    it.effect("fails a flush whose unit reset the connection", () =>
      Effect.gen(function* () {
        const unit = yield* realUnit("upload");
        const dialed = yield* ForwardStream.dialNet(HOST, unit.port);
        yield* dialed.socket.reader;
        const writes = yield* Scope.make();
        const writer = yield* Scope.provide(dialed.socket.writer, writes);
        yield* Effect.forkChild(writer.write(new Uint8Array(STALLED_BYTES)), {
          startImmediately: true,
        });
        yield* Scope.close(writes, Exit.void);
        const flushing = yield* Effect.forkChild(Effect.exit(dialed.flushed), {
          startImmediately: true,
        });
        yield* unit.reset;
        const exit = yield* Fiber.join(flushing);
        assert.isTrue(Exit.isFailure(exit));
      }),
    );

    it.effect("keeps an upload alive while its unit stops reading", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const unit = yield* realUnit("upload");
          const node = yield* realNode(unit.port);
          const mint = yield* mintFor(at, world.org, at.cookie, "upload");
          const { ws, pull } = yield* wsTo(node, pathOf(at.running.id), mint.secret);
          let sent = 0;
          const upload = yield* Effect.forkChild(
            Effect.gen(function* () {
              let bytes: number = Forward.FORWARD_BOUNDS.windowBytes;
              while (sent < STALLED_BYTES) {
                while (bytes >= CHUNK.byteLength && sent < STALLED_BYTES) {
                  ws.send(CHUNK);
                  sent += CHUNK.byteLength;
                  bytes -= CHUNK.byteLength;
                }
                if (sent === STALLED_BYTES) break;
                for (const frame of yield* pull) {
                  const returned = Forward.creditOf(textOf(frame));
                  if (returned === undefined) return yield* Effect.die("expected credit");
                  bytes += returned;
                }
              }
              ws.send(Forward.EOF);
            }),
          );
          let last = 0;
          do {
            last = sent;
            for (let i = 0; i < 6; i++) yield* ping(ws);
          } while (last !== sent);
          assert.isAtLeast(sent, Forward.FORWARD_BOUNDS.windowBytes);
          assert.isBelow(sent, STALLED_BYTES);
          unit.release();
          yield* Fiber.join(upload);
          yield* yields(unit.received, STALLED_BYTES);
        }),
      ),
    );

    it.effect("answers pings while a download waits for credit and resumes without loss", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const unit = yield* realUnit("download");
          const node = yield* realNode(unit.port);
          const mint = yield* mintFor(at, world.org, at.cookie, "download");
          const { ws, pull } = yield* wsTo(node, pathOf(at.running.id), mint.secret);
          let received = 0;
          let pending = 0;
          let pinged = false;
          const { minFrameCharge, windowBytes } = Forward.FORWARD_BOUNDS;
          for (;;) {
            for (const frame of yield* pull) {
              if (typeof frame === "string") {
                assert.strictEqual(frame, Forward.EOF);
                assert.strictEqual(received, STALLED_BYTES);
                assert.isTrue(pinged);
                ws.send(Forward.EOF);
                const ended = yield* Effect.flip(pull);
                assert.strictEqual(
                  ended.reason._tag === "SocketCloseError" && ended.reason.code,
                  1000,
                );
                return;
              }
              received += frame.byteLength;
              pending += Math.max(frame.byteLength, minFrameCharge);
              if (pending > windowBytes - minFrameCharge) {
                if (!pinged) {
                  for (let i = 0; i < 6; i++) yield* ping(ws);
                  pinged = true;
                }
                ws.send(Forward.credit(pending));
                pending = 0;
              }
            }
          }
        }),
      ),
    );

    it.effect("logs a connection as the 101 it got, whether it closed or the node stopped", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const unit = yield* closingUnit(1);
          const mint = yield* mintFor(at, world.org, at.cookie, "logged");
          const logged = yield* Queue.unbounded<unknown>();
          const nodeScope = yield* Scope.make();
          const node = yield* realNode(unit.port, (event, fields) =>
            event === "http.request"
              ? Effect.asVoid(Queue.offer(logged, [fields["status"]]))
              : Effect.void,
          ).pipe(Scope.provide(nodeScope));
          const left = yield* wsTo(node, pathOf(at.running.id), mint.secret);
          left.ws.close();
          yield* yields(Queue.take(logged), [101]);
          yield* wsTo(node, pathOf(at.running.id), mint.secret);
          const stopping = yield* Effect.forkChild(Scope.close(nodeScope, Exit.void));
          yield* TestClock.adjust("1 minute");
          yield* yields(Queue.take(logged), [101]);
          yield* Fiber.join(stopping);
        }),
      ),
    );

    it.effect("closes every socket when the client sends a frame after its EOF", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const unit = yield* closingUnit(LEAK_RUNS);
          const node = yield* realNode(unit.port);
          const mint = yield* mintFor(at, world.org, at.cookie, "stray");
          const before = openFds();
          for (let run = 0; run < LEAK_RUNS; run++) {
            yield* strayAfterEof(node, pathOf(at.running.id), mint.secret);
          }
          yield* unit.allClosed;
          assert.isBelow(openFds() - before, LEAK_RUNS / 4);
        }),
      ),
    );

    it.effect("resets a connection whose FIN is still on its way, and closes it", () =>
      Effect.gen(function* () {
        const unit = yield* closingUnit(LEAK_RUNS);
        const before = openFds();
        for (let run = 0; run < LEAK_RUNS; run++) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const dialed = yield* ForwardStream.dialNet(HOST, unit.port);
              yield* dialed.socket.reader;
              const writes = yield* Scope.make();
              const writer = yield* Scope.provide(dialed.socket.writer, writes);
              yield* writer.write(new Uint8Array([1]));
              // The writer's end sends the FIN; a right lost in that same tick resets it.
              yield* Scope.close(writes, Exit.void);
              yield* dialed.reset;
            }),
          );
        }
        yield* unit.allClosed;
        assert.isBelow(openFds() - before, LEAK_RUNS / 4);
      }).pipe(Effect.scoped),
    );

    it.effect("resets the unit's program when the client vanishes mid-upload", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const at = yield* scene(world);
          const unit = yield* realUnit("upload");
          const node = yield* realNode(unit.port);
          const mint = yield* mintFor(at, world.org, at.cookie, "vanish-up");
          const client = yield* wsTo(node, pathOf(at.running.id), mint.secret);
          unit.release();
          client.ws.send(CHUNK);
          yield* ping(client.ws);
          client.ws.terminate();
          yield* yields(unit.ended, "ECONNRESET");
        }),
      ),
    );
  });
});
