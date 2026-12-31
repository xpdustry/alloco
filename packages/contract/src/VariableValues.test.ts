import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { isReserved, unescape } from "./VariableValues.ts";

/** Strings dense in what the syntax is made of: dollars, braces, dots and names. */
const parts = Schema.Array(
  Schema.Literals(["$", "{", "}", "{{", "}}", "${{", ".", "a", "B_1", " ", "é"]),
).check(Schema.isMaxLength(24));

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

  it.prop(
    "refuses exactly the values holding ${{ unescaped",
    { drawn: Schema.Union([parts, Schema.String]) },
    ({ drawn }) => {
      const written = typeof drawn === "string" ? drawn : drawn.join("");
      const lone = /(^|[^$])\$\{\{/u.test(written);
      return isReserved(written) === lone && (unescape(written) === undefined) === lone;
    },
    { arbitrary: { runs: 2000, size: 24 } },
  );
});
