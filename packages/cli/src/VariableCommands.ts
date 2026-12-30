import { Catalog, Ids, Routes } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import { usage } from "./CliErrors.ts";
import * as EnvFile from "./EnvFile.ts";
import * as Input from "./FileInput.ts";
import * as Restarts from "./RestartNotes.ts";

const holderFlags = {
  project: Flag.String("project").pipe(Flag.withSchema(Ids.ProjectId), Flag.optional),
  unit: Flag.String("unit").pipe(Flag.withSchema(Ids.UnitId), Flag.optional),
};

/** The variables of the project or the server named, and how to change them. */
const holderOf = Effect.fn("Variables.holderOf")(function* ({
  project,
  unit,
}: {
  readonly project: Option.Option<Ids.ProjectId>;
  readonly unit: Option.Option<Ids.UnitId>;
}) {
  const api = yield* Client.connect;
  if (Option.isSome(project) && Option.isNone(unit)) {
    const params = { projectId: project.value };
    return {
      params,
      list: api.catalog.listProjectVariables({ params }),
      edit: (edits: Edits) => api.catalog.editProjectVariables({ params, payload: { edits } }),
    };
  }
  if (Option.isSome(unit) && Option.isNone(project)) {
    const params = { unitId: unit.value };
    return {
      params,
      list: api.catalog.listUnitVariables({ params }),
      edit: (edits: Edits) => api.catalog.editUnitVariables({ params, payload: { edits } }),
    };
  }
  return yield* usage("pass one of --project or --unit");
});

type Edits = Parameters<Routes.Client["catalog"]["editUnitVariables"]>[0]["payload"]["edits"];

const isKey = Schema.is(Catalog.VariableKey);
const encodeValue = Schema.encodeOption(Catalog.VariableValue);

export const set = Calls.command(
  "set",
  "Set a variable, or every one of a .env file. A secret never goes on the command line",
  {
    ...holderFlags,
    key: Argument.optional(Argument.String("key")),
    value: Argument.String("value").pipe(
      Argument.withDescription("The value of a plain variable, never a secret"),
      Argument.optional,
    ),
    generate: Flag.Boolean("generate").pipe(
      Flag.withDescription("Let the node make up a secret, which it does not return"),
      Flag.withDefault(false),
    ),
    source: Input.secretFlags("value", "the value"),
    // Not --env-file: Node takes that one itself wherever it stands.
    dotenv: Flag.String("dotenv").pipe(
      Flag.withMetavar("FILE"),
      Flag.withDescription("Set every KEY=VALUE of FILE (- for stdin) in one change"),
      Flag.optional,
    ),
    secret: Flag.Boolean("secret").pipe(
      Flag.withDescription("Encrypt and hide the value; a secret stays one without this flag"),
      Flag.withDefault(false),
    ),
    revision: Flag.Int("revision").pipe(
      Flag.withDescription("The revision you read; the current one if left out"),
      Flag.optional,
    ),
  },
  Effect.fn("Variables.set")(function* ({
    key,
    value,
    generate,
    source,
    dotenv,
    secret,
    revision,
    ...given
  }) {
    const fromSource = yield* Input.secret("value", source);
    const ways = [Option.isSome(value), Option.isSome(fromSource), generate, Option.isSome(dotenv)];
    if (Arr.filter(ways, (way) => way).length !== 1) {
      return yield* usage(
        "pass one of VALUE, --generate, --value-file (- for stdin), --value-env or --dotenv",
      );
    }
    if (Option.isSome(key) === Option.isSome(dotenv)) {
      return yield* usage("pass a KEY, or --dotenv without one");
    }
    const typed = Option.orElse(Option.map(fromSource, Redacted.value), () => value);
    const read = Option.isSome(dotenv)
      ? yield* Effect.map(Input.secretFile("dotenv", dotenv.value), EnvFile.parse)
      : Result.succeed([
          [Option.getOrElse(key, () => ""), Option.getOrElse(typed, () => "")] as const,
        ]);
    if (Result.isFailure(read)) return yield* usage(`--dotenv: ${read.failure}`);
    const entries = read.success;
    if (entries.length === 0) return yield* usage("--dotenv: the file sets no variables");
    if (!entries.every(([name]) => isKey(name))) {
      return yield* usage("a KEY takes letters, digits and _, and does not start with a digit");
    }
    if (entries.length > Catalog.MAX_VARIABLE_EDITS) {
      return yield* usage(
        `--dotenv: the file sets ${entries.length} variables, and one change takes up to ${Catalog.MAX_VARIABLE_EDITS}`,
      );
    }
    const unfit = entries.find(([, text]) => Option.isNone(encodeValue(text)));
    if (unfit !== undefined) {
      return yield* usage(`${unfit[0]}: a value takes up to 65,536 characters, and no NUL`);
    }
    const holder = yield* holderOf(given);
    const { variables } = yield* holder.list;
    const edits: Array<Edits[number]> = [];
    for (const [name, text] of entries) {
      const now = variables.find((variable) => variable.key === name);
      const isSecret = secret || now?.kind === "secret";
      if (isSecret && Option.isSome(value)) {
        return yield* usage(
          `${name}: a secret never goes on the command line; pass --generate, --value-file or --value-env`,
        );
      }
      const based = Option.getOrElse(revision, () => now?.revision ?? null);
      // Replacing a value nobody can read back takes the revision of who read that it is there.
      edits.push(
        generate
          ? { op: "generate", key: name, revision: Option.getOrNull(revision) }
          : {
              op: "set",
              key: name,
              kind: isSecret ? "secret" : "value",
              value: text,
              revision: based,
            },
      );
    }
    yield* holder.edit(edits);
    const keys = Arr.map(entries, ([name]) => name);
    yield* Calls.print({ set: keys }, [`set ${Arr.join(keys, ", ")}`]);
    yield* Restarts.note(holder.params);
  }),
);

export const remove = Calls.command(
  "delete",
  "Delete a variable",
  { ...holderFlags, key: Argument.String("key").pipe(Argument.withSchema(Catalog.VariableKey)) },
  Effect.fn("Variables.remove")(function* ({ key, ...given }) {
    const holder = yield* holderOf(given);
    const { variables } = yield* holder.list;
    const revision = variables.find((variable) => variable.key === key)?.revision;
    if (revision === undefined) return yield* usage(`there is no variable ${key}`);
    yield* holder.edit([{ op: "remove", key, revision }]);
    yield* Calls.print({ ok: true, deleted: key }, [`deleted ${key}`]);
    yield* Restarts.note(holder.params);
  }),
);
