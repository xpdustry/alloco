/** Turns `/api` endpoints into tool parameters and requests, so no tool repeats their schemas. */
import * as NodeUtil from "node:util";

import { type Files, Routes } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { type HttpClient, HttpClientRequest } from "effect/http";
import type { HttpApiEndpoint } from "effect/http-api";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import { refused, refusalOf } from "./Refused.ts";

export type Json = Readonly<Record<string, unknown>>;
export type Fields = Readonly<Record<string, Schema.Codec<unknown>>>;

const SECRET_HEADER = "x-alloco-file-secret" satisfies typeof Files.FILE_SECRET_HEADER;
/** Most characters one string of an answer, and one answer, may hold. */
const MAX_STRING = 131_072;
export const MAX_ANSWER = 262_144;

const isPlain = (type: SchemaAST.AST): boolean =>
  SchemaAST.isNumber(type) ||
  SchemaAST.isBoolean(type) ||
  (SchemaAST.isUnion(type) &&
    type.types.every((member) => SchemaAST.isUndefined(member) || isPlain(member)));

const fieldsOf = (schema: Schema.Constraint | undefined): Fields => {
  if (schema === undefined || !SchemaAST.isObjects(schema.ast)) return {};
  return Record.fromIterableWith(schema.ast.propertySignatures, ({ name, type }) => {
    const field = Schema.make<Schema.Codec<unknown>>(type);
    // A query string carries numbers and flags as text; an agent sends them as they are.
    return [String(name), isPlain(SchemaAST.toType(type)) ? Schema.toType(field) : field];
  });
};

const bodyOf = ({ payload }: HttpApiEndpoint.Top) =>
  [...payload.values()].flatMap(({ schemas }) => schemas)[0];

/** The IDs in the path of `route`. */
export const paramsOf = (route: Routes.Route): Fields => fieldsOf(Routes.endpointOf(route).params);

export const argumentsOf = (route: Routes.Route): Fields => {
  const endpoint = Routes.endpointOf(route);
  return { ...paramsOf(route), ...fieldsOf(endpoint.query), ...fieldsOf(bodyOf(endpoint)) };
};

/** Whether the answer of `route` names an operation to follow. */
export const starts = (route: Routes.Route) =>
  route.startsWith("operations.") ||
  [...Routes.endpointOf(route).success]
    .slice(0, 1)
    .some((answer) => "operationId" in fieldsOf(answer));

const only = (args: Json, fields: Fields) =>
  Record.filter(args, (value, name) => Object.hasOwn(fields, name) && value !== undefined);

/** Plain text of a sensible length: escape codes only cost tokens, and the end of a log says most. */
const cleaned = (text: string) => {
  const plain = NodeUtil.stripVTControlCharacters(text);
  const cut = plain.length - MAX_STRING;
  return cut <= 0 ? plain : `[${cut} earlier characters cut]\n${plain.slice(cut)}`;
};

const tidy = (value: unknown, omit: ReadonlySet<string>): unknown => {
  if (Predicate.isString(value)) return cleaned(value);
  if (Array.isArray(value)) return value.map((item) => tidy(item, omit));
  if (!Predicate.isReadonlyObject(value)) return value;
  return Record.map(
    Record.filter(value, (_, key) => !omit.has(key)),
    (item) => tidy(item, omit),
  );
};

const encodeJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** An answer whole, or a refusal that asks for less: a cut one would read as complete. */
export const bounded = Effect.fnUntraced(function* <A>(answer: A) {
  const { length } = yield* Effect.orDie(encodeJson(answer));
  return length <= MAX_ANSWER
    ? answer
    : yield* refused(
        413,
        "The answer is too large for one tool result.",
        `It is ${length} characters, and at most ${MAX_ANSWER} fit. Ask for less, for example with a lower \`limit\`, or use the CLI.`,
      );
});

export interface Options {
  /** Fields of the answer that are too large for a list. */
  readonly omit?: ReadonlyArray<string>;
}

/** Calls `route` with a tool's flat arguments, each where the endpoint takes it. */
export const send = Effect.fn("Mcp.send")(function* (
  http: HttpClient.HttpClient,
  route: Routes.Route,
  args: Json,
  { omit = [] }: Options = {},
) {
  const endpoint = Routes.endpointOf(route);
  const body = bodyOf(endpoint);
  const request = HttpClientRequest.make(endpoint.method)(Routes.pathOf(endpoint, args)).pipe(
    HttpClientRequest.setUrlParams(Record.map(only(args, fieldsOf(endpoint.query)), String)),
    body === undefined
      ? (bare) => bare
      : HttpClientRequest.bodyJsonUnsafe(only(args, fieldsOf(body))),
  );
  return yield* http.execute(request).pipe(
    Effect.flatMap((response) =>
      response.status === 204
        ? Effect.succeed({ headers: response.headers, body: null })
        : Effect.map(response.json, (body) => ({ headers: response.headers, body })),
    ),
    Effect.catch((error) => Effect.flatMap(refusalOf(error), Effect.fail)),
    Effect.filterOrElse(
      ({ headers }) => headers[SECRET_HEADER] !== "rendered" || args["includeSecrets"] === true,
      () => holdsSecret,
    ),
    Effect.map(({ body }) => tidy(body, new Set(omit))),
  );
});

export const holdsSecret = refused(
  428,
  "This file contains a rendered secret.",
  "It is a managed file with a secret in it. Pass `includeSecrets: true` if the task needs the secret, or read its template with alloco_managed_file_get.",
);
