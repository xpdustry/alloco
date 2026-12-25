import { assert, describe, it } from "@effect/vitest";

import { diffLines, partsOf } from "./textLineDiff.ts";

const marks = { same: " ", removed: "-", added: "+" } as const;

const printed = (before: string, after: string) =>
  diffLines(before, after).map(({ kind, text }) => `${marks[kind]}${text}`);

describe("textLineDiff", () => {
  it("shows a changed line as removed and added", () => {
    assert.deepStrictEqual(printed("a\nb\nc\n", "a\nB\nc\n"), [" a", "-b", "+B", " c"]);
  });

  it("shows every line of a file that was empty as added", () => {
    assert.deepStrictEqual(printed("", "a\nb\n"), ["+a", "+b"]);
  });

  it("folds the lines far from a change", () => {
    const before = Array.from({ length: 20 }, (_, index) => `${index}`).join("\n");
    const parts = partsOf(diffLines(before, `${before}\nlast`));
    assert.deepStrictEqual(
      parts.map((part) => (part.kind === "folded" ? part.count : part.lines.length)),
      [17, 4],
    );
  });
});
