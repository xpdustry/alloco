/** The request a command line asks for, completed from the state it changes. */
import { Routes } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as Client from "./ApiClient.ts";
import { usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Fields from "./EndpointFields.ts";
import * as Input from "./FileInput.ts";

const withAt = (
  values: Client.Values,
  [key = "", ...rest]: ReadonlyArray<string>,
  value: unknown,
): Client.Values => {
  const inner = values[key];
  return {
    ...values,
    [key]: rest.length === 0 ? value : withAt(Client.asValues(inner), rest, value),
  };
};

/** What a snapshot holds, or the item of a list that one of `ids` names. */
export const heldBy = (answer: unknown, ids: ReadonlyArray<unknown>): unknown => {
  const [held, ...others] = Render.isRow(answer)
    ? Arr.flatMap(Object.entries(answer), ([name, value]) => (name === "cursor" ? [] : [value]))
    : [];
  if (Array.isArray(held)) {
    const isNamed = (id: unknown) => Predicate.isString(id) && ids.includes(id);
    return held.find((one) => isNamed(Render.at(one, "id")) || isNamed(Render.at(one, "target")));
  }
  return Render.isRow(held) && others.length === 0 ? held : answer;
};

/** The organisation or server that holds the child a route names, which its path needs too. */
const withParent = Effect.fn("Endpoint.withParent")(function* (
  key: Routes.Route,
  params: Client.Values,
  child: unknown = Object.values(params).at(-1),
) {
  const names = Arr.map(
    [...Routes.endpointOf(key).path.matchAll(/:(\w+)/gu)],
    ([, name = ""]) => name,
  );
  const parent = names.find((name) => !(name in params));
  if (parent === undefined || child === undefined) return params;
  const found = yield* Client.request("catalog.getResourceParent", {
    ...Client.EMPTY,
    params: { resourceId: child },
  });
  return { ...params, [parent]: Render.at(found, "parentId") };
});

type Place = Pick<Fields.Field, "part" | "path">;

const put = (request: Client.Request, { part, path }: Place, value: unknown): Client.Request => ({
  ...request,
  [part]: withAt(request[part], path, value),
});

const has = (request: Client.Request, { part, path }: Place) =>
  Render.at(request[part], path.join(".")) !== undefined;

/** Whether the request, or a struct already in it, still needs `field`. */
const isMissing = (request: Client.Request) => (field: Fields.Field) => {
  const holder = Render.at(request[field.part], field.path.slice(0, -1).join("."));
  return !has(request, field) && field.needed && (field.inNeeded || Predicate.isObject(holder));
};

const alike = (fields: ReadonlyArray<Fields.Field>, { path }: Place) =>
  Arr.filter(fields, (field) => field.path.join(".") === path.join("."));

const decodeBody = Schema.Record(Schema.String, Schema.Unknown);

export interface Options extends Fields.Reading {
  /** The field of the current state that holds what is changed. */
  readonly within?: string;
  /** Values for what is not given, as `flag`: value on the wire. */
  readonly defaults?: Client.Values;
}

/** What the command line says, over the body a JSON file starts it from. */
export const typedRequest = Effect.fn("Endpoint.typedRequest")(function* (
  fields: ReadonlyArray<Fields.Field>,
  typed: Fields.Typed,
  file: Option.Option<string>,
  options: Options,
) {
  const payload = Option.isSome(file) ? yield* Input.json(decodeBody, file.value) : {};
  let request: Client.Request = { ...Client.EMPTY, payload };
  const given = new Set<string>();
  for (const field of fields) {
    const read = yield* Fields.valueOf(field, typed, options);
    if (Option.isNone(read)) continue;
    const { value } = read;
    if (Fields.isRecord(field.ast) && Array.isArray(value)) {
      const before = Render.at(request.payload, field.path.join("."));
      const pairs = Object.fromEntries(value);
      request = put(request, field, { ...Client.asValues(before), ...pairs });
      continue;
    }
    const at = `${field.part}.${field.path.join(".")}`;
    if (given.has(at)) {
      return yield* usage(`pass only one of ${Fields.spelled(alike(fields, field))}`);
    }
    given.add(at);
    const holder = field.path.slice(0, -1);
    const path = field.clears && value === null ? holder : field.path;
    request = put(request, { ...field, path }, value);
    const kind = { ...field, path: [...holder, "kind"] };
    if (field.implies !== undefined && !has(request, kind)) {
      request = put(request, kind, field.implies);
    }
  }
  return request;
});

/** Refuses a change of nothing, then takes what is left out from the current state. */
const withCurrent = Effect.fn("Endpoint.withCurrent")(function* (
  request: Client.Request,
  fields: ReadonlyArray<Fields.Field>,
  offered: ReadonlyArray<Fields.Field>,
  key: Routes.Route,
  within: string | undefined,
) {
  const changes = Arr.filter(
    offered,
    ({ part, path }) => part === "payload" && path[0] !== "revision",
  );
  const changed = Object.keys(request.payload).some((name) => name !== "revision");
  if (changes.length > 0 && !changed) {
    return yield* usage(`name what to change: ${Fields.spelled(changes)}`);
  }
  const unsaid = Arr.filter(fields, isMissing(request));
  if (unsaid.length === 0) return request;
  const params = yield* withParent(key, request.params);
  const answer = yield* Client.request(key, { ...Client.EMPTY, params });
  const ids = [...Object.values(params), request.query["target"], request.payload["target"]];
  const current = heldBy(answer, ids);
  const inner = within === undefined ? undefined : Render.at(current, within);
  return Arr.reduce(unsaid, request, (so, field) => {
    const path = field.path.join(".");
    const value = Render.at(inner, path) ?? Render.at(current, path);
    // What does not exist yet has no revision.
    return value === undefined && path !== "revision" ? so : put(so, field, value ?? null);
  });
});

/** Completes `typed` with the parent its route names, the current state and defaults. */
export const completed = Effect.fn("Endpoint.completed")(function* (
  typed: Client.Request,
  key: Routes.Route,
  fields: ReadonlyArray<Fields.Field>,
  offered: ReadonlyArray<Fields.Field>,
  current: Routes.Route | undefined,
  child: unknown,
  { within, defaults = {} }: Options,
) {
  const placed = { ...typed, params: yield* withParent(key, typed.params, child) };
  const based =
    current === undefined ? placed : yield* withCurrent(placed, fields, offered, current, within);
  const isUnsaid = isMissing(based);
  const request = Arr.reduce(fields, based, (so, field) => {
    const value = defaults[field.flag];
    const isOpen = isUnsaid(field) || (field.path.length === 1 && !has(based, field));
    return value === undefined || !isOpen ? so : put(so, field, value);
  });
  const missing = offered.find(isMissing(request));
  return missing === undefined
    ? request
    : yield* usage(`pass ${Fields.spelled(alike(offered, missing))}`);
});
