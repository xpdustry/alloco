import { Bytes, Catalog, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import type * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { EXIT, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as EnvFile from "./EnvFile.ts";
import * as Input from "./FileInput.ts";
import * as Restarts from "./RestartWaiter.ts";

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
        "a secret never goes on the command line: pass --generate for a new one, or --value-file (- for stdin) or --value-env",
      );
    }
    return positional.value;
  }
  if (Option.isSome(fromSource)) return Redacted.value(fromSource.value);
  return yield* usage(
    "pass --generate for a new secret, --value-file (- for stdin), --value-env, or a plain value",
  );
});

const showEdited = Render.answer(Catalog.VariableList.fields.variables, variableRows);

/** What `--dotenv` prints: the keys it set, and those it kept secret, never a value. */
const showFileSet = Render.answer(
  Schema.Struct({
    set: Schema.Array(Catalog.VariableKey),
    keptSecret: Schema.Array(Catalog.VariableKey),
  }),
  ({ set, keptSecret }) => [
    `set ${set.join(", ")}`,
    ...(keptSecret.length === 0
      ? []
      : [
          `kept ${keptSecret.join(", ")} secret, as before; delete one first to store it as a plain value`,
        ]),
  ],
);

/** The variable `name` as it is now, if there is one. */
const existing = (api: Client.V1, holder: Holder, name: string) =>
  Effect.map(listVariables(api, holder), (list) =>
    Arr.findFirst(list.variables, (variable) => variable.key === name),
  );

/** What the node takes in one request. */
const MAX_DOTENV_BYTES = 32 * Bytes.MiB;

/** Every variable of an env file, in one request: all of them or none. */
const setFromFile = Effect.fn("Variables.setFromFile")(function* (
  holder: Holder,
  from: string,
  secret: boolean,
) {
  const text = yield* Input.bounded(from, MAX_DOTENV_BYTES);
  if (Option.isNone(text)) return yield* usage("--dotenv: the file is larger than 32 MiB");
  const parsed = EnvFile.parse(text.value);
  if (parsed._tag === "Problem") return yield* usage(`--dotenv: ${parsed.problem}`);
  const { entries } = parsed;
  const most = Catalog.MAX_VARIABLE_EDITS;
  if (entries.length > most) {
    return yield* usage(`--dotenv: sets ${entries.length} variables; at most ${most} at once`);
  }
  // A secret already stays one: without --secret the file would make it readable to all.
  let keptSecret: ReadonlyArray<string> = [];
  yield* Calls.send((api) =>
    Effect.flatMap(listVariables(api, holder), (list) => {
      const now = new Map(Arr.map(list.variables, (one) => [one.key, one] as const));
      const keeps = (name: string) => !secret && now.get(name)?.kind === "secret";
      keptSecret = Arr.filter(
        Arr.map(entries, (entry) => entry.key),
        keeps,
      );
      return editVariables(
        api,
        holder,
        Arr.map(entries, ({ key: name, value }) => ({
          op: "set" as const,
          key: name,
          kind: secret || keeps(name) ? ("secret" as const) : ("value" as const),
          value,
          revision: now.get(name)?.revision ?? null,
        })),
      );
    }),
  );
  yield* showFileSet({ set: Arr.map(entries, (entry) => entry.key), keptSecret });
});

/** Has the node make up `name`; without a revision, only when there is no such variable yet. */
const generateSecret = Effect.fn("Variables.generateSecret")(function* (
  holder: Holder,
  name: string,
  length: Option.Option<number>,
  given: Option.Option<number>,
) {
  const edited = yield* Calls.send(
    Effect.fnUntraced(function* (api) {
      const now = Option.isSome(given) ? Option.none() : yield* existing(api, holder, name);
      if (Option.isSome(now)) {
        return yield* stop(
          EXIT.conflict,
          `error: ${name} already exists. To replace its value for good, pass --revision ${now.value.revision}`,
        );
      }
      return yield* editVariables(api, holder, [
        {
          op: "generate",
          key: name,
          revision: Option.getOrNull(given),
          ...Args.some("length", length),
        },
      ]);
    }),
  );
  yield* showEdited(edited);
});

const variableSet = Command.make(
  "set",
  {
    ...holderFlags,
    key: key.pipe(Argument.optional),
    value: Argument.String("value").pipe(
      Argument.withDescription(
        "The value of a plain variable. Never a secret: use --generate, --value-file or --value-env",
      ),
      Argument.optional,
    ),
    generate: Flag.Boolean("generate").pipe(
      Flag.withDescription(
        "Best for a new secret: the node makes up a random value and stores it as a secret without returning it. Refuses to replace an existing variable unless you pass its --revision",
      ),
      Flag.withDefault(false),
    ),
    length: Args.flag(
      "length",
      Schema.FiniteFromString.check(Schema.isInt(), Schema.isBetween(Catalog.GENERATED_LENGTH)),
      `With --generate: how many letters and digits, ${Catalog.GENERATED_LENGTH.minimum} to ${Catalog.GENERATED_LENGTH.maximum} (default ${Catalog.GENERATED_LENGTH_DEFAULT})`,
    ).pipe(Flag.optional),
    ...Input.secretFlags("value", "the value"),
    // Not --env-file: Node takes that one itself wherever it stands, even in the built CLI, and
    // exits before alloco runs when the file is `-` or missing.
    dotenv: Flag.String("dotenv").pipe(
      Flag.withMetavar("FILE"),
      Flag.withDescription(
        "Apply all KEY=VALUE pairs in one change. Use - for stdin. Omit KEY, VALUE and --revision",
      ),
      Flag.optional,
    ),
    secret: Flag.Boolean("secret").pipe(
      Flag.withDescription(
        "Encrypt and hide the value, or every value with --dotenv. Existing secrets stay secret even without this flag. Use reveal to read them",
      ),
      Flag.withDefault(false),
    ),
    revision: Args.revision,
  },
  ({ project, unit, key: given, value, file, env, dotenv, secret, revision, generate, length }) =>
    Effect.gen(function* () {
      if (generate) {
        if (Option.isSome(Option.firstSomeOf([value, file, env, dotenv]))) {
          return yield* usage(
            "--generate makes up the value: pass no value, --value-file, --value-env or --dotenv with it",
          );
        }
        const name = Option.getOrUndefined(given);
        const holder = yield* holderOf({ project, unit }, name);
        if (name === undefined) return yield* usage("pass the KEY to generate a secret for");
        yield* generateSecret(holder, name, length, revision);
        return yield* Restarts.note(holder, "variables");
      }
      if (Option.isSome(length)) return yield* usage("--length goes with --generate");
      if (Option.isSome(dotenv)) {
        if (
          Option.isSome(given) ||
          Option.isSome(value) ||
          Option.isSome(file) ||
          Option.isSome(env) ||
          Option.isSome(revision)
        ) {
          return yield* usage(
            "--dotenv sets every variable of the file: pass no KEY, value or --revision with it",
          );
        }
        const holder = yield* holderOf({ project, unit });
        yield* setFromFile(holder, dotenv.value, secret);
        return yield* Restarts.note(holder, "variables");
      }
      const name = Option.getOrUndefined(given);
      const holder = yield* holderOf({ project, unit }, name);
      if (name === undefined) return yield* usage("pass KEY and its value, or --dotenv FILE");
      const written = yield* valueOf(value, { file, env }, secret);
      const refusal = EnvFile.refusalOf(name, written);
      if (refusal !== undefined) return yield* usage(refusal);
      let kept = false;
      const edited = yield* Calls.send(
        Effect.fnUntraced(function* (api) {
          // Without --secret, a secret already stays one: it would turn readable to all.
          const now =
            secret && Option.isSome(revision) ? Option.none() : yield* existing(api, holder, name);
          const wasSecret = !secret && Option.exists(now, (variable) => variable.kind === "secret");
          if (wasSecret && Option.isSome(value)) {
            return yield* usage(
              `${name} is a secret, which never goes on the command line: pass --value-file (- for stdin) or --value-env, or delete it first to store a plain value`,
            );
          }
          kept = wasSecret;
          return yield* editVariables(api, holder, [
            {
              op: "set",
              key: name,
              kind: secret || wasSecret ? "secret" : "value",
              value: written,
              revision: Option.getOrElse(revision, () =>
                Option.match(now, { onNone: () => null, onSome: (variable) => variable.revision }),
              ),
            },
          ]);
        }),
      );
      yield* showEdited(edited);
      if (kept) {
        yield* Render.err(
          `note: ${name} stays a secret, as before; delete it first to store it as a plain value`,
        );
      }
      yield* Restarts.note(holder, "variables");
    }),
).pipe(
  Command.withDescription(
    "Set one variable or import a .env file in one change (settings.write; secrets.manage for a secret). For a new secret use --generate. For one you already have use --value-file or --value-env. Servers use the value from their next restart",
  ),
  Command.withExamples(({ commandPath }) => [
    {
      command: `${Arr.join(commandPath, " ")} --unit unt_k7m4t9 DB_PASSWORD --generate`,
      description: "Create a secret nobody has to see",
    },
    {
      command: `${Arr.join(commandPath, " ")} --unit unt_k7m4t9 API_KEY --secret --value-file ./api-key`,
      description: "Store a secret you already have",
    },
    {
      command: `${Arr.join(commandPath, " ")} --unit unt_k7m4t9 MOTD "Welcome"`,
      description: "Set one variable",
    },
    {
      command: `${Arr.join(commandPath, " ")} --unit unt_k7m4t9 --dotenv .env.secrets --secret`,
      description: "Import every value in the file as a secret",
    },
  ]),
);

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
).pipe(Command.withDescription("Delete a variable (settings.write; secrets.manage for a secret)"));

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
    "Print a secret's value; recorded in Activity (secrets.manage where it is set)",
  ),
);

export const variable = Command.make("variable").pipe(
  Command.withDescription("Manage project and unit environment variables and secrets"),
  Command.withSubcommands([variableList, variableSet, variableDelete, variableReveal]),
);
