import { Catalog, RecipeVariables } from "@alloco/contract";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { Html } from "effect/ui/html";

import { UnitTextArea, UnitTextField } from "../server/settings/unitFormFields.ts";
import { recipeHint, RecipeVariable } from "../server/settings/unitRecipeFacts.ts";
import type { DialogParts } from "../ui/Dialog.ts";
import { PasswordField } from "../ui/PasswordField.ts";
import { SelectField } from "../ui/SelectField.ts";

const isKey = Schema.is(Catalog.VariableKey);
const MAX_VALUE = 65_536;

export const VariableAction = Schema.Literals(["add", "override", "edit"]);

export const VariableDraft = Schema.Struct({
  key: Schema.String,
  secret: Schema.NullOr(Schema.Boolean),
  value: Schema.Redacted(Schema.String),
  /** The node makes up the value. Counts only while the variable is a secret. */
  generate: Schema.optionalKey(Schema.Boolean),
});
export type VariableDraft = typeof VariableDraft.Type;

export const VariableSubject = Schema.Struct({
  action: VariableAction,
  key: Schema.String,
  own: Schema.Array(Catalog.Variable),
  inherited: Schema.Array(Catalog.Variable),
  definitions: Schema.Array(RecipeVariable),
  fixed: Schema.Array(Schema.String),
  writes: Schema.Struct({ value: Schema.Boolean, secret: Schema.Boolean }),
});
export type VariableSubject = typeof VariableSubject.Type;

const named = (variables: ReadonlyArray<Catalog.Variable>, key: string) =>
  variables.find((variable) => variable.key === key) ?? null;

export const editedVariable = ({ action, key, own }: VariableSubject) =>
  action === "edit" ? named(own, key) : null;

const startOf = (subject: VariableSubject) =>
  subject.action === "override" ? named(subject.inherited, subject.key) : editedVariable(subject);

const startsAsSecret = (subject: VariableSubject) => startOf(subject)?.kind === "secret";

export const variableDraftOf = (subject: VariableSubject): VariableDraft => {
  const start = startOf(subject);
  return {
    key: subject.key,
    // A secret is one by its saved kind. Typing marks the draft, which a change by someone else keeps.
    secret: start?.kind === "value" ? false : null,
    value: Redacted.make(start?.value ?? ""),
  };
};

export const definitionOf = ({ definitions }: VariableSubject, key: string) =>
  definitions.find((definition) => definition.key === key) ?? null;

const forcedSecret = (definition: RecipeVariable | null) => {
  if (definition === null) return null;
  if (definition.type !== "string") return false;
  return definition.secret ? true : null;
};

const startsSecret = ({ action, writes, inherited }: VariableSubject, key: string) => {
  const isInherited = named(inherited, key)?.kind === "secret";
  return action === "override" || writes.value === writes.secret ? isInherited : writes.secret;
};

export const kindOf = (draft: VariableDraft, subject: VariableSubject): Catalog.VariableKind => {
  const secret =
    forcedSecret(definitionOf(subject, draft.key)) ??
    (editedVariable(subject)?.kind === "secret" ||
      (draft.secret ?? startsSecret(subject, draft.key)));
  return secret ? "secret" : "value";
};

export const isGenerated = (draft: VariableDraft, subject: VariableSubject) =>
  draft.generate === true && kindOf(draft, subject) === "secret";

export const mayChooseKind = (draft: VariableDraft, subject: VariableSubject) =>
  forcedSecret(definitionOf(subject, draft.key)) === null &&
  editedVariable(subject)?.kind !== "secret";

export const renamed = (
  draft: VariableDraft,
  typed: string,
  subject: VariableSubject,
): VariableDraft => {
  const key = typed.trim();
  const wasSecret = kindOf(draft, subject) === "secret";
  const forced = forcedSecret(definitionOf(subject, key));
  if (wasSecret && forced === false) return { key, secret: null, value: Redacted.make("") };
  const typedSecret = wasSecret && Redacted.value(draft.value) !== "";
  return { ...draft, key, secret: typedSecret || draft.secret === true ? true : null };
};

export const keyProblem = ({ key }: VariableDraft, { action, own }: VariableSubject) => {
  if (action !== "add") return null;
  if (!isKey(key))
    return "Use up to 128 letters, digits and underscores. Do not start with a digit.";
  return named(own, key) === null ? null : "This server already has a variable with this name.";
};

export const recipeValueProblem = (definition: RecipeVariable, value: string) => {
  const problem = RecipeVariables.valueProblem(definition.key, definition, value);
  return problem === undefined ? null : `${problem}.`;
};

export const valueProblem = (draft: VariableDraft, subject: VariableSubject) => {
  if (isGenerated(draft, subject)) return null;
  const value = Redacted.value(draft.value);
  if (value.length > MAX_VALUE) return `Use at most ${MAX_VALUE.toLocaleString("en")} characters.`;
  if (value.includes("\0")) return "Remove the NUL character.";
  if (kindOf(draft, subject) === "secret" && value === "")
    return "Enter a value. A secret cannot be empty.";
  const definition = definitionOf(subject, draft.key);
  return definition === null ? null : recipeValueProblem(definition, value);
};

export const accessProblem = (draft: VariableDraft, subject: VariableSubject) => {
  const kind = kindOf(draft, subject);
  const before = editedVariable(subject)?.kind ?? kind;
  if (subject.writes[kind] && subject.writes[before]) return null;
  return subject.writes.value
    ? "You do not have permission to save secret variables on this server."
    : "You can only save secret variables on this server.";
};

export const setVariableValue = (
  draft: VariableDraft,
  subject: VariableSubject,
  value: Redacted.Redacted<string>,
): VariableDraft => {
  const isSecret = kindOf(draft, subject) === "secret";
  return {
    ...draft,
    value,
    secret: startsAsSecret(subject) && Redacted.value(value) === "" ? null : isSecret,
  };
};

export const setVariableGenerate = (
  draft: VariableDraft,
  subject: VariableSubject,
  generate: boolean,
): VariableDraft => ({
  key: draft.key,
  secret: startsAsSecret(subject) && !generate ? null : true,
  value: Redacted.make(""),
  ...(generate ? { generate } : {}),
});

export const setVariableSecret = (
  draft: VariableDraft,
  subject: VariableSubject,
  secret: boolean,
): VariableDraft => ({
  key: draft.key,
  secret: secret && startsAsSecret(subject) && Redacted.value(draft.value) === "" ? null : secret,
  value: draft.value,
});

export const RecipeValueField = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly label: string;
    readonly definition: RecipeVariable | null;
    readonly isSecret: boolean;
    readonly value: Redacted.Redacted<string>;
    readonly hint?: string;
    readonly error: string | null;
    readonly disabled: boolean;
    readonly focus?: DialogParts | null;
    readonly onUpdate: (value: Redacted.Redacted<string>) => M;
  },
) => {
  const { key, label, definition, error, disabled, focus = null, onUpdate } = options;
  const hint = options.hint ?? (definition === null ? undefined : recipeHint(definition));
  const placeholder =
    definition === null || definition.defaultValue === null ? undefined : definition.defaultValue;
  if (options.isSecret) {
    return PasswordField(h, {
      key,
      props: {
        label,
        value: Redacted.value(options.value),
        autocomplete: "new-password",
        subject: "secret",
        mono: true,
        hint,
        error,
        placeholder,
        disabled,
        autofocus: focus !== null,
      },
      onEmit: { Updated: ({ value }) => onUpdate(Redacted.make(value)) },
    });
  }
  const value = Redacted.value(options.value);
  const update = (next: string) => onUpdate(Redacted.make(next));
  if (definition?.type === "integer") {
    return UnitTextField(h, {
      key,
      label,
      hint,
      error,
      placeholder,
      mono: true,
      type: "number",
      value,
      disabled,
      onUpdate: update,
      ...(focus === null ? {} : { decorate: (input) => focus.initialFocus(input) }),
    });
  }
  if (definition?.type === "boolean" || definition?.type === "choice") {
    const choices = definition.type === "boolean" ? ["true", "false"] : (definition.options ?? []);
    return SelectField(h, {
      key,
      props: {
        labelLook: "plain",
        label,
        value,
        options: [
          ...(definition.required ? [] : [{ value: "", label: "Not set" }]),
          ...choices.map((choice) => ({ value: choice, label: choice })),
        ],
        disabled,
        ...(hint === undefined ? {} : { hint }),
        ...(placeholder === undefined ? {} : { placeholder }),
      },
      onEmit: { Picked: ({ value: next }) => update(next) },
    });
  }
  return UnitTextArea(h, {
    key,
    label,
    hint,
    error,
    placeholder,
    growing: true,
    value,
    disabled,
    onUpdate: update,
    ...(focus === null ? {} : { decorate: (area) => focus.initialFocus(area) }),
  });
};
