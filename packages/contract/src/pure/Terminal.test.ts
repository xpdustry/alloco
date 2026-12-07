import { describe, expect, it } from "vitest";

import { keepStyles } from "./Terminal.ts";
import { HOSTILE_LINES, obeyable } from "./TestTerminal.ts";

describe("program output kept to its text and styles", () => {
  it.each(HOSTILE_LINES)("$name", ({ raw, kept }) => {
    expect(keepStyles(raw)).toBe(kept);
    expect(obeyable(keepStyles(raw))).toBe(false);
    // Kept output is kept as it is.
    expect(keepStyles(kept)).toBe(kept);
  });

  it("leaves nothing obeyable in any cut of the corpus, as a line split anywhere would be", () => {
    const all = HOSTILE_LINES.map((line) => line.raw).join("");
    for (let cut = 0; cut <= all.length; cut += 1) {
      expect(obeyable(keepStyles(all.slice(0, cut)))).toBe(false);
      expect(obeyable(keepStyles(all.slice(cut)))).toBe(false);
    }
  });
});
