import { describe, expect, it } from "vitest";

import { placeholdersOf } from "./codeTemplates.ts";

const shown = (text: string) => placeholdersOf(text).map(({ from, to }) => text.slice(from, to));

describe("placeholdersOf", () => {
  it("finds each name, spaces around it included", () => {
    expect(placeholdersOf("a={{A}}{{ B_2 }}")).toEqual([
      { name: "A", from: 2, to: 7 },
      { name: "B_2", from: 7, to: 16 },
    ]);
  });

  it.each([
    [String.raw`\{{A}}`, []],
    [String.raw`\\{{A}}`, ["{{A}}"]],
    [String.raw`\\\{{A}}`, []],
    [String.raw`\\\\{{A}}`, ["{{A}}"]],
    [String.raw`\{{A}}{{B}}`, ["{{B}}"]],
    // The escape takes two braces: the next two open a name.
    [String.raw`\{{{{A}}`, ["{{A}}"]],
    // A backslash anywhere else is plain text.
    [String.raw`C:\dir\ {{A}} \{B}`, ["{{A}}"]],
  ])("reads the backslashes right before the braces: %s", (text, expected) => {
    expect(shown(text)).toEqual(expected);
  });

  it.each(["{{{{A}}", "{{{A}}", "{{a.b}}", "{{ A | upper }}", "{{A", "{A}", "{{}}"])(
    "leaves what the node refuses or keeps alone: %s",
    (text) => {
      expect(shown(text)).toEqual([]);
    },
  );
});
