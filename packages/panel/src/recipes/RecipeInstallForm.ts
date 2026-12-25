import { Permissions } from "@alloco/contract";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import type { Html } from "effect/ui/html";

import { PasswordField } from "../account/shared/PasswordField.ts";
import { SelectField } from "../ui/SelectField.ts";
import { UnitCheckbox, UnitTextField } from "../unit-sections/unitFormFields.ts";
import { type RecipeVariable, recipeValueProblem, variableCheckLabel } from "./recipeFacts.ts";

const SECRETS = Permissions.permissionOf("secrets.manage").label;

type InstallValue = Redacted.Redacted<string>;

const hintOf = ({ description, generated }: RecipeVariable, locked: boolean) => {
  const parts = [
    description,
    generated ? "Leave blank to generate a secret for this server." : "",
    locked
      ? generated
        ? `Entering your own value takes “${SECRETS}”, which you don't have here.`
        : `Setting this secret takes “${SECRETS}”, which you don't have here.`
      : "",
  ].filter(Str.isNonEmpty);
  return parts.length === 0 ? undefined : parts.join(" ");
};

/** The fields for a recipe's values, each shaped by its type. */
export const RecipeInstallForm = <M>(
  h: Html.H<M>,
  options: {
    readonly variables: ReadonlyArray<RecipeVariable>;
    readonly values: Readonly<Record<string, InstallValue>>;
    readonly disabled: boolean;
    readonly maySetSecrets: boolean;
    readonly onUpdate: (key: string, value: InstallValue) => M;
  },
) => {
  const FieldOf = (variable: RecipeVariable) => {
    const { key, defaultValue, options: choices, required, secret, type } = variable;
    const given = options.values[key];
    const value = given === undefined ? "" : Redacted.value(given);
    const blocked = secret && !options.maySetSecrets;
    const error = Str.isEmpty(value)
      ? null
      : blocked
        ? `Setting a secret takes “${SECRETS}”, which you don't have here.`
        : recipeValueProblem(variable, value);
    const update = (next: string) => options.onUpdate(key, Redacted.make(next));
    const hint = hintOf(variable, blocked);
    const disabled = options.disabled || (blocked && Str.isEmpty(value));
    if (type === "boolean") {
      return UnitCheckbox(h, {
        key,
        label: variableCheckLabel(variable),
        required,
        checked: (Str.isEmpty(value) ? defaultValue : value) === "true",
        disabled: options.disabled,
        onToggle: (next) => update(next ? "true" : defaultValue === null ? "" : "false"),
      });
    }
    if (type === "choice") {
      return SelectField(h, {
        key,
        props: {
          labelLook: "code",
          label: key,
          required,
          value: Str.isEmpty(value) ? (defaultValue ?? "") : value,
          options: (choices ?? []).map((choice) => ({ value: choice, label: choice })),
          placeholder: "Choose an option",
          disabled,
          ...(hint === undefined ? {} : { hint }),
        },
        onEmit: { Picked: ({ value: picked }) => update(picked) },
      });
    }
    if (secret) {
      return PasswordField(h, {
        key,
        props: {
          label: key,
          code: true,
          required,
          subject: key,
          copyable: true,
          autocomplete: "new-password",
          value,
          placeholder: defaultValue ?? undefined,
          hint,
          error,
          disabled,
        },
        onEmit: { Updated: ({ value: typed }) => update(typed) },
      });
    }
    return UnitTextField(h, {
      key,
      label: key,
      code: true,
      required,
      mono: true,
      ...(type === "integer"
        ? { type: "number" as const, min: variable.min, max: variable.max }
        : {}),
      value,
      placeholder: defaultValue ?? undefined,
      hint,
      error,
      disabled,
      onUpdate: update,
    });
  };
  return h.div.class("contents *:sm:col-span-3").children(
    h.h3.key("title").class("text-sm font-medium").children("Install values"),
    options.variables.map((variable) => h.div.key(variable.key).children(FieldOf(variable))),
  );
};
