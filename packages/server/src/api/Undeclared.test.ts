/**
 * Every operation of the contract refuses a query or a body it declares none of, before its
 * handler reads anything: one walk over the whole `HttpApi`, and the two streams served beside it.
 * A second walk sends each operation a query and body its schemas accept, and expects no 5xx and a
 * Problem for every refusal.
 */
import { Api } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { HttpApi } from "effect/http-api";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import { as, harness, Problem, type Request, seed, signIn } from "./TestHttp.ts";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

interface Operation {
  readonly key: string;
  readonly method: (typeof METHODS)[number];
  readonly path: string;
  readonly params: Schema.Top | undefined;
  readonly query: Schema.Top | undefined;
  readonly body: boolean;
  /** The first body it takes that a test can write: JSON, text or bytes. */
  readonly payload: { readonly tag: string; readonly schema: Schema.Top } | undefined;
}

const WRITABLE = new Set(["Json", "Text", "Uint8Array"]);

const operations = (): ReadonlyArray<Operation> => {
  const found: Array<Operation> = [];
  HttpApi.reflect(Api, {
    onGroup: () => undefined,
    onEndpoint: ({ group, endpoint }) => {
      found.push({
        key: `${group.identifier}.${endpoint.identifier}`,
        method: Option.getOrThrow(Arr.findFirst(METHODS, (one) => one === endpoint.method)),
        path: endpoint.path,
        params: endpoint.params,
        query: endpoint.query,
        body: endpoint.payload.size > 0,
        payload: Arr.findFirst(Array.from(endpoint.payload.values()), ({ encoding }) =>
          WRITABLE.has(encoding._tag),
        ).pipe(
          Option.map(({ encoding, schemas }) => ({ tag: encoding._tag, schema: schemas[0] })),
          Option.getOrUndefined,
        ),
      });
    },
  });
  return found;
};

const Refused = Schema.Struct({
  status: Schema.Literal(400),
  errors: Schema.Array(
    Schema.Struct({ path: Schema.Array(Schema.String), message: Schema.String }),
  ),
});

const decodeRefused = Schema.decodeUnknownOption(Refused);

/** One value `schema` takes, seeded by `seed`, as it goes on the wire. */
const sample = Effect.fn("sample")(function* (schema: Schema.Top, seed: string) {
  const codec = Schema.make<Schema.Codec<unknown>>(schema.ast);
  const [value] = yield* Arbitrary.sampleEffect(codec.pipe(Schema.toType, Arbitrary.schema), {
    count: 1,
    seed,
  });
  return yield* Schema.encodeUnknownEffect(codec)(value).pipe(Effect.orDie);
});

const asStrings = as(Schema.Record(Schema.String, Schema.String));

/** The operation's path, each parameter a value its schema takes, or the fixture named after it. */
const pathOf = Effect.fn("pathOf")(function* (
  operation: Operation,
  fixtures: Readonly<Record<string, string>> = {},
) {
  if (operation.params === undefined) return operation.path;
  const sampled = yield* Effect.flatMap(sample(operation.params, operation.key), asStrings);
  const values = { ...sampled, ...fixtures };
  return operation.path.replace(/:(\w+)/gu, (whole, name: string) =>
    Record.get(values, name).pipe(Option.getOrElse(() => whole)),
  );
});

const Query = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Array(Schema.String)]),
);

/** A query and a body the operation's schemas accept, ready to send. */
const valid = Effect.fn("valid")(function* (operation: Operation) {
  const values =
    operation.query === undefined
      ? {}
      : yield* Effect.flatMap(sample(operation.query, operation.key), as(Query));
  const pairs = Arr.flatMap(Record.toEntries(values), ([name, value]) =>
    Arr.map(Arr.ensure(value), (one): [string, string] => [name, one]),
  );
  const query = pairs.length === 0 ? "" : `?${new URLSearchParams(pairs).toString()}`;
  const { payload } = operation;
  if (payload === undefined || operation.method === "GET") return { query, body: {} };
  const wire = yield* sample(payload.schema, operation.key);
  const body: Request =
    payload.tag === "Json"
      ? { json: wire }
      : payload.tag === "Text"
        ? { text: yield* as(Schema.String)(wire) }
        : { bytes: yield* as(Schema.Uint8Array)(wire) };
  return { query, body };
});

const isProblem = Schema.is(Problem);

layer(TestStore.platform, { buildPerTest: true })("api/Undeclared", (it) => {
  it.effect("refuses a query or a body an operation declares none of, on every operation", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const cookie = yield* signIn(send);
        const { first } = yield* seed(send, cookie, org);
        const all = operations();
        const wrong: Array<string> = [];
        const refusedFor = Effect.fn("refusedFor")(function* (
          operation: Operation,
          route: string,
          request: Request,
          issue: ReadonlyArray<string>,
        ) {
          const sent = yield* send(route, { ...request, method: operation.method, cookie });
          const refused = decodeRefused(sent.json);
          const named = Option.exists(refused, ({ errors }) =>
            Arr.some(errors, (error) => Arr.join(error.path, ".") === Arr.join(issue, ".")),
          );
          if (!named) wrong.push(`${operation.key} ${Arr.join(issue, ".")}: ${sent.status}`);
        });
        for (const operation of all) {
          const path = yield* pathOf(operation);
          if (operation.query === undefined) {
            yield* refusedFor(operation, `${path}?stray=1`, {}, ["query", "stray"]);
          }
          // A web `Request` cannot carry a GET body; the check does not look at the method.
          if (!operation.body && operation.method !== "GET") {
            yield* refusedFor(operation, path, { json: { stray: 1 } }, ["payload"]);
          }
        }
        const streams = yield* Effect.forEach(
          [`/v1/events?scope=org:${org}&stray=1`, `/v1/units/${first.id}/console?stray=1`],
          (path) => Effect.map(send(path, { cookie }), (sent) => sent.status),
          { concurrency: 1 },
        );
        assert.isAbove(Arr.filter(all, (operation) => operation.query === undefined).length, 100);
        assert.isAbove(
          Arr.filter(all, (operation) => !operation.body && operation.method !== "GET").length,
          30,
        );
        assert.deepStrictEqual({ wrong, streams }, { wrong: [], streams: [400, 400] });
      }),
    ),
  );

  it.effect("answers every request its schemas accept below 500, and refuses with a Problem", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const session = { cookie: yield* signIn(send) };
        const { project, first } = yield* seed(send, session.cookie, org);
        const fixtures = { orgId: org, projectId: project.id, unitId: first.id };
        const wrong: Array<string> = [];
        const answered: Array<string> = [];
        // Deletes go last, so the fixtures stand for every other operation.
        const ordered = Arr.sortWith(operations(), (one) => one.method === "DELETE", Order.Boolean);
        for (const operation of ordered) {
          const path = yield* pathOf(operation, fixtures);
          const { query, body } = yield* valid(operation);
          const sent = yield* send(`${path}${query}`, {
            ...body,
            method: operation.method,
            cookie: session.cookie,
          });
          const problem =
            sent.headers["content-type"] === "application/problem+json" &&
            isProblem(sent.json) &&
            sent.json.status === sent.status;
          if (sent.status < 300) answered.push(operation.key);
          if (sent.status >= 500 || (sent.status >= 400 && !problem)) {
            wrong.push(`${operation.key} ${operation.method} ${path}${query}: ${sent.status}`);
          }
          // Signing out, or changing the password, ends the session the walk goes on with.
          if (sent.status === 401) session.cookie = yield* signIn(send);
        }
        // Most operations reach their handler, not only a refusal before it.
        assert.isAbove(answered.length, 40);
        assert.deepStrictEqual(wrong, []);
      }),
    ),
  );
});
