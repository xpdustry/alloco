import { assert, it } from "@effect/vitest";

import { errorLines } from "./operationWording.ts";

it.each([
  ["Out of space", "Out of space", []],
  ["The copy took too long\nStop the server.", "The copy took too long", ["Stop the server."]],
  [
    `The archive is damaged. ${"Take another. ".repeat(6)}`,
    "The archive is damaged.",
    ["Take another. ".repeat(6)],
  ],
  ["x".repeat(200), "This step failed", ["x".repeat(200)]],
])("puts what happened first in %j", (error, what, rest) => {
  assert.deepStrictEqual(errorLines(error), { what, rest });
});
