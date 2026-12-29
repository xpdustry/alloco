import * as FastCheck from "fast-check";
import { describe, expect, it } from "vitest";

import { isReserved, unescape } from "./VariableValues.ts";

/** Strings dense in what the syntax is made of: dollars, braces, dots and names. */
const value = FastCheck.array(
  FastCheck.constantFrom("$", "{", "}", "{{", "}}", "${{", ".", "a", "B_1", " ", "é"),
  { maxLength: 24 },
).map((parts) => parts.join(""));

const anyValue = FastCheck.oneof(value, FastCheck.string());

describe("VariableValues", () => {
  it("reads each run of dollars before {{ as one fewer, and refuses a lone one", () => {
    expect(unescape("$${{a.B}}")).toBe("${{a.B}}");
    expect(unescape("$$$${{x}}")).toBe("$$${{x}}");
    expect(unescape("pg://u:$${{postgres.PASSWORD}}@db")).toBe("pg://u:${{postgres.PASSWORD}}@db");
    expect(unescape("${{a.B}}")).toBeUndefined();
    expect(unescape("${{")).toBeUndefined();
    expect(unescape("$${{ok}} then ${{not}}")).toBeUndefined();
    for (const untouched of [
      "",
      "plain",
      "$HOME",
      "${HOME}/data",
      "{{MOTD}}",
      "$$",
      "a$",
      "${ {",
    ]) {
      expect(unescape(untouched), untouched).toBe(untouched);
    }
  });

  it("refuses exactly the values holding ${{ unescaped", () => {
    FastCheck.assert(
      FastCheck.property(anyValue, (written) => {
        const lone = /(^|[^$])\$\{\{/u.test(written);
        return isReserved(written) === lone && (unescape(written) === undefined) === lone;
      }),
      { numRuns: 2000 },
    );
  });
});
