import { assert, it } from "@effect/vitest";

import * as LogFiles from "./LogFiles.ts";

it("reads as many of a log's last lines as it is asked for", () => {
  const read = (tail?: number) => LogFiles.linesOf("one\ntwo\nthree", tail);
  assert.deepStrictEqual(read(), ["one\n", "two\n", "three"]);
  assert.deepStrictEqual(read(2), ["two\n", "three"]);
  assert.deepStrictEqual(read(0), []);
});
