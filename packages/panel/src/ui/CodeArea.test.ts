import { describe, expect, it } from "vitest";

import { PLACEHOLDER_LINES, placeholderOf } from "./CodeArea.tsx";

describe("CodeArea", () => {
  it("draws only the first lines of a large file while the editor loads", () => {
    const text = Array.from({ length: 100_000 }, (_, index) => `line ${index + 1}`).join("\n");
    const shown = placeholderOf(text);
    expect(shown.lines).toBe(PLACEHOLDER_LINES);
    expect(shown.text.split("\n")).toHaveLength(PLACEHOLDER_LINES);
    expect(shown.text.endsWith(`line ${PLACEHOLDER_LINES}`)).toBe(true);
  });

  it("draws a short file whole, and a few characters of one huge line", () => {
    expect(placeholderOf("a\nb\n")).toEqual({ text: "a\nb\n", lines: 3 });
    const huge = placeholderOf("x".repeat(8 * 1024 * 1024));
    expect(huge.lines).toBe(1);
    expect(huge.text.length).toBeLessThanOrEqual(32 * 1024);
  });
});
