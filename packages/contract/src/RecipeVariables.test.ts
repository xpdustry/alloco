import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { integerOf, valueProblem, type Typed } from "./RecipeVariables.ts";

interface ValueCase {
  readonly variable: Typed;
  readonly value: string;
  readonly problem: string | undefined;
}

const text: Typed = { type: "string", required: false };
const needed: Typed = { type: "string", required: true };
const flag: Typed = { type: "boolean", required: false };
const eula: Typed = { type: "boolean", required: true };
const count: Typed = { type: "integer", required: false };
const slots: Typed = { type: "integer", required: false, min: 1, max: 100 };
const floor: Typed = { type: "integer", required: false, min: -5 };
const ceiling: Typed = { type: "integer", required: false, max: 5 };
const mode: Typed = {
  type: "choice",
  required: true,
  options: ["survival", "creative", "$${{x}}"],
};

const WHOLE = "V must be a whole number, such as 7 or -3";

const VALUE_CASES: ReadonlyArray<ValueCase> = [
  { variable: text, value: "", problem: undefined },
  { variable: text, value: " anything ${HOME} ", problem: undefined },
  { variable: needed, value: "", problem: "V is required" },
  { variable: needed, value: " ", problem: undefined },
  { variable: flag, value: "", problem: undefined },
  { variable: flag, value: "true", problem: undefined },
  { variable: flag, value: "false", problem: undefined },
  ...["True", "TRUE", "yes", "1", " true", "true ", "$${{x}}"].map((value) => ({
    variable: flag,
    value,
    problem: "V must be true or false",
  })),
  { variable: eula, value: "", problem: "V is required" },
  { variable: eula, value: "true", problem: undefined },
  { variable: eula, value: "false", problem: undefined },
  ...["7", "-3", "0", "9007199254740991", "-9007199254740991"].map((value) => ({
    variable: count,
    value,
    problem: undefined,
  })),
  { variable: count, value: "", problem: undefined },
  ...[
    "07",
    "+7",
    "-0",
    "1e3",
    "1.0",
    " 7",
    "7 ",
    "0x10",
    "١٢",
    "-",
    "9007199254740992",
    "-9007199254740992",
    "99999999999999999999",
  ].map((value) => ({ variable: count, value, problem: WHOLE })),
  { variable: slots, value: "1", problem: undefined },
  { variable: slots, value: "100", problem: undefined },
  { variable: slots, value: "0", problem: "V must be between 1 and 100" },
  { variable: slots, value: "101", problem: "V must be between 1 and 100" },
  { variable: floor, value: "-6", problem: "V must be at least -5" },
  { variable: floor, value: "-5", problem: undefined },
  { variable: ceiling, value: "6", problem: "V must be at most 5" },
  { variable: ceiling, value: "-600", problem: undefined },
  { variable: mode, value: "survival", problem: undefined },
  { variable: mode, value: "$${{x}}", problem: undefined },
  ...["Survival", " survival", "survival ", "adventure", "${{x}}"].map((value) => ({
    variable: mode,
    value,
    problem: "V must be one of: survival, creative, $${{x}}",
  })),
  { variable: mode, value: "", problem: "V is required" },
];

describe("RecipeVariables", () => {
  it.each(VALUE_CASES)("$variable.type $value", ({ variable, value, problem }) => {
    expect(valueProblem("V", variable, value)).toBe(problem);
  });

  const safe = { minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER };

  it.prop(
    "reads back exactly the integers it writes",
    { value: Schema.Int.check(Schema.isBetween(safe)) },
    ({ value }) => {
      expect(integerOf(String(value))).toBe(Object.is(value, -0) ? 0 : value);
    },
  );

  it.prop("reads nothing but the integers it writes", { text: Schema.String }, ({ text }) => {
    const value = integerOf(text);
    if (value !== undefined) expect(String(value)).toBe(text);
  });
});
