import { Catalog, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import type * as Client from "./Client.ts";
import { EXIT, stop, usage } from "./Exit.ts";
import * as Input from "./Input.ts";
import * as Render from "./Render.ts";

/** Where variables live: a project's, shared by its units, or one unit's own. */
type Holder =
  | { readonly kind: "project"; readonly projectId: Ids.ProjectId }
  | { readonly kind: "unit"; readonly unitId: Ids.UnitId };

/** Each holder's endpoints answer alike; `Calls.call` reports either one's refusals the same way. */
const listOf = (api: Client.V1, holder: Holder) =>
  holder.kind === "project"
    ? Calls.call(api.catalog.listProjectVariables({ params: { projectId: holder.projectId } }))
    : Calls.call(api.catalog.listUnitVariables({ params: { unitId: holder.unitId } }));

const editOf = (
  api: Client.V1,
  holder: Holder,
  headers: Calls.Approved,
  edits: ReadonlyArray<Catalog.VariableEdit>,
) =>
  holder.kind === "project"
    ? Calls.call(
        api.catalog.editProjectVariables({
          params: { projectId: holder.projectId },
          headers,
          payload: { edits },
        }),
      )
    : Calls.call(
        api.catalog.editUnitVariables({
          params: { unitId: holder.unitId },
          headers,
          payload: { edits },
        }),
      );

const revealOf = (api: Client.V1, holder: Holder, key: string) =>
  holder.kind === "project"
    ? Calls.call(api.catalog.revealProjectSecret({ params: { projectId: holder.projectId, key } }))
    : Calls.call(api.catalog.revealUnitSecret({ params: { unitId: holder.unitId, key } }));

const holderFlags = {
  project: Args.flag("project", Ids.ProjectId, "The project's variables (prj_...)").pipe(
    Flag.optional,
  ),
  unit: Args.flag("unit", Ids.UnitId, "The unit's own variables (unt_...)").pipe(Flag.optional),
};

const holderOf = (given: Command.Command.Config.Infer<typeof holderFlags>) => {
  if (Option.isSome(given.project) && Option.isNone(given.unit)) {
    return Effect.succeed<Holder>({ kind: "project", projectId: given.project.value });
  }
  if (Option.isSome(given.unit) && Option.isNone(given.project)) {
    return Effect.succeed<Holder>({ kind: "unit", unitId: given.unit.value });
  }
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
    Calls.read((api) => listOf(api, holder), showVariables),
  ),
).pipe(Command.withDescription("List variables; secret values stay hidden"));

/** The revision a variable is at, `null` when there is none, unless the caller named one. */
const revisionOf = (api: Client.V1, holder: Holder, name: string, given: Option.Option<number>) =>
  Option.match(given, {
    onSome: (revision) => Effect.succeed<number | null>(revision),
    onNone: () =>
      Effect.map(listOf(api, holder), (list) =>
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
    approval: Calls.approval,
  },
  ({ project, unit, key: name, value, file, env, secret, revision, approval }) =>
    Effect.gen(function* () {
      const holder = yield* holderOf({ project, unit });
      const written = yield* valueOf(value, { file, env }, secret);
      const edited = yield* Calls.send(approval, (api, headers) =>
        Effect.flatMap(revisionOf(api, holder, name, revision), (based) =>
          editOf(api, holder, headers, [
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
    }),
).pipe(Command.withDescription("Create or change a variable"));

const variableDelete = Command.make(
  "delete",
  { ...holderFlags, key, revision: Args.revision, approval: Calls.approval },
  ({ project, unit, key: name, revision, approval }) =>
    Effect.gen(function* () {
      const holder = yield* holderOf({ project, unit });
      const edited = yield* Calls.send(approval, (api, headers) =>
        Effect.flatMap(revisionOf(api, holder, name, revision), (based) =>
          based === null
            ? stop(EXIT.notFound, `error: no variable ${name}`)
            : editOf(api, holder, headers, [{ op: "remove", key: name, revision: based }]),
        ),
      );
      yield* showEdited(edited);
    }),
).pipe(Command.withDescription("Delete a variable"));

const showRevealed = Render.answer(Catalog.RevealedSecret, (revealed) => [revealed.value]);

const variableReveal = Command.make(
  "reveal",
  { ...holderFlags, key },
  ({ project, unit, key: name }) =>
    Effect.flatMap(holderOf({ project, unit }), (holder) =>
      Calls.read((api) => revealOf(api, holder, name), showRevealed),
    ),
).pipe(
  Command.withDescription(
    "Print a secret's value; recorded in History, and only for a signed-in person, never a token",
  ),
);

export const variable = Command.make("variable").pipe(
  Command.withDescription("Manage project and unit environment variables and secrets"),
  Command.withSubcommands([variableList, variableSet, variableDelete, variableReveal]),
);
