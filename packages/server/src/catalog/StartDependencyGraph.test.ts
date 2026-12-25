import { assert, describe, it } from "@effect/vitest";

import { type Edge, wouldCreateCycle } from "./StartDependencyGraph.ts";

const chain: ReadonlyArray<Edge> = [
  ["web", "api"],
  ["api", "db"],
];

describe("catalog/Deps", () => {
  it("accepts an order that stays acyclic", () => {
    assert.isUndefined(wouldCreateCycle(chain, "db", ["cache"]));
    assert.isUndefined(wouldCreateCycle(chain, "worker", ["api", "db"]));
    assert.isUndefined(wouldCreateCycle([], "web", []));
  });

  it("refuses a unit starting after itself", () => {
    assert.deepStrictEqual(wouldCreateCycle(chain, "db", ["db"]), ["db", "db"]);
  });

  it("names the loop a new edge would close", () => {
    assert.deepStrictEqual(wouldCreateCycle(chain, "db", ["web"]), ["db", "web", "api", "db"]);
  });

  it("replaces the unit's own edges rather than adding to them", () => {
    const looped: ReadonlyArray<Edge> = [...chain, ["db", "web"]];
    assert.isUndefined(wouldCreateCycle(looped, "db", []));
    assert.deepStrictEqual(wouldCreateCycle(looped, "api", ["db"]), ["api", "db", "web", "api"]);
  });

  it("follows diamonds without revisiting", () => {
    const diamond: ReadonlyArray<Edge> = [
      ["top", "left"],
      ["top", "right"],
      ["left", "bottom"],
      ["right", "bottom"],
    ];
    assert.isUndefined(wouldCreateCycle(diamond, "extra", ["top"]));
    assert.deepStrictEqual(wouldCreateCycle(diamond, "bottom", ["top"]), [
      "bottom",
      "top",
      "left",
      "bottom",
    ]);
  });
});
