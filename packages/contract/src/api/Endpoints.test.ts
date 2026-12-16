import { assert, describe, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import { Api } from "../Api.ts";
import { OperationAccepted } from "../Backups.ts";

/** A success schema as the server encodes it: contract schemas need no services. */
interface Member {
  readonly schema: Schema.Codec<unknown>;
  readonly status: number;
  readonly label: string;
  readonly binary: boolean;
}

interface Endpoint {
  readonly route: string;
  /** In declaration order: the server encodes a handler's answer with the first member that takes it. */
  readonly members: ReadonlyArray<Member>;
}

/**
 * Every endpoint whose buffered success is a union, its members in declaration order. A union of
 * binary bodies only is left out: bytes tell no member from another, so a handler answering them
 * (a media range) sends its own response and status rather than encoding through the union.
 */
const unionsOf = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
) => {
  const found: Array<Endpoint> = [];
  HttpApi.reflect(api, {
    onGroup: () => undefined,
    onEndpoint: ({ endpoint, successes }) => {
      const statuses = new Map(
        Arr.flatMap(Arr.fromIterable(successes), ([status, schemas]) =>
          Arr.map(schemas, (schema) => [schema, status] as const),
        ),
      );
      const members = Arr.flatMap(Arr.fromIterable(endpoint.success), (schema) => {
        const status = statuses.get(schema);
        if (status === undefined) return [];
        const binary = HttpApiSchema.getResponseEncodingSchema(schema)._tag === "Uint8Array";
        const label = `${status} ${SchemaAST.resolveIdentifier(schema.ast) ?? schema.ast._tag}`;
        return [{ schema: Schema.make<Schema.Codec<unknown>>(schema.ast), status, label, binary }];
      });
      if (members.length > 1 && !members.every((member) => member.binary)) {
        found.push({ route: `${endpoint.method} ${endpoint.path}`, members });
      }
    },
  });
  return found;
};

const encoded = (schema: Schema.Codec<unknown>, value: unknown) =>
  Result.map(Schema.encodeUnknownResult(schema)(value), (wire) => Formatter.format(wire));

/**
 * How one sample of `member` goes on the wire: the member the server's union encodes it with must
 * be that one, by body and by status, and a client decoding that status's members must read the
 * same answer back.
 */
const answerOf = (endpoint: Endpoint, member: Member, sample: unknown): ReadonlyArray<string> => {
  const { schema } = member;
  const own = Result.getOrThrow(encoded(schema, sample));
  const taker = Arr.findFirst(endpoint.members, (other) =>
    Result.isSuccess(encoded(other.schema, sample)),
  );
  const union = Schema.Union(Arr.map(endpoint.members, (other) => other.schema));
  const sent = Result.getOrUndefined(encoded(union, sample));
  const peers = Schema.Union(
    Arr.flatMap(endpoint.members, (other) =>
      other.status === member.status ? [other.schema] : [],
    ),
  );
  const wire = Result.getOrThrow(Schema.encodeUnknownResult(schema)(sample));
  const read = Result.getOrUndefined(
    Result.flatMap(Schema.decodeUnknownResult(peers)(wire), (value) => encoded(peers, value)),
  );
  const { route } = endpoint;
  return [
    ...(taker._tag === "Some" && taker.value.status !== member.status
      ? [`${route}: a ${member.label} answers as ${taker.value.label}`]
      : []),
    ...(sent === own ? [] : [`${route}: a ${member.label} is sent as ${sent}`]),
    ...(read === own ? [] : [`${route}: a ${member.label} reads back as ${read}`]),
  ];
};

/** Everything that breaks across a few samples of each member of each union. */
const swallowed = (endpoints: ReadonlyArray<Endpoint>) =>
  Effect.forEach(
    endpoints,
    (endpoint) =>
      Effect.forEach(
        endpoint.members,
        (member, index) =>
          Arbitrary.sampleEffect(member.schema.pipe(Schema.toType, Arbitrary.schema), {
            count: 6,
            seed: index,
          }).pipe(
            Effect.map((samples) =>
              Arr.flatMap(samples, (sample) => answerOf(endpoint, member, sample)),
            ),
          ),
        { concurrency: 1 },
      ),
    { concurrency: 1 },
  ).pipe(Effect.map((found) => Arr.dedupe(Arr.flatten(Arr.flatten(found)))));

const Pending = Schema.Struct({ status: Schema.Literal("pending") })
  .pipe(HttpApiSchema.status(202))
  .annotate({ identifier: "Pending" });

/** `remove` puts the member that takes any value first; `start` swaps two 202 members that tell each other apart. */
class Misordered extends HttpApiGroup.make("misordered")
  .add(
    HttpApiEndpoint.delete("remove", "/things", {
      success: [HttpApiSchema.NoContent, Pending],
    }),
  )
  .add(
    HttpApiEndpoint.post("start", "/things", {
      success: [Pending, OperationAccepted.pipe(HttpApiSchema.status(202))],
    }),
  ) {}

class MisorderedApi extends HttpApi.make("misordered").add(Misordered) {}

describe("api/Endpoints", () => {
  it.effect("answers every member of every success union as itself, sent and read back", () =>
    Effect.gen(function* () {
      const found = yield* swallowed(unionsOf(Api));
      assert.deepStrictEqual(found, []);
    }),
  );

  it.effect(
    "catches a member that swallows a later one, and only that, as NoContent does a body",
    () =>
      Effect.gen(function* () {
        const found = yield* MisorderedApi.pipe(unionsOf, swallowed);
        assert.deepStrictEqual(found, [
          "DELETE /things: a 202 Pending answers as 204 Void",
          "DELETE /things: a 202 Pending is sent as null",
        ]);
      }),
  );
});
