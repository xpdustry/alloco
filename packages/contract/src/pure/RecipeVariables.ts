/**
 * Typed recipe variable values, shared by the node and the panel. Values are plain environment
 * text: `boolean` is exactly `true` or `false`, `integer` a canonical base-10 safe integer within
 * `min`/`max`, `choice` exactly one of `options`. An empty value leaves an optional variable unset.
 * Compare a value and `options` in the same form (both stored, or both in `VariableValue`
 * escaping): the escaping is one-to-one, and no boolean or integer text contains `$`.
 */

export const TYPES = ["string", "boolean", "integer", "choice"] as const;
export type Type = (typeof TYPES)[number];

export interface Typed {
  readonly type: Type;
  readonly required: boolean;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly options?: ReadonlyArray<string> | undefined;
}

const CANONICAL_INTEGER = /^(?:0|-?[1-9][0-9]*)$/u;

/** Parses canonical base-10 integer text (`7`, `-3`, `0`; not `07`, `+7`, `-0` or `1e3`) within the safe range. */
export const integerOf = (text: string): number | undefined => {
  if (!CANONICAL_INTEGER.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
};

const rangeText = (min: number | undefined, max: number | undefined) => {
  if (min !== undefined && max !== undefined) return `between ${min} and ${max}`;
  return min === undefined ? `at most ${max}` : `at least ${min}`;
};

const integerProblem = (name: string, variable: Typed, value: string) => {
  const parsed = integerOf(value);
  if (parsed === undefined) return `${name} must be a whole number, such as 7 or -3`;
  const { min, max } = variable;
  const outside = (min !== undefined && parsed < min) || (max !== undefined && parsed > max);
  return outside ? `${name} must be ${rangeText(min, max)}` : undefined;
};

/** Says why `value` does not fit `variable`, or `undefined` when it does. */
export const valueProblem = (name: string, variable: Typed, value: string): string | undefined => {
  if (value === "") return variable.required ? `${name} is required` : undefined;
  switch (variable.type) {
    case "string":
      return undefined;
    case "boolean":
      return value === "true" || value === "false" ? undefined : `${name} must be true or false`;
    case "integer":
      return integerProblem(name, variable, value);
    case "choice":
      return (variable.options ?? []).includes(value)
        ? undefined
        : `${name} must be one of: ${(variable.options ?? []).join(", ")}`;
  }
};
