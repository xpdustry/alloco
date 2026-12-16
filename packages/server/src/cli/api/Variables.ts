import { Catalog, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import type * as Client from "./Client.ts";
import { EXIT, stop, usage } from "./Exit.ts";
import * as Input from "./Input.ts";
import * as Render from "./Render.ts";
import * as Restarts from "./Restarts.ts";

type Holder = { readonly projectId: Ids.ProjectId } | { readonly unitId: Ids.UnitId };

const listVariables = (api: Client.V1, params: Holder) =>
  "projectId" in params
    ? api.catalog.listProjectVariables({ params })
    : api.catalog.listUnitVariables({ params });

const editVariables = (
  api: Client.V1,
  params: Holder,
  edits: ReadonlyArray<Catalog.VariableEdit>,
) =>
  "projectId" in params
    ? api.catalog.editProjectVariables({ params, payload: { edits } })
    : api.catalog.editUnitVariables({ params, payload: { edits } });

const holderFlags = {
  project: Args.flag("project", Ids.ProjectId, "The project's variables (prj_...)").pipe(
    Flag.optional,
  ),
  unit: Args.flag("unit", Ids.UnitId, "The unit's own variables (unt_...)").pipe(Flag.optional),
};

const isUnitId = Schema.is(Ids.UnitId);
const isProjectId = Schema.is(Ids.ProjectId);

/** `firstArgument` is the key: a unit or project ID there was meant for its flag. */
const holderOf = (
  { project, unit }: Command.Command.Config.Infer<typeof holderFlags>,
  firstArgument?: string,
) => {
  if (Option.isSome(project) && Option.isNone(unit))
    return Effect.succeed<Holder>({ projectId: project.value });
  if (Option.isSome(unit) && Option.isNone(project))
    return Effect.succeed<Holder>({ unitId: unit.value });
  if (Option.isNone(project) && isUnitId(firstArgument))
    return usage("pass the unit ID as --unit, not as an argument");
  if (Option.isNone(unit) && isProjectId(firstArgument))
    return usage("pass the project ID as --project, not as an argument");
  return usage("pass exactly one of --project or --unit");
};

const valueText = (variable: Catalog.Variable) =>
  variable.value === null ? "(secret)" : variable.value;

const variableRows = (variables: ReadonlyArray<Catalog.Variable>) =>
  Render.table(
    ["KEY", "KIND", "VALUE", "REVISION"],
    Arr.map(variables, (variable) => [
      variable.key,
      variable.kind,
      valueText(variable),
      String(variable.revision),
    ]),
  );

const showVariables = Render.answer(Catalog.VariableList, (list) => variableRows(list.variables));

const key = Args.argument("key", Catalog.VariableKey, "Variable name");

const variableList = Command.make("list", holderFlags, (given) =>
  Effect.flatMap(holderOf(given), (holder) =>
    Calls.read((api) => listVariables(api, holder), showVariables),
  ),
).pipe(Command.withDescription("List variables; secret values stay hidden"));

/** The revision a variable is at, `null` when there is none, unless the caller named one. */
const revisionOf = (api: Client.V1, holder: Holder, name: string, given: Option.Option<number>) =>
  Option.match(given, {
    onSome: (revision) => Effect.succeed<number | null>(revision),
    onNone: () =>
      Effect.map(listVariables(api, holder), (list) =>
        Option.match(
          Arr.findFirst(list.variables, (variable) => variable.key === name),
          { onNone: () => null, onSome: (variable) => variable.revision },
        ),
      ),
  });

const valueOf = Effect.fn("Variables.valueOf")(function* (
  positional: Option.Option<string>,
  source: Input.SecretSource,
  secret: boolean,
) {
  const fromSource = yield* Input.secret("value", source);
  if (Option.isSome(positional) && Option.isSome(fromSource)) {
    return yield* usage("pass the value as an argument, --value-file, or --value-env, not several");
  }
  if (Option.isSome(positional)) {
    if (secret) {
      return yield* usage(
        "a secret never goes on the command line: pass --value-file (- for stdin) or --value-env",
      );
    }
    return positional.value;
  }
  if (Option.isSome(fromSource)) return Redacted.value(fromSource.value);
  return yield* usage("pass a value, --value-file (- for stdin), or --value-env");
});

const showEdited = Render.answer(Catalog.VariableList.fields.variables, variableRows);

const variableSet = Command.make(
  "set",
  {
    ...holderFlags,
    key,
    value: Argument.String("value").pipe(
      Argument.withDescription("The value, for a variable that is not secret"),
      Argument.optional,
    ),
    ...Input.secretFlags("value", "the value"),
    secret: Flag.Boolean("secret").pipe(
      Flag.withDescription(
        "Store it as a secret: listed hidden, read back only by an explicit reveal",
      ),
      Flag.withDefault(false),
    ),
    revision: Args.revision,
  },
  ({ project, unit, key: name, value, file, env, secret, revision }) =>
    Effect.gen(function* () {
      const holder = yield* holderOf({ project, unit }, name);
      const written = yield* valueOf(value, { file, env }, secret);
      const edited = yield* Calls.send((api) =>
        Effect.flatMap(revisionOf(api, holder, name, revision), (based) =>
          editVariables(api, holder, [
            {
              op: "set",
              key: name,
              kind: secret ? "secret" : "value",
              value: written,
              revision: based,
            },
          ]),
        ),
      );
      yield* showEdited(edited);
      yield* Restarts.note(holder, "variables");
    }),
).pipe(Command.withDescription("Create or change a variable"));

const variableDelete = Command.make(
  "delete",
  { ...holderFlags, key, revision: Args.revision },
  ({ project, unit, key: name, revision }) =>
    Effect.gen(function* () {
      const holder = yield* holderOf({ project, unit }, name);
      const edited = yield* Calls.send(
        Effect.fnUntraced(function* (api) {
          const based = yield* revisionOf(api, holder, name, revision);
          if (based === null) return yield* stop(EXIT.notFound, `error: no variable ${name}`);
          return yield* editVariables(api, holder, [{ op: "remove", key: name, revision: based }]);
        }),
      );
      yield* showEdited(edited);
      yield* Restarts.note(holder, "variables");
    }),
).pipe(Command.withDescription("Delete a variable"));

const showRevealed = Render.answer(Catalog.RevealedSecret, (revealed) => [revealed.value]);

const variableReveal = Command.make(
  "reveal",
  { ...holderFlags, key },
  ({ project, unit, key: name }) =>
    Effect.gen(function* () {
      const holder = yield* holderOf({ project, unit }, name);
      const revealed = yield* Calls.send((api) =>
        "projectId" in holder
          ? api.catalog.revealProjectSecret({ params: { ...holder, key: name } })
          : api.catalog.revealUnitSecret({ params: { ...holder, key: name } }),
      );
      yield* showRevealed(revealed);
    }),
).pipe(
  Command.withDescription(
    "Print a secret's value; recorded in Activity (Config write where it is set)",
  ),
);

export const variable = Command.make("variable").pipe(
  Command.withDescription("Manage project and unit environment variables and secrets"),
  Command.withSubcommands([variableList, variableSet, variableDelete, variableReveal]),
);
