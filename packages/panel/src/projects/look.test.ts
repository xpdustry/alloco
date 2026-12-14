import { describe, expect, it } from "vitest";

import { COLOURS, GLYPH_BY_ID, lookOf, parseLooks, searchGlyphs } from "./look.ts";

describe("parseLooks", () => {
  it("keeps well-formed looks and drops the rest", () => {
    const raw = JSON.stringify({
      prj_1: { icon: "gamepad", color: "violet" },
      prj_2: { icon: 3, color: "green" },
      prj_3: "folder",
    });
    expect([...parseLooks(raw)]).toEqual([["prj_1", { icon: "gamepad", color: "violet" }]]);
  });

  it("survives a value that is not JSON, or not an object", () => {
    expect(parseLooks("{nope").size).toBe(0);
    expect(parseLooks("[]").size).toBe(0);
    expect(parseLooks(null).size).toBe(0);
  });
});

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
  const saved = new Map<string, { icon: string; color: string }>();
  const first = lookOf(saved, "prj_1", "team-AUTH");
  expect(first.icon).toBe("key");
  expect(first.color).not.toBe("neutral");
  expect(lookOf(saved, "prj_1", "mailbox")).toEqual({ icon: "folder", color: first.color });
  const chosen = { icon: "folder", color: "neutral" };
  saved.set("prj_1", chosen);
  expect(lookOf(saved, "prj_1", "cloud")).toEqual(chosen);
});
