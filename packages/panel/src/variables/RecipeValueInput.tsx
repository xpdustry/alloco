import type { ReactNode } from "react";

import { PasswordInput } from "../auth/PasswordInput.tsx";
import { checkLabelOf, type RecipeVariable } from "../projects/recipeFacts.ts";
import { Checkbox, Input, Select } from "../ui/Field.tsx";
import { exactLabel } from "../ui/options.ts";

/** Unticking stores `false`, or clears a variable without a default so a required one reads as unset. */
const untickedOf = (variable: RecipeVariable) => (variable.defaultValue === null ? "" : "false");

/** One input for a recipe variable's value, shaped by its type: checkbox, number, options or text. */
export function RecipeValueInput({
  variable,
  value,
  onChange,
  id,
  label,
  secret = variable.secret,
  invalid = false,
  disabled = false,
  autoFocus,
  "aria-describedby": describedBy,
}: {
  readonly variable: RecipeVariable;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly id?: string | undefined;
  /** The words beside a boolean's checkbox; its description, or its name, otherwise. */
  readonly label?: ReactNode;
  readonly secret?: boolean;
  readonly invalid?: boolean;
  readonly disabled?: boolean;
  /** Focused when its dialog opens (see `Dialog`'s `data-autofocus`). */
  readonly autoFocus?: boolean | undefined;
  readonly "aria-describedby"?: string | undefined;
}) {
  const described = { id, "aria-describedby": describedBy, "aria-invalid": invalid || undefined };
  const shared = {
    ...described,
    disabled: disabled || undefined,
    "data-autofocus": autoFocus === true || undefined,
  };
  const text = {
    ...shared,
    value,
    spellCheck: false,
    autoCapitalize: "off",
    autoCorrect: "off",
    placeholder: variable.defaultValue ?? "",
    onChange: (event: { readonly target: { readonly value: string } }) =>
      onChange(event.target.value),
  };
  switch (variable.type) {
    case "boolean":
      return (
        <Checkbox
          {...shared}
          className="items-start wrap-anywhere [&>[data-slot=checkbox]]:mt-0.5"
          label={label ?? checkLabelOf(variable)}
          checked={(value === "" ? variable.defaultValue : value) === "true"}
          onCheckedChange={(checked) => onChange(checked ? "true" : untickedOf(variable))}
        />
      );
    case "integer":
      return (
        <Input
          {...text}
          type="number"
          inputMode="numeric"
          step={1}
          min={variable.min}
          max={variable.max}
          className="font-mono"
        />
      );
    case "choice":
      return (
        <Select
          {...described}
          disabled={disabled}
          className="w-full min-w-0 font-mono"
          options={(variable.options ?? []).map((option) => ({
            value: option,
            label: exactLabel(option),
          }))}
          value={value === "" ? (variable.defaultValue ?? "") : value}
          placeholder="Choose an option"
          onValueChange={onChange}
        />
      );
    case "string":
      return secret ? (
        <PasswordInput
          {...text}
          autoComplete="new-password"
          toggleSubject={variable.key}
          className="font-mono"
          copyable
        />
      ) : (
        <Input {...text} autoComplete="off" className="font-mono" />
      );
  }
}
