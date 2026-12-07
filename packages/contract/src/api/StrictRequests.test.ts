import { assert, describe, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";

import { Api } from "../Api.ts";

const EXTRA = "notInTheContract";

/** One request schema the server decodes, with the options the server decodes it with. */
interface Slot {
  readonly route: string;
  readonly schema: Schema.Codec<unknown>;
  readonly options: SchemaAST.ParseOptions | undefined;
}

/** As the server resolves them: a slot's own options, else `ParseOptions`, merged API to endpoint. */
const optionsOf = (merged: Context.Context<never>, slot: "payload" | "query") =>
  (slot === "payload"
    ? Context.getOrUndefined(merged, HttpApi.PayloadParseOptions)
    : Context.getOrUndefined(merged, HttpApi.QueryParseOptions)) ??
  Context.getOrUndefined(merged, HttpApi.ParseOptions);

/** Every JSON body and query the API decodes. */
const slotsOf = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
) => {
  const found: Array<Slot> = [];
  HttpApi.reflect(api, {
    onGroup: () => undefined,
    onEndpoint: ({ endpoint, mergedAnnotations }) => {
      const route = `${endpoint.method} ${endpoint.path}`;
      for (const [, { encoding, schemas }] of endpoint.payload) {
        if (encoding._tag !== "Json") continue;
        for (const schema of schemas) {
          found.push({
            route,
            schema: Schema.make<Schema.Codec<unknown>>(schema.ast),
            options: optionsOf(mergedAnnotations, "payload"),
          });
        }
      }
      if (endpoint.query !== undefined) {
        found.push({
          route: `${route}?`,
          schema: Schema.make<Schema.Codec<unknown>>(endpoint.query.ast),
          options: optionsOf(mergedAnnotations, "query"),
        });
      }
    },
  });
  return found;
};

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Predicate.isReadonlyObject(value) && !Arr.isArray(value);

/** `wire` with an unknown field added to its first nested object, or `undefined` if it has none. */
const nestedExtra = (wire: unknown): unknown => {
  if (Arr.isArray(wire)) {
    for (const [index, item] of wire.entries()) {
      if (isObject(item)) return wire.with(index, { ...item, [EXTRA]: true });
      const deeper = nestedExtra(item);
      if (deeper !== undefined) return wire.with(index, deeper);
    }
    return undefined;
  }
  if (!isObject(wire)) return undefined;
  for (const [key, field] of Object.entries(wire)) {
    if (isObject(field)) return { ...wire, [key]: { ...field, [EXTRA]: true } };
    const deeper = nestedExtra(field);
    if (deeper !== undefined) return { ...wire, [key]: deeper };
  }
  return undefined;
};

/** What a slot accepts that the contract does not name, across a few samples of it. */
const looseIn = (slot: Slot) =>
  Arbitrary.sampleEffect(slot.schema.pipe(Schema.toType, Arbitrary.schema), {
    count: 8,
    seed: slot.route,
  }).pipe(
    Effect.map((samples) => {
      const decode = Schema.decodeUnknownResult(slot.schema);
      const encode = Schema.encodeUnknownResult(slot.schema);
      const accepts = (wire: unknown) => Result.isSuccess(decode(wire, slot.options));
      return Arr.flatMap(samples, (sample) => {
        const wire = Result.getOrThrow(encode(sample));
        if (!isObject(wire)) return [];
        const nested = nestedExtra(wire);
        return [
          ...(accepts(wire) ? [] : [`${slot.route}: refuses its own sample`]),
          ...(accepts({ ...wire, [EXTRA]: true }) ? [`${slot.route}: extra top-level field`] : []),
          ...(nested !== undefined && accepts(nested) ? [`${slot.route}: extra nested field`] : []),
        ];
      });
    }),
  );

const loose = (slots: ReadonlyArray<Slot>) =>
  Effect.map(Effect.forEach(slots, looseIn, { concurrency: 1 }), (found) =>
    Arr.dedupe(Arr.flatten(found)),
  );

class LooseGroup extends HttpApiGroup.make("loose").add(
  HttpApiEndpoint.post("edit", "/things", {
    payload: Schema.Struct({ items: Schema.Array(Schema.Struct({ key: Schema.String })) }),
  }),
) {}

class LooseApi extends HttpApi.make("loose").add(LooseGroup) {}

describe("api/StrictRequests", () => {
  it.effect("refuses a field the contract does not name in every body and query", () =>
    Effect.gen(function* () {
      const slots = slotsOf(Api);
      assert.isAbove(slots.length, 70, "reflection finds the bodies and queries");
      const found = yield* loose(slots);
      assert.deepStrictEqual(found, []);
    }),
  );

  it.effect("catches an API left on Schema's default of dropping unknown fields", () =>
    Effect.gen(function* () {
      const found = yield* LooseApi.pipe(slotsOf, loose);
      assert.deepStrictEqual(found, [
        "POST /things: extra top-level field",
        "POST /things: extra nested field",
      ]);
    }),
  );
});
