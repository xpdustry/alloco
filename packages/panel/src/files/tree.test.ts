import { describe, expect, it } from "vitest";

import { moveFor, rowsOf, type Child, type Listing } from "./tree.ts";

const listed = (...children: ReadonlyArray<Child>): Listing => ({ state: "listed", children });
const folder = (name: string): Child => ({ name, folder: true });
const file = (name: string): Child => ({ name, folder: false });

const HIDE_DOTS = { extra: [], keep: null, dotted: false };

describe("rowsOf", () => {
  it("adds no row under a folder still loading, so opening it shifts nothing", () => {
    const rows = rowsOf(["/data"], new Set(["/data"]), new Map([["/data", { state: "loading" }]]));
    expect(rows.map((row) => row.path)).toEqual(["/data"]);
    expect(rows[0]?.empty).toBeNull();
  });

  it("puts one failed row under a folder that could not be listed", () => {
    const rows = rowsOf(
      ["/data"],
      new Set(["/data"]),
      new Map([["/data", { state: "failed", reason: "Not allowed." }]]),
    );
    expect(rows.map((row) => [row.status, row.name, row.parent])).toEqual([
      ["entry", "/data", null],
      ["failed", "Not allowed.", "/data"],
    ]);
  });

  it("marks an empty folder 0 and one holding only dotfiles by how many it hides", () => {
    const rows = rowsOf(
      ["/data"],
      new Set(["/data", "/data/items", "/data/liquids", "/data/units"]),
      new Map([
        ["/data", listed(folder("items"), folder("liquids"), folder("units"))],
        ["/data/items", listed()],
        ["/data/liquids", listed(file(".gitkeep"), file(".keep"))],
        ["/data/units", listed(file("dagger.json"))],
      ]),
      HIDE_DOTS,
    );
    expect(rows.map((row) => [row.path, row.empty])).toEqual([
      ["/data", null],
      ["/data/items", 0],
      ["/data/liquids", 2],
      ["/data/units", null],
      ["/data/units/dagger.json", null],
    ]);
  });

  it("leaves closed and unlisted folders unmarked", () => {
    const rows = rowsOf(
      ["/data"],
      new Set(["/data"]),
      new Map([["/data", listed(folder("items"))]]),
    );
    expect(rows.map((row) => [row.path, row.empty])).toEqual([
      ["/data", null],
      ["/data/items", null],
    ]);
  });
});

describe("moveFor", () => {
  it("keeps focus on a loading folder on ArrowRight instead of moving to a sibling", () => {
    const open = new Set(["/data", "/data/items"]);
    const rows = rowsOf(
      ["/data"],
      open,
      new Map<string, Listing>([
        ["/data", listed(folder("items"), file("server.properties"))],
        ["/data/items", { state: "loading" }],
      ]),
    );
    expect(moveFor(rows, "/data/items", "ArrowRight", open)).toBeNull();
  });

  it("moves onto the failed row of a folder that could not be listed", () => {
    const open = new Set(["/data"]);
    const rows = rowsOf(["/data"], open, new Map([["/data", { state: "failed", reason: "No." }]]));
    expect(moveFor(rows, "/data", "ArrowRight", open)).toEqual({ kind: "focus", path: "/data\n" });
  });
});
