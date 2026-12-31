import { Catalog, Events } from "@alloco/contract";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ReadsInFlight } from "./ReadsInFlight.ts";
import { unitWith } from "./TestUnits.ts";

const READ = Duration.millis(200);
const WRITE = Duration.millis(50);

interface Served {
  readonly unit: Catalog.Unit;
  readonly seq: number;
  readonly reads: number;
  readonly cut: number;
}

type Reply = Effect.Effect<{ readonly status: number; readonly body: string }>;
type Answer = Reply | ((search: URLSearchParams) => Reply);

export const refusal = (status: number, title: string) => ({
  status,
  body: `{"type":"about:blank","title":"${title}","status":${status},"code":"refused"}`,
});

const cursorOf = (seq: number) => Events.formatCursor("boot", seq);

const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(Catalog.UnitSnapshot));
const encodeUpdated = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ unit: Catalog.Unit, operationId: Schema.Null })),
);
const encodeEvent = Schema.encodeEffect(Schema.fromJsonString(Events.CommittedEvent));

const decodeRename = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ name: Schema.String, revision: Schema.Finite })),
);

export class TestNode extends Context.Service<
  TestNode,
  {
    readonly served: Effect.Effect<Served>;
    readonly rename: (name: string) => Effect.Effect<void>;
    readonly answer: (request: string, reply: Answer) => Effect.Effect<void>;
    readonly cutEvents: Effect.Effect<void>;
    readonly changedOnNode: (kind: Events.ResourceKind) => Effect.Effect<void>;
    /** Sends an event down the open stream, so that nothing but its own topic is read again. */
    readonly report: (event: Events.CommittedEvent) => Effect.Effect<void>;
    readonly asked: Effect.Effect<ReadonlyArray<string>>;
    /** What was sent with each request of this name. */
    readonly bodiesOf: (request: string) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("panel/TestNode") {
  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const node = yield* Ref.make<Served>({ unit: unitWith(), seq: 1, reads: 0, cut: 0 });

      const events = yield* PubSub.unbounded<string | null>();
      const replies = yield* Ref.make<Readonly<Record<string, Answer>>>({});
      const asked = yield* Ref.make<ReadonlyArray<string>>([]);
      const bodies = yield* Ref.make<ReadonlyArray<readonly [asks: string, body: string]>>([]);

      const report = Effect.fn("TestNode.report")(function* (event: Events.CommittedEvent) {
        const text = yield* encodeEvent(event);
        yield* PubSub.publish(events, `data: ${text}\n\n`);
      });

      const rename = Effect.fn("TestNode.rename")(function* (name: string) {
        const { unit, seq } = yield* Ref.updateAndGet(node, (held) => ({
          ...held,
          unit: { ...held.unit, name, revision: held.unit.revision + 1 },
          seq: held.seq + 1,
        }));
        yield* report({
          type: "resource.changed",
          id: cursorOf(seq),
          at: yield* DateTime.now,
          scope: `unit:${unit.id}`,
          resourceId: unit.id,
          revision: unit.revision,
          data: { kind: "unit" },
        });
        return unit;
      });

      const changedOnNode = Effect.fn("TestNode.changedOnNode")(function* (
        kind: Events.ResourceKind,
      ) {
        const { seq } = yield* Ref.updateAndGet(node, (held) => ({ ...held, seq: held.seq + 1 }));
        yield* report({
          type: "resource.changed",
          id: cursorOf(seq),
          at: yield* DateTime.now,
          scope: "node",
          resourceId: null,
          revision: null,
          data: { kind },
        });
      });

      const readUnit = Effect.gen(function* () {
        const { unit, seq } = yield* Ref.updateAndGet(node, (held) => ({
          ...held,
          reads: held.reads + 1,
        }));
        yield* Effect.sleep(READ).pipe(
          Effect.onInterrupt(() => Ref.update(node, (held) => ({ ...held, cut: held.cut + 1 }))),
        );
        return yield* encodeSnapshot({ cursor: cursorOf(seq), unit });
      });

      const writeUnit = Effect.fn("TestNode.writeUnit")(function* (body: string) {
        const { name } = yield* decodeRename(body);
        yield* Effect.sleep(WRITE);
        const unit = yield* rename(name);
        return yield* encodeUpdated({ unit, operationId: null });
      });

      const usual = (request: HttpClientRequest.HttpClientRequest, path: string) => {
        if (path === "/api/recipes") return Effect.succeed(`{"cursor":"boot:1","recipes":[]}`);
        if (request.method === "PATCH" && request.body._tag === "Uint8Array")
          return writeUnit(new TextDecoder().decode(request.body.body));
        return readUnit;
      };

      const stream = Stream.fromPubSub(events).pipe(
        Stream.takeWhile((event) => event !== null),
        Stream.encodeText,
      );

      const respond = Effect.fn("TestNode.respond")(function* (
        request: HttpClientRequest.HttpClientRequest,
        { pathname: path, searchParams }: URL,
      ) {
        const asks = `${request.method} ${path}`;
        yield* Ref.update(asked, (before) => [...before, asks]);
        const { body: sent } = request;
        if (sent._tag === "Uint8Array") {
          const body = new TextDecoder().decode(sent.body);
          yield* Ref.update(bodies, (before) => [...before, [asks, body] as const]);
        }
        const reply = (yield* Ref.get(replies))[asks];
        if (reply !== undefined) {
          const { status, body } = yield* typeof reply === "function" ? reply(searchParams) : reply;
          const type = status < 400 ? "application/json" : "application/problem+json";
          return new Response(body, { status, headers: { "content-type": type } });
        }
        if (path === "/api/events") return new Response(Stream.toReadableStream(stream));
        const body = yield* usual(request, path);
        return new Response(body, { headers: { "content-type": "application/json" } });
      });

      const http = HttpClient.make((request, url) =>
        respond(request, url).pipe(
          Effect.mapBoth({
            onSuccess: (response) => HttpClientResponse.fromWeb(request, response),
            onFailure: (cause) =>
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.EncodeError({ request, cause }),
              }),
          }),
        ),
      ).pipe(HttpClient.mapRequestInput(HttpClientRequest.prependUrl("http://node.test")));

      return Layer.mergeAll(
        ReadsInFlight.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, http))),
        Layer.succeed(TestNode, {
          served: Ref.get(node),
          rename: (name) => rename(name).pipe(Effect.asVoid, Effect.orDie),
          answer: (request, reply) =>
            Ref.update(replies, (before) => ({ ...before, [request]: reply })),
          cutEvents: Effect.asVoid(PubSub.publish(events, null)),
          changedOnNode: (kind) => Effect.orDie(changedOnNode(kind)),
          report: (event) => Effect.orDie(report(event)),
          asked: Ref.get(asked),
          bodiesOf: (name) =>
            Effect.map(Ref.get(bodies), (all) =>
              all.flatMap(([asks, body]) => (asks === name ? [body] : [])),
            ),
        }),
      );
    }),
  );
}
