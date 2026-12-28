import { Latch } from "@alloco/core/machines/TestMachines.ts";
import { assert, it } from "@effect/vitest";

import { dot } from "./ExportMachines.ts";

it("draws guarded moves and stays, and leaves impossible events out", () => {
  const graph = dot(Latch);
  assert.include(graph, '"Trying" -> "Waiting" [label="door.Shut [tried three times]"]');
  assert.include(graph, '"Trying" -> "Trying" [label="door.Shut"]');
  assert.include(graph, '"Trying" -> "Trying" [label="door.Unknown", style=dashed]');
  assert.include(graph, '"Opened" [shape=doublecircle');
  assert.notInclude(graph, '"Opened" ->');
});

it("draws the order of unsuccessful checks down to the fallback", () => {
  const graph = dot({ id: "Gate", rules: ["held", "start"] });
  assert.include(graph, 'r1 [label="1 held", shape=diamond]');
  assert.include(graph, 'r1 -> r2 [label="no match"]');
  assert.include(graph, 'r2 [label="2 start (fallback)", shape=box]');
  assert.notInclude(graph, "r2 ->");
});
