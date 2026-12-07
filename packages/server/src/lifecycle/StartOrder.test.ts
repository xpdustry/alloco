import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";

import type { Edge } from "#catalog/Deps.ts";

import { startRounds } from "./StartOrder.ts";

const unit = (name: string) => Ids.UnitId.make(`unt_01hzzzzzzzzzzzzzzzzzzzzzz${name}`);
const web = unit("w");
const api = unit("a");
const db = unit("d");
const cache = unit("c");
const outside = unit("e");

describe("lifecycle/StartOrder", () => {
  it("layers an acyclic group so each round follows its dependencies", () => {
    const edges: ReadonlyArray<Edge> = [
      [web, api],
      [api, db],
      [web, cache],
    ];
    assert.deepStrictEqual(startRounds([web, api, db, cache], edges), [[db, cache], [api], [web]]);
  });

  it("keeps the caller's order within a round, without duplicates", () => {
    assert.deepStrictEqual(startRounds([cache, db, cache, api], []), [[cache, db, api]]);
    assert.deepStrictEqual(startRounds([web, db, api], [[web, api]]), [[db, api], [web]]);
  });

  it("ignores dependencies outside the group", () => {
    assert.deepStrictEqual(
      startRounds(
        [web, api],
        [
          [web, outside],
          [api, outside],
        ],
      ),
      [[web, api]],
    );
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
