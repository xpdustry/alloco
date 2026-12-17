import { describe, expect, it } from "vitest";

import { COLOURS, GLYPH_BY_ID, lookOf, searchGlyphs, type Look } from "./look.ts";

describe("searchGlyphs", () => {
  it("matches ids and aliases", () => {
    expect(searchGlyphs("redis").map((each) => each.id)).toEqual(["layers"]);
    expect(searchGlyphs("  ")).toHaveLength(64);
    expect(searchGlyphs("docker").map((each) => each.id)).toContain("container");
    expect(Object.keys(GLYPH_BY_ID)).toHaveLength(64);
  });

  it("finds nothing for a word no icon knows", () => {
    expect(searchGlyphs("terraria")).toEqual([]);
  });

  it("ignores inherited Object.prototype property names in glyph lookups", () => {
    expect(GLYPH_BY_ID["__proto__"]).toBeUndefined();
    expect(GLYPH_BY_ID["constructor"]).toBeUndefined();
    expect(GLYPH_BY_ID["toString"]).toBeUndefined();
  });
});

describe("COLOURS", () => {
  it("starts with Neutral and leaves out orange and amber", () => {
    expect(new Set(COLOURS.map((each) => each.id)).size).toBe(COLOURS.length);
    expect(COLOURS[0]?.label).toBe("Neutral");
    expect(COLOURS).toHaveLength(16);
    expect(COLOURS.map((each) => each.id)).not.toContain("orange");
    expect(COLOURS.map((each) => each.id)).not.toContain("amber");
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
