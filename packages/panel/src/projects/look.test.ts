import { describe, expect, it } from "vitest";

import { GLYPH_BY_ID, lookOf, searchGlyphs, type Look } from "./look.ts";

describe("searchGlyphs", () => {
  it("matches ids and aliases", () => {
    expect(searchGlyphs(" ReDiS ").map((each) => each.id)).toContain("layers");
    expect(searchGlyphs("no-such-glyph")).toEqual([]);
    expect(searchGlyphs("  ")).toHaveLength(Object.keys(GLYPH_BY_ID).length);
    expect(searchGlyphs("docker").map((each) => each.id)).toContain("container");
  });

  it("ignores inherited Object.prototype property names in glyph lookups", () => {
    expect(GLYPH_BY_ID["__proto__"]).toBeUndefined();
    expect(GLYPH_BY_ID["constructor"]).toBeUndefined();
    expect(GLYPH_BY_ID["toString"]).toBeUndefined();
  });
});

it("suggests project looks from whole words and keeps saved choices through renames", () => {
  const named = (name: string, look: Look | null = null) => lookOf({ id: "prj_1", name, look });
  const first = named("team-AUTH");
  expect(first.icon).toBe("key");
  expect(first.color).not.toBe("neutral");
  expect(named("mailbox")).toEqual({ icon: "folder", color: first.color });
  const chosen = { icon: "folder", color: "neutral" };
  expect(named("cloud", chosen)).toEqual(chosen);
});
