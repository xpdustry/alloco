import { Access, type Catalog, Console, History } from "@alloco/contract";
import type { Signal } from "@alloco/core/events/EventBus.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { ADMIN, NOWHERE } from "#access/TestAccess.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import { FailpointsControl } from "#store/FailpointsControl.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import * as ConsoleSession from "./ConsoleSession.ts";
import {
  answers,
  answersProblem,
  bodyAs,
  type Client,
  Created,
  elsewhere,
  expectClosed,
  expectNext,
  expectRefused,
  harness,
  inviteBob,
  jsonText,
  ORIGIN,
  seed,
  signIn,
  socketPair,
  testWith,
  untilClosed,
  withApi,
} from "./TestHttp.ts";

type Harness = Effect.Success<typeof harness>;

/** A running unit whose console is attached, and lines the server already printed. */
const attached = Effect.fn("ConsoleTest.attached")(function* (
  world: TestLifecycle.World,
  printed: ReadonlyArray<string> = [],
  spec = TestLifecycle.SPEC,
) {
  const http = yield* harness;
  const cookie = yield* signIn(http.send);
  const { project, first, second } = yield* seed(http.send, cookie, world.org);
  yield* TestLifecycle.desireSpec(first.id, spec);
  const start = yield* http.send(`/v1/units/${first.id}/actions/start`, {
    method: "POST",
    cookie,
  });
  assert.strictEqual(start.status, 200);
  const container = yield* TestLifecycle.started(first.id);
  yield* TestLifecycle.consoleAttached(first.id);
  const seen = yield* http.broker.subscribe(first.id);
  const recorded = yield* seen.pipe(
    Stream.take(printed.length),
    Stream.runCollect,
    Effect.forkScoped,
  );
  yield* TestLifecycle.print(
    container,
    Arr.join(
      Arr.map(printed, (line) => `${line}\n`),
      "",
    ),
  );
  yield* Fiber.join(recorded);
  return { ...http, cookie, project, unit: first, second, container };
});

/** Prints a line and waits until the console recorded it. */
const printLine = Effect.fn("ConsoleTest.printLine")(function* (
  scene: Effect.Success<ReturnType<typeof attached>>,
  text: string,
) {
  const seen = yield* scene.broker.subscribe(scene.unit.id);
  const recorded = yield* seen.pipe(Stream.runHead, Effect.forkScoped);
  yield* TestLifecycle.print(scene.container, `${text}\n`);
  yield* Fiber.join(recorded);
});

const open = Effect.fn("ConsoleTest.open")(function* (
  http: Harness,
  path: string,
  request: Parameters<Harness["connect"]>[1],
) {
  const { client, sent } = yield* http.connect(path, request);
  if (client === undefined) {
    return yield* Effect.die(`refused with ${sent?.status ?? "nothing"}: ${String(sent?.json)}`);
  }
  return client;
});

const texts = (frames: ReadonlyArray<Console.ConsoleServerFrame>) =>
  Arr.map(frames, (frame) =>
    frame.type === "line" ? `${frame.stream}:${frame.text}` : frame.type,
  );

/** A frame as compared: a line's time is the clock's, not the test's to pin. */
const timeless = (frame: Console.ConsoleServerFrame): unknown => {
  if (frame.type !== "line") return frame;
  const { at: _at, ...rest } = frame;
  return rest;
};

const take = (client: Client, n: number) =>
  Effect.forEach(Arr.range(1, n), () => Effect.orDie(client.next), { concurrency: 1 });

const expectStdin = (scene: { readonly container: TestLifecycle.Container }, expected: string) =>
  Effect.map(TestLifecycle.stdinOf(scene.container), (written) =>
    assert.strictEqual(written, expected),
  );

const withConsole = testWith(attached);

/** Who sent the unit which commands, newest first, once whatever is being filed is. */
const senders = Effect.fn("ConsoleTest.senders")(function* (
  scene: Effect.Success<ReturnType<typeof attached>>,
) {
  yield* Effect.yieldNow.pipe(Effect.repeat({ times: 100 }));
  const page = yield* scene.send
    .get(`/v1/history?scope=unit:${scene.unit.id}&search=unit.console.sent`, scene.cookie)
    .pipe(bodyAs(History.HistoryPage));
  // Only ever a first word: what follows it may hold a secret.
  for (const { detail } of page.entries)
    assert.isEmpty(Object.keys(detail).filter((key) => key !== "command"));
  return Arr.map(
    page.entries,
    (entry) => `${entry.actorName?.name ?? "?"} ${String(entry.detail["command"] ?? "(unsaid)")}`,
  );
});

layer(TestStore.platform, { buildPerTest: true })("console", (it) => {
  describe("websocket", () => {
    it.effect("replays after a cursor or the recent tail, then streams live lines", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world, ["one", "two", "three"]);
          const path = `/v1/units/${scene.unit.id}/console`;

          const tail = yield* open(scene, path, { cookie: scene.cookie });
          const tailed4 = yield* take(tail, 4);
          assert.deepStrictEqual(texts(tailed4), [
            "stdout:one",
            "stdout:two",
            "stdout:three",
            "ready",
          ]);

          const after = yield* open(scene, `${path}?after=2`, { cookie: scene.cookie });
          const replayed = yield* take(after, 2);
          assert.deepStrictEqual(Arr.map(replayed, timeless), [
            { type: "line", seq: 3, stream: "stdout", text: "three" },
            { type: "ready", latestSeq: 3 },
          ]);

          yield* printLine(scene, "four");
          const live = yield* after.next;
          assert.deepInclude(live, { type: "line", seq: 4, text: "four" });
          const tailed = yield* tail.next;
          assert.deepInclude(tailed, { type: "line", seq: 4, text: "four" });
        }),
      ),
    );

    it.effect(
      "sends a command to stdin and echoes it to every watcher",
      withConsole(function* (scene) {
        const client = yield* open(scene, `/v1/units/${scene.unit.id}/console`, {
          cookie: scene.cookie,
        });
        yield* expectNext(client, { type: "ready", latestSeq: 0 });
        yield* client.say({ type: "command", line: "say hello" });
        const answered = yield* take(client, 2);
        assert.sameDeepMembers(Arr.map(answered, timeless), [
          { type: "line", seq: 1, stream: "stdin", text: "say hello" },
          { type: "sent", seq: 1 },
        ]);
        yield* expectStdin(scene, "say hello\n");

        yield* client.say({ type: "command", line: "two\nlines" });
        yield* expectNext(client, { type: "error", code: "invalid_frame" });
        yield* client.say({ type: "command", line: "x".repeat(4096) });
        yield* expectNext(client, {
          type: "error",
          code: "write_failed",
          message: Console.COMMAND_TOO_LONG,
        });
        yield* client.say("not json");
        yield* expectNext(client, { type: "error", code: "invalid_frame" });
        yield* expectStdin(scene, "say hello\n");
      }),
    );

    it.effect(
      "files each command's first word, once per person or token every few minutes",
      withConsole(function* (scene, world) {
        const path = `/v1/units/${scene.unit.id}/console`;
        const minted = yield* scene
          .send("/v1/me/tokens", {
            method: "POST",
            cookie: scene.cookie,
            json: {
              expiresAt: null,
              name: "agent",
              grants: [{ scope: Access.orgScope(world.org), roleId: Access.OPERATOR_ROLE_ID }],
            },
          })
          .pipe(bodyAs(Created));
        const client = yield* open(scene, path, { cookie: scene.cookie });
        yield* expectNext(client, { type: "ready", latestSeq: 0 });
        const say = (line: string) =>
          Effect.andThen(client.say({ type: "command", line }), take(client, 2));
        const post = (who: { readonly cookie: string } | { readonly bearer: string }) =>
          answers(
            scene.send(`${path}/commands`, { method: "POST", ...who, json: { command: "list" } }),
            200,
          );

        const [me, agent] = [ADMIN.username, "agent"];
        yield* say("  login hunter2");
        yield* say("list");
        yield* say("list all");
        yield* post({ cookie: scene.cookie });
        yield* take(client, 1);
        assert.sameMembers(yield* senders(scene), [`${me} list`, `${me} login`]);
        yield* post({ bearer: minted.secret });
        yield* take(client, 1);
        assert.sameMembers(yield* senders(scene), [`${agent} list`, `${me} list`, `${me} login`]);

        yield* TestClock.adjust("5 minutes");
        yield* say("list");
        yield* TestClock.adjust("1 second");
        yield* say("x".repeat(500));
        const [long, again, ...earlier] = yield* senders(scene);
        assert.strictEqual(long, `${me} ${"x".repeat(64)}`);
        assert.strictEqual(again, `${me} list`);
        assert.lengthOf(earlier, 3);

        yield* client.say({ type: "command", line: "two\nlines" });
        yield* expectNext(client, { type: "error", code: "invalid_frame" });
        assert.lengthOf(yield* senders(scene), 5);
      }),
    );

    it.effect("files no word for a server whose console is off", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world, [], { ...TestLifecycle.SPEC, console: false });
          const client = yield* open(scene, `/v1/units/${scene.unit.id}/console`, {
            cookie: scene.cookie,
          });
          yield* expectNext(client, { type: "ready", latestSeq: 0 });
          yield* client.say({ type: "command", line: "hunter2" });
          yield* take(client, 2);
          const sent = yield* senders(scene);
          assert.deepStrictEqual(sent, [`${ADMIN.username} (unsaid)`]);
        }),
      ),
    );

    it.effect(
      "files no word for a container taken over as it was found",
      withConsole(function* (scene) {
        // As the reconciler does when it adopts a container it did not make (`takeContainer`).
        yield* TestStore.write(
          WriteSql.use(
            (sql) => sql`UPDATE unit SET applied_spec_id = NULL WHERE id = ${scene.unit.id}`,
          ),
        );
        const client = yield* open(scene, `/v1/units/${scene.unit.id}/console`, {
          cookie: scene.cookie,
        });
        yield* expectNext(client, { type: "ready", latestSeq: 0 });
        yield* client.say({ type: "command", line: "login hunter2" });
        yield* take(client, 2);
        const sent = yield* senders(scene);
        assert.deepStrictEqual(sent, [`${ADMIN.username} (unsaid)`]);
      }),
    );

    it.effect(
      "sends a command the store cannot file, and files the next",
      withConsole(function* (scene) {
        const failpoints = yield* FailpointsControl;
        const client = yield* open(scene, `/v1/units/${scene.unit.id}/console`, {
          cookie: scene.cookie,
        });
        yield* expectNext(client, { type: "ready", latestSeq: 0 });
        yield* failpoints.arm("sqliteFull", 100);
        yield* client.say({ type: "command", line: "stop" });
        yield* take(client, 2);
        yield* expectStdin(scene, "stop\n");
        assert.isEmpty(yield* senders(scene));
        yield* failpoints.disarm("sqliteFull");
        yield* client.say({ type: "command", line: "stop" });
        yield* take(client, 2);
        assert.deepStrictEqual(yield* senders(scene), [`${ADMIN.username} stop`]);
      }),
    );

    it.effect(
      "refuses an oversized message before parsing it, whatever it holds",
      withConsole(function* (scene) {
        const client = yield* open(scene, `/v1/units/${scene.unit.id}/console`, {
          cookie: scene.cookie,
        });
        yield* expectNext(client, { type: "ready", latestSeq: 0 });
        // A valid command padded past the limit: parsed, it would reach stdin.
        yield* client.say({ type: "command", line: "op mallory", pad: "x".repeat(64 * 1024) });
        yield* expectNext(client, { type: "error", code: "frame_too_large" });
        yield* expectStdin(scene, "");
      }),
    );

    it.effect(
      "refuses another organisation's member a server as one that never was",
      withConsole(function* (scene) {
        const other = yield* elsewhere(scene.send, scene.cookie);
        yield* inviteBob(
          scene.send,
          scene.cookie,
          Access.orgScope(other.org.id),
          Access.OWNER_ROLE_ID,
        );
        const bob = yield* signIn(scene.send, "bob");
        const missing = `unt_${NOWHERE}`;
        const refusal = Effect.fn(function* (unit: string) {
          const connected = yield* scene.connect(`/v1/units/${unit}/console`, {
            cookie: bob,
            origin: ORIGIN,
          });
          const problem = yield* expectRefused(connected, 404);
          // Each answer names its own request.
          const text = yield* jsonText(connected.sent?.json);
          return { problem, body: text.replace(/"instance":"[^"]*"/u, "").replaceAll(unit, "unt") };
        });
        const foreign = yield* refusal(scene.unit.id);
        const never = yield* refusal(missing);
        assert.deepStrictEqual(foreign, never);
        // Their own server opens, so the refusal is the server's and not the socket's.
        const own = yield* open(scene, `/v1/units/${other.unit.id}/console`, {
          cookie: bob,
          origin: ORIGIN,
        });
        yield* expectNext(own, { type: "ready", latestSeq: 0 });
      }),
    );

    it.effect(
      "refuses a cross-origin cookie upgrade, and needs no Origin for a bearer",
      withConsole(function* (scene, world) {
        const path = `/v1/units/${scene.unit.id}/console`;
        const evil = yield* scene.connect(path, {
          cookie: scene.cookie,
          origin: "https://evil.test",
        });
        yield* expectRefused(evil, 403);
        const bare = yield* scene.connect(path, { cookie: scene.cookie, origin: false });
        yield* expectRefused(bare, 403);
        const anonymous = yield* scene.connect(path, { origin: ORIGIN });
        yield* expectRefused(anonymous, 401);

        const minted = yield* scene
          .send("/v1/me/tokens", {
            method: "POST",
            cookie: scene.cookie,
            json: {
              expiresAt: null,
              name: "agent",
              grants: [{ scope: Access.orgScope(world.org), roleId: Access.VIEWER_ROLE_ID }],
            },
          })
          .pipe(bodyAs(Created));
        const agent = yield* open(scene, path, { bearer: minted.secret });
        yield* expectNext(agent, { type: "ready", latestSeq: 0 });
        const plain = yield* scene.send.get(path, scene.cookie);
        assert.strictEqual(plain.status, 426);
      }),
    );

    it.effect(
      "refuses commands once console.send is taken away, and keeps streaming",
      withConsole(function* (scene, world) {
        const membership = yield* inviteBob(
          scene.send,
          scene.cookie,
          Access.orgScope(world.org),
          Access.OPERATOR_ROLE_ID,
        );
        const bob = yield* signIn(scene.send, "bob");
        const client = yield* open(scene, `/v1/units/${scene.unit.id}/console`, { cookie: bob });
        yield* expectNext(client, { type: "ready", latestSeq: 0 });

        yield* scene.send.patch(`/v1/memberships/${membership.id}`, scene.cookie, {
          roleId: Access.VIEWER_ROLE_ID,
        });
        yield* client.say({ type: "command", line: "op bob" });
        yield* expectNext(client, {
          type: "error",
          code: "forbidden",
          message: "Sending to this console needs “Send console commands”.",
        });
        yield* expectStdin(scene, "");

        yield* printLine(scene, "still here");
        yield* expectNext(client, { type: "line", text: "still here" });
      }),
    );

    it.effect(
      "refuses a command queued behind a stalled write once console.send is taken away",
      withConsole(function* (scene, world) {
        const membership = yield* inviteBob(
          scene.send,
          scene.cookie,
          Access.orgScope(world.org),
          Access.OPERATOR_ROLE_ID,
        );
        const bob = yield* signIn(scene.send, "bob");
        const path = `/v1/units/${scene.unit.id}/console`;
        const client = yield* open(scene, path, { cookie: bob });
        yield* expectNext(client, { type: "ready", latestSeq: 0 });

        // The server stops reading its stdin with a line half written.
        const stalled = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const first = yield* scene.broker
          .write(
            scene.unit.id,
            "save-all",
            Deferred.succeed(stalled, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(() => Effect.void),
            ),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(stalled);
        yield* client.say({ type: "command", line: "op bob" });
        const posted = yield* scene.send
          .post(`${path}/commands`, bob, { command: "deop admin" })
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 100 }));

        yield* scene.send.patch(`/v1/memberships/${membership.id}`, scene.cookie, {
          roleId: Access.VIEWER_ROLE_ID,
        });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(first);
        yield* expectNext(client, { type: "line", text: "save-all" });
        yield* expectNext(client, { type: "error", code: "forbidden" });
        assert.strictEqual((yield* Fiber.join(posted)).status, 403);
        yield* expectStdin(scene, "save-all\n");
        assert.isEmpty(yield* senders(scene));
      }),
    );

    it.effect(
      "takes no command from a session once it views as someone else, though they may send",
      withConsole(function* (scene, world) {
        const { person } = yield* inviteBob(
          scene.send,
          scene.cookie,
          Access.orgScope(world.org),
          Access.OPERATOR_ROLE_ID,
        );
        const path = `/v1/units/${scene.unit.id}/console`;
        const before = yield* open(scene, path, { cookie: scene.cookie });
        yield* expectNext(before, { type: "ready", latestSeq: 0 });
        yield* answers(scene.send.post(`/v1/people/${person.id}/view`, scene.cookie), 204);
        const during = yield* open(scene, path, { cookie: scene.cookie });
        yield* expectNext(during, { type: "ready", latestSeq: 0 });
        for (const client of [before, during]) {
          yield* client.say({ type: "command", line: "stop" });
          yield* expectNext(client, { type: "error", code: "forbidden" });
        }
        yield* expectStdin(scene, "");
      }),
    );

    it.effect(
      "refuses a token beyond its grants, and ends a token's console at its expiry",
      withConsole(function* (scene, world) {
        const base = `/v1/units/${scene.unit.id}/console`;
        const mint = (grant: Access.TokenGrant, expiresAt?: string) =>
          scene
            .send("/v1/me/tokens", {
              method: "POST",
              cookie: scene.cookie,
              json: {
                expiresAt: null,
                name: "agent",
                grants: [grant],
                ...(expiresAt === undefined ? {} : { expiresAt }),
              },
            })
            .pipe(bodyAs(Created));
        const viewer = yield* mint({
          scope: Access.orgScope(world.org),
          permission: "status.read",
        });
        const refusedSocket = yield* scene.connect(base, { bearer: viewer.secret });
        yield* expectRefused(refusedSocket, 403);
        yield* answersProblem(
          scene.send(`${base}/commands`, {
            method: "POST",
            bearer: viewer.secret,
            json: { command: "list" },
          }),
          403,
        );

        const now = yield* Clock.currentTimeMillis;
        const operator = yield* mint(
          { scope: Access.orgScope(world.org), roleId: Access.OPERATOR_ROLE_ID },
          DateTime.formatIso(DateTime.makeUnsafe(now + 15 * 60_000)),
        );
        const client = yield* open(scene, base, { bearer: operator.secret });
        yield* expectNext(client, { type: "ready", latestSeq: 0 });
        yield* client.say({ type: "command", line: "op bob" });
        yield* take(client, 2);
        yield* expectStdin(scene, "op bob\n");
        yield* TestClock.adjust("15 minutes");
        yield* expectClosed(client, 1008, "expired");
      }),
    );

    it.effect(
      "fails closed when its event subscription overflows",
      withConsole(
        function* (scene) {
          const client = yield* open(scene, `/v1/units/${scene.unit.id}/console`, {
            cookie: scene.cookie,
          });
          yield* expectNext(client, { type: "ready", latestSeq: 0 });
          yield* TestCatalog.retire(scene.second.id);
          yield* expectClosed(client, 1013, "overflow");
        },
        { ring: { subscriberBuffer: 1 } },
      ),
    );
  });

  describe("admission", () => {
    const rightsChanged = (world: TestLifecycle.World, at: Catalog.Unit["createdAt"]): Signal => ({
      _tag: "event",
      event: {
        id: `evt_${"0".repeat(26)}`,
        type: "rights.changed",
        at,
        scope: Access.orgScope(world.org),
        resourceId: world.org,
        revision: null,
        data: {},
      },
      commit: 0,
    });

    /** A session served straight over an in-memory socket, its signals and standing in hand. */
    const direct = Effect.fn("ConsoleTest.direct")(function* (
      scene: Effect.Success<ReturnType<typeof attached>>,
      options: {
        readonly pending?: ReadonlyArray<Signal>;
        readonly standing?: ConsoleSession.Sending;
        readonly after?: number;
        readonly capacity?: number;
        /** Runs right after the store is first read for a command: what lands while it is in flight. */
        readonly afterFirstRead?: (
          standing: Ref.Ref<Option.Option<ConsoleSession.Sending>>,
          signals: Queue.Queue<Signal, never>,
        ) => Effect.Effect<void>;
      } = {},
    ) {
      const signals = yield* Queue.unbounded<Signal, never>();
      yield* Queue.offerAll(signals, options.pending ?? []);
      const first = options.standing ?? { file: () => Effect.void, expiresAt: null };
      const standing = yield* Ref.make(Option.some(first));
      const reads = yield* Ref.make(0);
      const restand = Effect.gen(function* () {
        const read = yield* Ref.get(standing);
        const count = yield* Ref.updateAndGet(reads, (n) => n + 1);
        if (count === 1 && options.afterFirstRead !== undefined) {
          yield* options.afterFirstRead(standing, signals);
        }
        return read;
      });
      const pair = yield* socketPair(options.capacity);
      const socket = yield* pair.upgrade;
      const lines = yield* scene.broker.subscribe(scene.unit.id);
      yield* Effect.forkScoped(
        ConsoleSession.serve(scene.broker, {
          unitId: scene.unit.id,
          after: options.after,
          first,
          restand,
          sending: restand,
          signals,
          lines,
          socket,
        }),
      );
      return { client: pair.end, signals, standing };
    });

    const PRINTED = Arr.map(Arr.range(1, 40), (n) => `line ${n}`);

    it.effect(
      "refuses a command whose write was revoked while it was in flight",
      withConsole(function* (scene, world) {
        const session = yield* direct(scene, {
          afterFirstRead: (standing, signals) =>
            Effect.andThen(
              Ref.set(standing, Option.some({ file: null, expiresAt: null })),
              Queue.offer(signals, rightsChanged(world, scene.unit.createdAt)),
            ),
        });
        yield* expectNext(session.client, { type: "ready", latestSeq: 0 });
        yield* session.client.say({ type: "command", line: "op mallory" });
        yield* expectNext(session.client, { type: "error", code: "forbidden" });
        yield* expectStdin(scene, "");
      }),
    );

    /** What a replay sent once it was cut short: never all of it, never `ready`. */
    const expectCutShort = (
      seen: Effect.Success<ReturnType<typeof untilClosed>>,
      code: number,
      reason: string,
    ) => {
      assert.deepStrictEqual(seen.closed, { code, reason });
      assert.notInclude(
        Arr.map(seen.frames, (frame) => frame.type),
        "ready",
      );
      assert.isAtMost(seen.frames.length, 2);
    };

    it.effect("withholds every line until a rights change seen while admitting settles", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world, ["secret"]);
          const rights = rightsChanged(world, scene.unit.createdAt);
          const revoked = yield* direct(scene, { pending: [rights] });
          yield* Ref.set(revoked.standing, Option.none());
          yield* expectClosed(revoked.client, 1008, "forbidden");
          const overflowed = yield* direct(scene, {
            pending: [{ _tag: "overflow", resumeSeq: 0 }],
          });
          yield* expectClosed(overflowed.client, 1013, "overflow");
          const kept = yield* direct(scene, {
            pending: [rights],
            standing: { file: null, expiresAt: null },
          });
          yield* expectNext(kept.client, { type: "line", text: "secret" });
        }),
      ),
    );

    it.effect("stops a replay mid-way once console.read is taken away", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world, PRINTED);
          const session = yield* direct(scene, { after: 0, capacity: 1 });
          yield* expectNext(session.client, { type: "line", seq: 1 });
          yield* Ref.set(session.standing, Option.none());
          yield* Queue.offer(session.signals, rightsChanged(world, scene.unit.createdAt));
          const seen = yield* untilClosed(session.client);
          expectCutShort(seen, 1008, "forbidden");
        }),
      ),
    );

    it.effect("stops a replay mid-way at the credential's expiry", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world, PRINTED);
          const now = yield* Clock.currentTimeMillis;
          const session = yield* direct(scene, {
            after: 0,
            capacity: 1,
            standing: { file: () => Effect.void, expiresAt: now + 50_000 },
          });
          yield* expectNext(session.client, { type: "line", seq: 1 });
          yield* TestClock.adjust("60 seconds");
          const seen = yield* untilClosed(session.client);
          expectCutShort(seen, 1008, "expired");
        }),
      ),
    );

    it.effect("stops a replay mid-way when its event subscription overflows", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world, PRINTED);
          const session = yield* direct(scene, { after: 0, capacity: 1 });
          yield* expectNext(session.client, { type: "line", seq: 1 });
          yield* Queue.offer(session.signals, { _tag: "overflow", resumeSeq: 0 });
          const seen = yield* untilClosed(session.client);
          expectCutShort(seen, 1013, "overflow");
        }),
      ),
    );
  });

  describe("agent rest", () => {
    it.effect(
      "attaches the console of a unit started over the API, with no attach by hand",
      withApi(function* (http, world) {
        const cookie = yield* signIn(http.send);
        const { first, second } = yield* seed(http.send, cookie, world.org);
        yield* TestLifecycle.desire(first.id);
        yield* answers(
          http.send(`/v1/units/${first.id}/actions/start`, { method: "POST", cookie }),
          200,
        );
        const container = yield* TestLifecycle.started(first.id);
        const active = yield* TestLifecycle.consoleAttached(first.id);
        assert.strictEqual(active.containerId, container);

        const client = yield* open(http, `/v1/units/${first.id}/console`, { cookie });
        yield* expectNext(client, { type: "ready", latestSeq: 0 });
        const sent = yield* http.send(`/v1/units/${first.id}/console/commands`, {
          method: "POST",
          cookie,
          json: { command: "list" },
        });
        assert.deepStrictEqual(sent.json, { seq: 1 });
        yield* expectNext(client, { type: "line", seq: 1, stream: "stdin", text: "list" });
        yield* TestLifecycle.print(container, "There are 0 of a max of 20 players online\n");
        yield* expectNext(client, { type: "line", seq: 2, stream: "stdout" });
        yield* expectStdin({ container }, "list\n");

        // If the broker loses its attach while the unit keeps running, the next snapshot recovers it.
        yield* Effect.flatMap(ConsoleBroker, (broker) => broker.detach(first.id));
        yield* TestLifecycle.desire(second.id);
        yield* answers(
          http.send(`/v1/units/${second.id}/actions/start`, { method: "POST", cookie }),
          200,
        );
        yield* TestLifecycle.started(second.id);
        const recovered = yield* TestLifecycle.consoleAttached(first.id);
        assert.strictEqual(recovered.containerId, container);
        yield* answers(
          http.send(`/v1/units/${first.id}/console/commands`, {
            method: "POST",
            cookie,
            json: { command: "say back" },
          }),
          200,
        );
        yield* expectStdin({ container }, "list\nsay back\n");
      }),
    );

    it.effect(
      "holds a command sent before ready until the run's attach takes stdin",
      withConsole(function* (scene) {
        const broker = yield* ConsoleBroker;
        const active = yield* TestLifecycle.consoleAttached(scene.unit.id);
        // The run is up but its attach not yet: what a client sees right after a start.
        yield* broker.detach(scene.unit.id);
        const client = yield* open(scene, `/v1/units/${scene.unit.id}/console`, {
          cookie: scene.cookie,
        });
        yield* client.say({ type: "command", line: "say early" });
        yield* expectNext(client, { type: "ready", latestSeq: 0 });
        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 100 }));
        yield* broker.attach(scene.unit.id, active.containerId, active.generation);
        const answered = yield* take(client, 2);
        assert.sameDeepMembers(Arr.map(answered, timeless), [
          { type: "line", seq: 1, stream: "stdin", text: "say early" },
          { type: "sent", seq: 1 },
        ]);
        yield* expectStdin(scene, "say early\n");

        // Nothing attaches: refused once the wait is over, never before.
        yield* broker.detach(scene.unit.id);
        yield* client.say({ type: "command", line: "say late" });
        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 100 }));
        yield* TestClock.adjust("2 seconds");
        yield* expectNext(client, { type: "error", code: "not_attached" });
        yield* expectStdin(scene, "say early\n");
      }),
    );
    it.effect("reads further back a page at a time with before", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world, ["l1", "l2", "l3", "l4", "l5", "l6"]);
          const page = (query: string) =>
            scene.send.get(`/v1/units/${scene.unit.id}/console/output?${query}`, scene.cookie).pipe(
              bodyAs(Console.ConsoleOutput),
              Effect.map((output) => ({
                ...output,
                lines: Arr.map(output.lines, (line) => line.text),
              })),
            );
          const newest = yield* page("before=6&limit=2");
          assert.deepStrictEqual(newest.lines, ["l4", "l5"]);
          assert.deepInclude(newest, { oldestSeq: 4, latestSeq: 6, truncated: false });
          const [oldest, none, window, past] = yield* Effect.all(
            [
              page("before=4&limit=5"),
              page("before=1"),
              page("after=2&before=5"),
              page("before=99&limit=1"),
            ],
            { concurrency: 1 },
          );
          // Fewer than the limit: nothing older is kept.
          assert.deepStrictEqual(oldest.lines, ["l1", "l2", "l3"]);
          assert.deepStrictEqual(none.lines, []);
          // Bounded below by after, and above by the newest line held.
          assert.deepStrictEqual(window.lines, ["l3", "l4"]);
          assert.deepStrictEqual(past.lines, ["l6"]);
        }),
      ),
    );

    it.effect("sends a command and reads output after a cursor; 409 when nothing is attached", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world, ["booted"]);
          const base = `/v1/units/${scene.unit.id}/console`;
          const refused = yield* scene.send.post(`${base}/commands`, scene.cookie, {
            command: "é".repeat(2048),
          });
          assert.strictEqual(refused.status, 409);
          assert.deepInclude(refused.json, {
            code: "console_command_too_long",
            detail: Console.COMMAND_TOO_LONG,
          });
          const sent = yield* scene.send.post(`${base}/commands`, scene.cookie, {
            command: "list",
          });
          assert.strictEqual(sent.status, 200);
          assert.deepStrictEqual(sent.json, { seq: 2 });
          yield* expectStdin(scene, "list\n");

          const output = yield* scene.send.get(`${base}/output?after=1`, scene.cookie);
          assert.strictEqual(output.status, 200);
          assert.deepInclude(output.json, { oldestSeq: 2, latestSeq: 2, truncated: false });
          const tail = yield* scene.send.get(`${base}/output?limit=1`, scene.cookie);
          assert.deepInclude(tail.json, { oldestSeq: 2, latestSeq: 2 });

          yield* answers(
            scene.send.post(`/v1/units/${scene.unit.id}/actions/stop`, scene.cookie),
            200,
          );
          yield* TestLifecycle.consoleDetached(scene.unit.id);
          const detached = yield* answersProblem(
            scene.send.post(`${base}/commands`, scene.cookie, { command: "list" }),
            409,
          );
          assert.strictEqual(detached.type, "https://alloco.dev/problems/conflict");
        }),
      ),
    );

    it.effect(
      "sends a command the store cannot file, and files the next",
      withConsole(function* (scene) {
        const failpoints = yield* FailpointsControl;
        const post = answers(
          scene.send.post(`/v1/units/${scene.unit.id}/console/commands`, scene.cookie, {
            command: "stop",
          }),
          200,
        );
        yield* failpoints.arm("sqliteFull", 100);
        yield* post;
        yield* expectStdin(scene, "stop\n");
        assert.isEmpty(yield* senders(scene));
        yield* failpoints.disarm("sqliteFull");
        yield* post;
        assert.deepStrictEqual(yield* senders(scene), [`${ADMIN.username} stop`]);
      }),
    );

    it.effect(
      "needs console.send to send and console.read to read, and hides other organisations",
      withConsole(function* (scene, world) {
        const base = `/v1/units/${scene.unit.id}/console`;
        yield* inviteBob(scene.send, scene.cookie, Access.orgScope(world.org));
        const bob = yield* signIn(scene.send, "bob");
        yield* answersProblem(scene.send.post(`${base}/commands`, bob, { command: "x" }), 403);
        const read = yield* scene.send.get(`${base}/output`, bob);
        assert.strictEqual(read.status, 200);
        yield* expectStdin(scene, "");

        const { unit: theirs } = yield* elsewhere(scene.send, scene.cookie);
        const hidden = yield* scene.send.get(`/v1/units/${theirs.id}/console/output`, bob);
        yield* answersProblem(Effect.succeed(hidden), 404);
        assert.deepInclude(hidden.json, { id: theirs.id });
      }),
    );
  });
});
