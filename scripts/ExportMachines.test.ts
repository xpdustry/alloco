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
