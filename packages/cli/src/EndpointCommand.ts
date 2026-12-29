/** Commands read from the API: an endpoint's fields are the flags, its answer a table or fields. */
import { OperationWaits, Routes } from "@alloco/contract";
import * as Arr from "effect/Array";
import type { GlobalFlag } from "effect/cli";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import { usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Settings from "./CliSettings.ts";
import * as Fields from "./EndpointFields.ts";
import * as Request from "./EndpointRequest.ts";
import type * as Input from "./FileInput.ts";
import * as Restarts from "./RestartNotes.ts";

/** What a command of this module needs to run. */
type Services =
  | Input.Services
  | HttpClient.HttpClient
  | GlobalFlag.Setting.Identifier<"json" | "no-wait" | "server" | "timeout">;

/** The endpoints a command chooses from by the place it is given: `--org` or `--node`, as a rule. */
type ByPlace = Partial<Record<"org" | "project" | "unit" | "node", Routes.Route>>;

/** Waits for what an answer is only the start of, and returns what it should say instead. */
type Landing<E> = (answer: unknown) => Effect.Effect<Client.Values, E, Services>;

interface Options<E> extends Request.Options {
  /** The flags taken as arguments instead, in order; `?` ends an optional one. */
  readonly args?: string;
  /** Other flags for fields, by the flags they have otherwise. */
  readonly names?: Readonly<Record<string, string>>;
  /** The only flags to offer, for a command that does one part of what its endpoint does. */
  readonly only?: string;
  /** A JSON file the body starts from, as an argument after the others; `?` ends an optional one. */
  readonly file?: string;
  /** The item of the answered list to show alone, by the ID given as this argument. */
  readonly pick?: string;
  /** The columns of a list, as `Render.human` takes them. */
  readonly columns?: string;
  /** Where to read the current state: its revision, and what a change leaves as it is. */
  readonly current?: Routes.Route | ByPlace;
  /** The one text of the answer to print, as a dotted path. */
  readonly text?: string;
  readonly lines?: (answer: unknown) => ReadonlyArray<Render.Line>;
  readonly until?: Calls.Until;
  /** Reads what an operation changed once it ended. */
  readonly reread?: Routes.Route;
  /** Says what of the change waits for a restart, of the server or project it names or the node. */
  readonly restarts?: true;
  /** Looks at the server before anything is sent, to know what to wait for after. */
  readonly wait?: (params: Client.Values) => Effect.Effect<Landing<E>, E, Services>;
}

const NODE: Fields.Field = {
  part: "params",
  path: ["node"],
  flag: "node",
  ast: Schema.Boolean.ast,
  needed: false,
  inNeeded: false,
  clears: false,
};

const PLACES: ReadonlyArray<string> = ["org", "project", "unit"];

export const call = <const Name extends string, E = never>(
  name: Name,
  description: string,
  endpoint: Routes.Route | ByPlace,
  options: Options<E> = {},
) => {
  const byPlace: ReadonlyArray<readonly [string, Routes.Route]> = Predicate.isString(endpoint)
    ? [["", endpoint]]
    : Object.entries(endpoint);
  const only = options.only?.split(" ");
  const fieldsOn = (key: Routes.Route): ReadonlyArray<Fields.Field> =>
    Arr.map(Fields.fieldsAt(key), (field) => ({
      ...field,
      flag: options.names?.[field.flag] ?? field.flag,
    }));
  const offered = (key: Routes.Route) =>
    Arr.filter(fieldsOn(key), ({ flag }) => only === undefined || only.includes(flag));
  const hasNode = byPlace.some(([place]) => place === "node");
  const all = [...Arr.flatMap(byPlace, ([, key]) => offered(key)), ...(hasNode ? [NODE] : [])];

  const args = options.args?.split(" ") ?? [];
  const plain = Arr.filter([options.pick, options.file], Predicate.isNotUndefined);
  // People type the place a list is of as its argument as often as with its flag.
  const place =
    args.length + plain.length === 0
      ? all.find(({ part, flag }) => part === "params" && PLACES.includes(flag))?.flag
      : undefined;
  const params = Fields.paramsOf(all, args, place === undefined ? plain : [`${place}?`]);

  const choose = (typed: Fields.Typed) => {
    const named = Arr.filter(byPlace, ([flag]) => Option.isSome(typed(flag)));
    // What a command acts on is in the first place its ID leads to, unless `--node` says otherwise.
    const isImplied = named.length === 0 && (byPlace.length === 1 || (args.length > 0 && hasNode));
    const [chosen, another] = isImplied ? byPlace.slice(0, 1) : named;
    return chosen === undefined || another !== undefined
      ? usage(`pass one of ${Arr.map(byPlace, ([flag]) => `--${flag}`).join(" or ")}`)
      : Effect.succeed(chosen);
  };

  const linesOf = (answer: unknown) => {
    if (options.lines !== undefined) return options.lines(answer);
    const text = options.text === undefined ? undefined : Render.at(answer, options.text);
    return Predicate.isString(text)
      ? [Render.program(text.trimEnd())]
      : Render.human(answer, options.columns);
  };

  /** Waits for what `answer` started, says how it ended, and returns what it said. */
  const settle = Effect.fnUntraced(function* (answer: object, landing: Landing<E> | undefined) {
    const operation = yield* Calls.followed(answer, options.until);
    const params = { unitId: Render.at(answer, "unit.id") };
    const reread =
      options.reread === undefined || operation === null
        ? {}
        : yield* Client.request(options.reread, { ...Client.EMPTY, params });
    const landed = landing === undefined ? {} : yield* landing(answer);
    const shown = { ...answer, ...Client.asValues(reread), ...landed };
    yield* Calls.show(shown, operation, linesOf(shown));
    return shown;
  });

  return Calls.command(name, description, params, (input) =>
    Effect.gen(function* () {
      const typed: Fields.Typed = (flag) =>
        Option.orElse(
          input.positional[flag] ?? Option.none(),
          () => input.flags[flag] ?? Option.none(),
        );
      const [at, key] = yield* choose(typed);
      const { current, wait } = options;
      const currentKey = Predicate.isString(current)
        ? current
        : Object.entries(current ?? {}).find(([place]) => place === at)?.[1];
      const file = Fields.textOf(typed(options.file?.replace("?", "") ?? ""));
      const picked = Option.getOrUndefined(typed(options.pick ?? ""));
      const said = yield* Request.typedRequest(offered(key), typed, file, options);
      const request = yield* Request.completed(
        said,
        key,
        fieldsOn(key),
        offered(key),
        currentKey,
        picked,
        options,
      );
      const noWait = yield* Settings.NoWait;
      const landing = wait === undefined || noWait ? undefined : yield* wait(request.params);
      const answered = yield* Client.request(key, request);
      const note = (shown?: unknown) =>
        options.restarts === true ? Restarts.note(request.params, shown) : Effect.void;
      if (answered === undefined)
        return yield* Effect.andThen(
          Calls.print({ ok: true, ...request.params }, ["done"]),
          note(),
        );
      const answer = picked === undefined ? answered : Request.heldBy(answered, [picked]);
      if (answer === undefined) return yield* usage(`there is no ${String(picked)}`);
      const isFollowed = wait !== undefined || Option.isSome(OperationWaits.operationNamed(answer));
      const shown: unknown = yield* isFollowed && Render.isRow(answer)
        ? settle(answer, landing)
        : Effect.as(Calls.print(answer, linesOf(answer)), answer);
      yield* note(shown);
    }),
  );
};
