import { describe, expect, it } from "vitest";

import {
  describeCore,
  groupsOf,
  rowsOf,
  idsOf,
  labelled,
  legendOf,
  type NodeCores,
  offeredPins,
  pinsProblem,
  pinsText,
  tallyOf,
  togglePin,
} from "./coreMap.ts";

const unit = (name: string, running = true) =>
  ({
    kind: "unit",
    unitId: `unt_${name}`,
    name,
    projectId: "prj_1",
    projectName: "mc",
    running,
    cpuMillis: 1000,
  }) as const;
const hidden = { kind: "hidden", running: true } as const;

const map: NodeCores = {
  count: 4,
  siblings: [
    [0, 2],
    [1, 3],
  ],
  cores: [
    { core: 0, pinned: [unit("paper")], oversubscribed: false },
    { core: 1, pinned: [unit("paper"), unit("map")], oversubscribed: true },
    { core: 2, pinned: [hidden], oversubscribed: false },
    { core: 3, pinned: [], oversubscribed: false },
  ],
};

describe("cores/coreMap", () => {
  it("groups SMT siblings by physical core, and lone cores alone", () => {
    expect(groupsOf([0, 1, 2, 3], map.siblings)).toEqual([
      [0, 2],
      [1, 3],
    ]);
    expect(groupsOf([0, 1, 2], undefined)).toEqual([[0], [1], [2]]);
    expect(groupsOf([0, 1, 2], [[2, 0]])).toEqual([[0, 2], [1]]);
  });

  it("cuts the grid into rows of sixteen logical cores without splitting a physical one", () => {
    const pairs = Array.from({ length: 32 }, (_, i) => [i, i + 32]);
    const rows = rowsOf(pairs);
    expect(rows.length).toBe(4);
    expect(rows[0]?.flat()).toEqual([0, 32, 1, 33, 2, 34, 3, 35, 4, 36, 5, 37, 6, 38, 7, 39]);
    expect(rows[1]?.[0]).toEqual([8, 40]);
    const singles = Array.from({ length: 20 }, (_, i) => [i]);
    expect(rowsOf(singles).map((row) => row.length)).toEqual([16, 4]);
    expect(rowsOf(rows[0] ?? [], 8).map((half) => half.flat())).toEqual([
      [0, 32, 1, 33, 2, 34, 3, 35],
      [4, 36, 5, 37, 6, 38, 7, 39],
    ]);
    expect(rowsOf([])).toEqual([]);
  });

  it("draws only the cores the node offers when their IDs skip", () => {
    expect(groupsOf([0, 1, 3], map.siblings)).toEqual([[0], [1, 3]]);
    expect(groupsOf([0, 1, 3], undefined)).toEqual([[0], [1], [3]]);
    const gapped: NodeCores = {
      count: 2,
      cores: map.cores.filter((use) => use.core === 0 || use.core === 3),
    };
    expect(idsOf(gapped)).toEqual([0, 3]);
    expect(offeredPins(gapped, [0, 1, 3])).toEqual([0, 3]);
  });

  it("keeps every number up to 64 cores, then every eighth", () => {
    expect([labelled(64, 5), labelled(128, 5), labelled(128, 8)]).toEqual([true, false, true]);
  });

  it("gives each visible server one ink and its cores, never one to a hidden server", () => {
    const legend = legendOf(map);
    expect(legend.map((entry) => [entry.unit.name, entry.cores])).toEqual([
      ["paper", [0, 1]],
      ["map", [1]],
    ]);
    expect(new Set(legend.map((entry) => entry.ink)).size).toBe(2);
  });

  it("counts pinned, free and shared cores, and names the oversubscribed", () => {
    expect(tallyOf(map)).toEqual({
      pinned: 3,
      free: 1,
      shared: 1,
      oversubscribed: [1],
      hidden: true,
    });
    expect(describeCore(map.cores[1] ?? { core: 1, pinned: [], oversubscribed: false })).toBe(
      "Core 1, oversubscribed: mc/paper, mc/map",
    );
    expect(describeCore(map.cores[2] ?? { core: 2, pinned: [], oversubscribed: false })).toBe(
      "Core 2: another organisation's server",
    );
  });

  it("toggles a core in sorted order, and weighs a CPU limit against the pins", () => {
    expect(togglePin([0, 4], 2)).toEqual([0, 2, 4]);
    expect(togglePin([0, 2, 4], 2)).toEqual([0, 4]);
    expect(pinsProblem([0], 1000)).toBeNull();
    expect(pinsProblem([], 4000)).toBeNull();
    expect(pinsProblem([0], 2500)).toMatch(/at least 3 pinned cores. Pin 2 more/u);
    expect([pinsText(null), pinsText([0, 1, 2, 3, 8])]).toEqual(["Any core", "0-3, 8"]);
  });
});
