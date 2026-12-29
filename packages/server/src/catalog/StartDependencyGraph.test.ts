import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";

import { type Edge, startRounds, wouldCreateCycle } from "./StartDependencyGraph.ts";

const chain: ReadonlyArray<Edge> = [
  ["web", "api"],
  ["api", "db"],
];
const looped: ReadonlyArray<Edge> = [...chain, ["db", "web"]];
const diamond: ReadonlyArray<Edge> = [
  ["top", "left"],
  ["top", "right"],
  ["left", "bottom"],
  ["right", "bottom"],
];

it.each<{
  readonly why: string;
  readonly edges: ReadonlyArray<Edge>;
  readonly unit: string;
  readonly after: ReadonlyArray<string>;
  readonly loop?: ReadonlyArray<string>;
}>([
  { why: "a longer chain", edges: chain, unit: "db", after: ["cache"] },
  { why: "two paths to one unit", edges: chain, unit: "worker", after: ["api", "db"] },
  { why: "itself", edges: chain, unit: "db", after: ["db"], loop: ["db", "db"] },
  {
    why: "a unit that waits for it",
    edges: chain,
    unit: "db",
    after: ["web"],
    loop: ["db", "web", "api", "db"],
  },
  { why: "nothing, in place of the edge that looped", edges: looped, unit: "db", after: [] },
  {
    why: "a loop its other edges close",
    edges: looped,
    unit: "api",
    after: ["db"],
    loop: ["api", "db", "web", "api"],
  },
  { why: "a diamond", edges: diamond, unit: "extra", after: ["top"] },
  {
    why: "the top of the diamond it ends",
    edges: diamond,
    unit: "bottom",
    after: ["top"],
    loop: ["bottom", "top", "left", "bottom"],
  },
])("starts after $why", ({ after, edges, loop, unit }) => {
  assert.deepStrictEqual(wouldCreateCycle(edges, unit, after), loop);
});

const unit = (name: string) => Ids.UnitId.make(`unt_01hzzzzzzzzzzzzzzzzzzzzzz${name}`);
const web = unit("w");
const api = unit("a");
const db = unit("d");
const cache = unit("c");

describe("startRounds", () => {
  it("layers an acyclic group so each round follows its dependencies", () => {
    const edges: ReadonlyArray<Edge> = [
      [web, api],
      [api, db],
      [web, cache],
    ];
    assert.deepStrictEqual(startRounds([web, api, db, cache], edges), [[db, cache], [api], [web]]);
  });

  it("starts a loop together once nothing else in it can go first", () => {
    const edges: ReadonlyArray<Edge> = [
      [web, api],
      [api, db],
      [db, api],
    ];
    assert.deepStrictEqual(startRounds([web, api, db, cache], edges), [[cache], [web, api, db]]);
  });
});
