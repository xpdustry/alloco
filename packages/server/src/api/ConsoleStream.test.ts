import { Access, type Catalog, type Console } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as TestCatalog from "#catalog/TestCatalog.ts";
import { ConsoleBroker } from "#console/ConsoleBroker.ts";
import type { Signal } from "#events/EventBus.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import * as ConsoleSession from "./ConsoleSession.ts";
import {
  answers,
  answersProblem,
  as,
  type Client,
  expectClosed,
  expectNext,
  expectRefused,
  Created,
  elsewhere,
  harness,
  inviteBob,
  ORIGIN,
  seed,
  signIn,
  socketPair,
  untilClosed,
} from "./TestHttp.ts";

type Harness = Effect.Success<typeof harness>;

/** A running unit whose console is attached, and lines the server already printed. */
const attached = Effect.fn("ConsoleTest.attached")(function* (
  world: TestLifecycle.World,
  printed: ReadonlyArray<string> = [],
) {
  const http = yield* harness;
  const cookie = yield* signIn(http.send);
  const { project, first, second } = yield* seed(http.send, cookie, world.org);
  yield* TestLifecycle.desire(first.id);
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

    it.effect("sends a command to stdin and echoes it to every watcher", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world);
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
          yield* client.say("not json");
          yield* expectNext(client, { type: "error", code: "invalid_frame" });
          yield* expectStdin(scene, "say hello\n");
        }),
      ),
    );

    it.effect("refuses an oversized message before parsing it, whatever it holds", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world);
          const client = yield* open(scene, `/v1/units/${scene.unit.id}/console`, {
            cookie: scene.cookie,
          });
          yield* expectNext(client, { type: "ready", latestSeq: 0 });
          // A valid command padded past the limit: parsed, it would reach stdin.
          yield* client.say({ type: "command", line: "op mallory", pad: "x".repeat(64 * 1024) });
          yield* expectNext(client, { type: "error", code: "frame_too_large" });
          yield* expectStdin(scene, "");
        }),
      ),
    );

    it.effect("refuses a cross-origin cookie upgrade, and needs no Origin for a bearer", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world);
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
                name: "agent",
                grants: [{ scope: Access.orgScope(world.org), roleId: Access.VIEWER_ROLE_ID }],
              },
            })
            .pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
          const agent = yield* open(scene, path, { bearer: minted.secret });
          yield* expectNext(agent, { type: "ready", latestSeq: 0 });
          const plain = yield* scene.send(path, { cookie: scene.cookie });
          assert.strictEqual(plain.status, 426);
        }),
      ),
    );

    it.effect("refuses commands once console write is revoked, and keeps streaming", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world);
          const membership = yield* inviteBob(
            scene.send,
            scene.cookie,
            Access.orgScope(world.org),
            Access.OPERATOR_ROLE_ID,
          );
          const bob = yield* signIn(scene.send, "bob");
          const client = yield* open(scene, `/v1/units/${scene.unit.id}/console`, { cookie: bob });
          yield* expectNext(client, { type: "ready", latestSeq: 0 });

          yield* scene.send(`/v1/memberships/${membership.id}`, {
            method: "PATCH",
            cookie: scene.cookie,
            json: { roleId: Access.VIEWER_ROLE_ID },
          });
          yield* client.say({ type: "command", line: "op bob" });
          yield* expectNext(client, { type: "error", code: "forbidden" });
          yield* expectStdin(scene, "");

          yield* printLine(scene, "still here");
          yield* expectNext(client, { type: "line", text: "still here" });
        }),
      ),
    );

    it.effect("refuses a token beyond its grants, and ends a token's console at its expiry", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world);
          const base = `/v1/units/${scene.unit.id}/console`;
          const mint = (grant: Access.TokenGrant, expiresAt?: string) =>
            scene
              .send("/v1/me/tokens", {
                method: "POST",
                cookie: scene.cookie,
                json: {
                  name: "agent",
                  grants: [grant],
                  ...(expiresAt === undefined ? {} : { expiresAt }),
                },
              })
              .pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
          const viewer = yield* mint({
            scope: Access.orgScope(world.org),
            category: "power",
            level: "read",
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
      ),
    );

    it.effect("fails closed when its event subscription overflows", () =>
      TestLifecycle.world(
        (world) =>
          Effect.gen(function* () {
            const scene = yield* attached(world);
            const client = yield* open(scene, `/v1/units/${scene.unit.id}/console`, {
              cookie: scene.cookie,
            });
            yield* expectNext(client, { type: "ready", latestSeq: 0 });
            yield* TestCatalog.retire(scene.second.id);
            yield* expectClosed(client, 1013, "overflow");
          }),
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
      const first = options.standing ?? { write: true, expiresAt: null };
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

    it.effect("refuses a command whose write was revoked while it was in flight", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world);
          const session = yield* direct(scene, {
            afterFirstRead: (standing, signals) =>
              Effect.andThen(
                Ref.set(standing, Option.some({ write: false, expiresAt: null })),
                Queue.offer(signals, rightsChanged(world, scene.unit.createdAt)),
              ),
          });
          yield* expectNext(session.client, { type: "ready", latestSeq: 0 });
          yield* session.client.say({ type: "command", line: "op mallory" });
          yield* expectNext(session.client, { type: "error", code: "forbidden" });
          yield* expectStdin(scene, "");
        }),
      ),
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
          const overflowed = yield* direct(scene, { pending: [{ _tag: "overflow" }] });
          yield* expectClosed(overflowed.client, 1013, "overflow");
          const kept = yield* direct(scene, {
            pending: [rights],
            standing: { write: false, expiresAt: null },
          });
          yield* expectNext(kept.client, { type: "line", text: "secret" });
        }),
      ),
    );

    it.effect("stops a replay mid-way once console read is revoked", () =>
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
            standing: { write: true, expiresAt: now + 50_000 },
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
          yield* Queue.offer(session.signals, { _tag: "overflow" });
          const seen = yield* untilClosed(session.client);
          expectCutShort(seen, 1013, "overflow");
        }),
      ),
    );
  });

  describe("agent rest", () => {
    it.effect("attaches the console of a unit started over the API, with no attach by hand", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const http = yield* harness;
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
      ),
    );

    it.effect("holds a command sent before ready until the run's attach takes stdin", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world);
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
      ),
    );
    it.effect("sends a command and reads output after a cursor; 409 when nothing is attached", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world, ["booted"]);
          const base = `/v1/units/${scene.unit.id}/console`;
          const sent = yield* scene.send(`${base}/commands`, {
            method: "POST",
            cookie: scene.cookie,
            json: { command: "list" },
          });
          assert.strictEqual(sent.status, 200);
          assert.deepStrictEqual(sent.json, { seq: 2 });
          yield* expectStdin(scene, "list\n");

          const output = yield* scene.send(`${base}/output?after=1`, { cookie: scene.cookie });
          assert.strictEqual(output.status, 200);
          assert.deepInclude(output.json, { oldestSeq: 2, latestSeq: 2, truncated: false });
          const tail = yield* scene.send(`${base}/output?limit=1`, { cookie: scene.cookie });
          assert.deepInclude(tail.json, { oldestSeq: 2, latestSeq: 2 });

          yield* answers(
            scene.send(`/v1/units/${scene.unit.id}/actions/stop`, {
              method: "POST",
              cookie: scene.cookie,
            }),
            200,
          );
          yield* TestLifecycle.consoleDetached(scene.unit.id);
          const detached = yield* answersProblem(
            scene.send(`${base}/commands`, {
              method: "POST",
              cookie: scene.cookie,
              json: { command: "list" },
            }),
            409,
          );
          assert.strictEqual(detached.type, "https://alloco.dev/problems/conflict");
        }),
      ),
    );

    it.effect("needs console write to send and read to read, and hides other organisations", () =>
      TestLifecycle.world((world) =>
        Effect.gen(function* () {
          const scene = yield* attached(world);
          const base = `/v1/units/${scene.unit.id}/console`;
          yield* inviteBob(scene.send, scene.cookie, Access.orgScope(world.org));
          const bob = yield* signIn(scene.send, "bob");
          yield* answersProblem(
            scene.send(`${base}/commands`, { method: "POST", cookie: bob, json: { command: "x" } }),
            403,
          );
          const read = yield* scene.send(`${base}/output`, { cookie: bob });
          assert.strictEqual(read.status, 200);
          yield* expectStdin(scene, "");

          const { unit: theirs } = yield* elsewhere(scene.send, scene.cookie);
          const hidden = yield* scene.send(`/v1/units/${theirs.id}/console/output`, {
            cookie: bob,
          });
          yield* answersProblem(Effect.succeed(hidden), 404);
          assert.deepInclude(hidden.json, { id: theirs.id });
        }),
      ),
    );
  });
});
