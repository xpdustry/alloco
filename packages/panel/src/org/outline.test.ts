import { describe, expect, it } from "vitest";

import {
  countIn,
  GROUP_IDS,
  inView,
  linesOf,
  settled,
  stateOf,
  ticked,
  unticked,
} from "./outline.ts";

const everything = () => true;

describe("the permission outline", () => {
  it("ticks what a permission includes, and unticks what needs it", () => {
    const held = ticked(new Set(), "files.write");
    expect([...held].toSorted()).toEqual(["files.read", "files.write"]);
    // Without reading files, editing them would do nothing: both go.
    expect([...unticked(held, "files.read")]).toEqual([]);
    expect([...unticked(held, "files.write")]).toEqual(["files.read"]);
  });

  it("hangs a permission under the one of its group it includes", () => {
    const lines = linesOf(["files"], everything, () => true, "");
    expect(lines.map((line) => [line.id, line.depth])).toEqual([
      ["files", 0],
      ["files.read", 1],
      ["files.write", 2],
    ]);
  });

  it("shows a folded group alone, and leaves out a group with nothing listed", () => {
    const lines = linesOf(
      GROUP_IDS,
      (id) => id.startsWith("power."),
      () => false,
      "",
    );
    expect(lines.map((line) => line.id)).toEqual(["power"]);
  });

  it("opens every group to a search, keeping what a match hangs under", () => {
    const lines = linesOf(GROUP_IDS, everything, () => false, "edit files");
    expect(lines.map((line) => line.id)).toEqual(["files", "files.read", "files.write"]);
    expect(linesOf(GROUP_IDS, everything, () => false, "databases").map((line) => line.id)).toEqual(
      ["network", "network.forward"],
    );
  });

  it("counts a group among what it lists, the floor on wherever anything else is held", () => {
    const held = new Set(["power.control"] as const);
    const count = countIn("power", held, everything);
    expect(count).toEqual({ held: 2, total: 3 });
    expect(stateOf(count)).toBe("some");
    expect(stateOf(countIn("power", held, (id) => id === "power.control"))).toBe("on");
    // Under a filter, among the rows it keeps.
    expect(countIn("power", held, everything, "restart")).toEqual({ held: 1, total: 1 });
    expect(inView("node", everything, "View accounts")).toEqual(["people.read"]);
  });

  it("keeps a floor permission only when nothing else on the place brings it", () => {
    expect([...settled(["power.read"])]).toEqual(["power.read"]);
    expect([...settled(["power.read", "network.read"])]).toEqual(["power.read"]);
    expect([...settled(["network.read", "console.read"])]).toEqual(["console.read"]);
    expect([...settled(["network.read"], true)]).toEqual([]);
    expect([...ticked(new Set(["power.read"]), "files.read")]).toEqual(["files.read"]);
    expect([...unticked(new Set(["power.read"]), "power.read")]).toEqual([]);
  });
});
