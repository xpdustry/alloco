import { describe, expect, it } from "vitest";

import { COLOURS, parseLooks, searchGlyphs } from "./look.ts";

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
    expect(searchGlyphs("  ").length).toBeGreaterThan(30);
  });

  it("finds nothing for a word no icon knows", () => {
    expect(searchGlyphs("terraria")).toEqual([]);
  });
});

describe("COLOURS", () => {
  it("starts with Neutral and leaves out orange and amber", () => {
    expect(COLOURS[0]?.label).toBe("Neutral");
    expect(COLOURS).toHaveLength(7);
    expect(COLOURS.map((each) => each.id)).not.toContain("orange");
    expect(COLOURS.map((each) => each.id)).not.toContain("amber");
  });
});
