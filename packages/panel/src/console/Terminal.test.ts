import { TestTerminal } from "@alloco/contract/pure";
import { describe, expect, it } from "vitest";

import { ansiSpans, stripAnsi } from "./ansi.ts";

/** Every class the painter may give: the 16 colours, backgrounds and text styles, nothing else. */
const STYLE_CLASS =
  /^(?:text-(?:zinc|red|green|yellow|blue|fuchsia|cyan)-\d{3}|text-white|bg-(?:zinc|red|green|yellow|blue|fuchsia|cyan)-\d{3}(?:\/\d{2})?|font-bold|opacity-60|italic|underline|line-through|invisible|\[text-decoration-line:underline_line-through\])$/u;

describe("hostile console output as the panel paints it", () => {
  it.each(TestTerminal.HOSTILE_LINES)("$name", ({ raw, kept }) => {
    const spans = ansiSpans(raw);
    // Only text shows, as the node keeps it: painting the raw line or the kept one is the same.
    expect(spans).toEqual(ansiSpans(kept));
    // oxlint-disable-next-line no-control-regex -- SGR sequences start with ESC by definition.
    expect(stripAnsi(raw)).toBe(kept.replaceAll(/\u001b\[[0-9;:]*m/gu, ""));
    for (const span of spans) {
      expect(TestTerminal.obeyable(span.text)).toBe(false);
      expect(span.text).not.toContain("\u001b");
      for (const name of span.className.split(" ").filter(Boolean)) {
        expect(name).toMatch(STYLE_CLASS);
      }
      expect(
        Object.keys(span.style ?? {}).every((key) => key === "color" || key === "backgroundColor"),
      ).toBe(true);
    }
  });
});
