import * as FastCheck from "fast-check";
import { describe, expect, it } from "vitest";

import { integerOf, valueProblem } from "./RecipeVariables.ts";
import { VALUE_CASES } from "./TestRecipeVariables.ts";

describe("RecipeVariables", () => {
  it.each(VALUE_CASES)("$variable.type $value", ({ variable, value, problem }) => {
    expect(valueProblem("V", variable, value)).toBe(problem);
  });

  it("reads back exactly the integers it writes, and nothing else", () => {
    FastCheck.assert(
      FastCheck.property(FastCheck.maxSafeInteger(), (value) => {
        expect(integerOf(String(value))).toBe(Object.is(value, -0) ? 0 : value);
      }),
    );
    FastCheck.assert(
      FastCheck.property(FastCheck.string(), (text) => {
        const value = integerOf(text);
        if (value !== undefined) expect(String(value)).toBe(text);
      }),
    );
  });
});
