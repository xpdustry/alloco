import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";

import { definitions, tools } from "./Tools.ts";

describe("mcp/Tools", () => {
  it("names each tool once: Toolkit.make keeps one of a repeated name", () => {
    const names = Arr.map(definitions, (tool) => tool.name);
    assert.deepStrictEqual(
      Arr.filter(names, (name, at) => names.indexOf(name) !== at),
      [],
    );
    assert.strictEqual(Object.keys(tools.tools).length, names.length);
  });
});
