/** Builds a tool from the endpoints it calls: its arguments are theirs, checked before they are sent. */
import { ClientProblems, Ids, OperationWaits, Routes, type Runtime } from "@alloco/contract";
import { Tool } from "effect/ai";
import type * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import * as Endpoints from "./Endpoints.ts";
import { Refused, refused } from "./Refused.ts";

export interface Node {
  readonly http: HttpClient.HttpClient;
  readonly api: Routes.Client;
  readonly origin: Effect.Effect<string>;
}

const Answer = Schema.Record(Schema.String, Schema.Unknown);

const hints = (readonly: boolean, destructive: boolean) =>
  Context.make(Tool.Readonly, readonly).pipe(
    Context.add(Tool.Destructive, destructive),
    Context.add(Tool.Idempotent, readonly),
    Context.add(Tool.OpenWorld, false),
    Context.add(Tool.Strict, true),
  );

const KINDS = {
  read: hints(true, false),
  create: hints(false, false),
  change: hints(false, true),
};
export type Kind = keyof typeof KINDS;

const definition = (
  name: string,
  kind: Kind,
  description: string,
  parameters: Schema.Constraint,
  handle: (node: Node) => (args: unknown) => Effect.Effect<Endpoints.Json, Refused>,
) => ({
  tool: Tool.dynamic(name, {
    description,
    // MCP takes only object schemas, and an empty struct accepts any value.
    parameters:
      SchemaAST.isObjects(parameters.ast) && parameters.ast.propertySignatures.length === 0
        ? Tool.EmptyParams
        : Schema.make<Schema.Codec<unknown>>(parameters.ast),
    success: Answer,
    failure: Refused,
  }).annotateMerge(KINDS[kind]),
  handle,
});

/** Names the arguments a tool takes, never the value sent under a wrong name: it may be a secret. */
const struct = <const F extends Schema.Struct.Fields>(name: string, fields: F) =>
  Schema.Struct(fields).annotate({
    messageUnexpectedKey: `Unknown argument: ${name} accepts ${Object.keys(fields).join(", ")}`,
  });

/** A tool written by hand, for what no single endpoint answers. */
export const custom = <const F extends Record<string, Schema.Codec<unknown, unknown>>>(
  name: string,
  kind: Kind,
  description: string,
  fields: F,
  body: (node: Node, args: Schema.Struct<F>["Type"]) => Effect.fn.Return<Endpoints.Json, Refused>,
) => {
  const parameters = struct(name, fields);
  const isArguments = Schema.is(Schema.toType(parameters));
  const handle = Effect.fn(name)(body);
  return definition(
    name,
    kind,
    description,
    parameters,
    (node) => (args) =>
      isArguments(args)
        ? Effect.flatMap(handle(node, args), Endpoints.bounded)
        : Effect.die(`${name} got arguments it did not decode`),
  );
};

/**
 * MCP clients commonly give up on a call after a minute, so a tool answers before that and names
 * the operation to follow.
 */
const WAIT_MS = { default: 10_000, max: 55_000 };
const WaitMs = Schema.optionalKey(
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: WAIT_MS.max })),
).annotate({
  description: `Wait limit in ms (default ${WAIT_MS.default}). Follow unfinished operations with alloco_operation_get.`,
});

/** The operation as last seen before `waitMs` ran out, read again while the node is briefly away. */
const followed = Effect.fn("Mcp.followed")(function* (
  { api }: Node,
  operationId: Ids.OperationId,
  waitMs: number,
) {
  const last = yield* Ref.make<Runtime.Operation | undefined>(undefined);
  const read = ClientProblems.patiently(
    api.operations.getOperation({ params: { operationId } }),
    "200 millis",
    waitMs,
  ).pipe(Effect.tap(({ operation }) => Ref.set(last, operation)));
  const finish = Effect.gen(function* () {
    let delay = 200;
    while (!OperationWaits.FINISHED.has((yield* read).operation.state)) {
      yield* Effect.sleep(delay);
      delay = Math.min(delay * 2, 1000);
    }
  });
  yield* Effect.ignore(Effect.timeoutOption(finish, waitMs));
  return yield* Ref.get(last);
});

const NEXT: Readonly<Record<Exclude<Runtime.Operation["state"], "done">, string>> = {
  running:
    "The operation is still running: follow it with alloco_operation_get, and do not send the request again.",
  needs_attention:
    "The operation needs attention: check `machine.recovery` with alloco_operation_get, then run `alloco operation recover`.",
  failed:
    "The operation failed: see its `problem` and `error`, and alloco_operation_get for its output.",
  cancelled: "The operation was cancelled: see its `error`.",
};

const UNREAD =
  "The request was accepted, but its operation could not be read. Check it with alloco_operation_get, and do not send the request again.";

const awaited = Effect.fn("Mcp.awaited")(function* (node: Node, result: unknown, waitMs: number) {
  const named = OperationWaits.operationNamed(result);
  if (waitMs === 0 || Option.isNone(named)) return { result };
  const operation = yield* followed(node, named.value, waitMs);
  if (operation === undefined) return { result, next: UNREAD };
  const { state, error, problem } = operation;
  return {
    result,
    operation: { id: operation.id, state, error, problem },
    ...(state === "done" ? {} : { next: NEXT[state] }),
  };
});

interface Row extends Endpoints.Options {
  readonly description: string;
  /** Sent unless the agent says otherwise. */
  readonly defaults?: Endpoints.Json;
  /** Arguments of the tool itself, beside those of its endpoints. */
  readonly extra?: Endpoints.Fields;
}

interface Call {
  readonly route: Routes.Route;
  readonly args: Endpoints.Json;
}

const isJson = Schema.is(Answer);

/** A tool that turns its arguments into one call of `routes`, picked by `choose`. */
const calling = (
  name: string,
  kind: Kind,
  routes: ReadonlyArray<Routes.Route>,
  fields: Endpoints.Fields,
  row: Row,
  choose: (args: Endpoints.Json) => Effect.Effect<Call, Refused>,
) => {
  const waits = kind !== "read" && routes.some((route) => Endpoints.starts(route));
  const parameters = struct(name, {
    ...fields,
    ...row.extra,
    ...(waits ? { waitMs: WaitMs } : {}),
  });
  const encode = Schema.encodeUnknownEffect(
    Schema.make<Schema.Codec<unknown>>(Schema.toCodecJson(parameters).ast),
  );
  return definition(name, kind, row.description, parameters, (node) =>
    Effect.fnUntraced(function* (decoded) {
      const encoded = yield* Effect.orDie(encode(decoded));
      const sent: Endpoints.Json = isJson(encoded) ? encoded : {};
      const { waitMs = WAIT_MS.default, ...given } = sent;
      const { route, args } = yield* choose(given);
      const result = yield* Endpoints.send(node.http, route, { ...row.defaults, ...args }, row);
      const answer =
        kind === "read" && isJson(result) ? result : yield* awaited(node, result, Number(waitMs));
      return yield* Endpoints.bounded(answer);
    }),
  );
};

const optional = (fields: Endpoints.Fields): Endpoints.Fields =>
  Record.map(fields, (field) => Schema.optionalKey(field));

/** Calls the first of `routes` whose IDs are all given, such as a project's or a server's. */
export const tool = (
  name: string,
  kind: Kind,
  routes: Arr.NonEmptyReadonlyArray<Routes.Route>,
  row: Row,
) => {
  const taken = routes.map((route) => Endpoints.argumentsOf(route));
  const [first, ...others] = taken;
  const everywhere = Record.filter(first ?? {}, (_, field) =>
    others.every((other) => field in other),
  );
  const all: Endpoints.Fields = Object.assign({}, ...taken.map(optional));
  const fields = { ...all, ...everywhere };
  return calling(name, kind, routes, fields, row, (args) => {
    const route = routes.find((each) =>
      Object.keys(Endpoints.paramsOf(each)).every((id) => id in args),
    );
    // An argument of another endpoint, such as a second ID, says the caller meant something else.
    const isWhole =
      route !== undefined &&
      Object.keys(args).every((arg) => arg in Endpoints.argumentsOf(route) || !(arg in all));
    return isWhole
      ? Effect.succeed({ route, args })
      : refused(
          400,
          `Pass ${routes.map((each) => Object.keys(Endpoints.paramsOf(each)).join(" and ")).join(", or ")}.`,
        );
  });
};

const paramsIn = (routes: ReadonlyArray<Routes.Route>) => {
  const [first = {}, ...others] = routes.map((route) => Endpoints.paramsOf(route));
  return Record.filter(first, (_, id) => others.every((other) => id in other));
};

/** One tool for the actions on a thing, named by the argument `by`; none takes more than its IDs. */
export const actions = (
  name: string,
  by: string,
  routes: Readonly<Record<string, Routes.Route>>,
  row: Row,
) => {
  const all = Object.values(routes);
  const fields = { ...paramsIn(all), [by]: Schema.Literals(Object.keys(routes)) };
  return calling(name, "change", all, fields, row, (args) => {
    const route = routes[String(args[by])];
    return route === undefined ? refused(400, `Pass \`${by}\`.`) : Effect.succeed({ route, args });
  });
};

const Edit = Schema.StructWithRest(Schema.Struct({ op: Schema.String }), [Answer]);
const isEdit = Schema.is(Edit);

/** One tool for the changes to a kind of thing: `edit` is one of them, with its own arguments. */
export const edits = (name: string, routes: Readonly<Record<string, Routes.Route>>, row: Row) => {
  const all = Object.values(routes);
  const common = paramsIn(all);
  const edit = Schema.Union(
    Object.entries(routes).map(([op, route]) =>
      Schema.Struct({
        op: Schema.Literal(op),
        ...Record.filter(Endpoints.argumentsOf(route), (_, field) => !(field in common)),
      }),
    ),
  );
  return calling(name, "change", all, { ...common, edit }, row, ({ edit: one, ...ids }) => {
    const route = isEdit(one) ? routes[one.op] : undefined;
    return isEdit(one) && route !== undefined
      ? Effect.succeed({ route, args: { ...ids, ...one } })
      : refused(400, "Pass `edit` with its `op`.");
  });
};
