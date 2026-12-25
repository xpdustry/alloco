import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";

import { definitions, tools } from "./McpToolkit.ts";

describe("mcp/Tools", () => {
  it("names each tool once: Toolkit.make keeps one of a repeated name", () => {
    const names = Arr.map(definitions, (tool) => tool.name);
    assert.deepStrictEqual(
      Arr.filter(names, (name, at) => names.indexOf(name) !== at),
      [],
    );
    assert.strictEqual(Object.keys(tools.tools).length, names.length);
  });

  it("names what a tool needs by permission, never by the levels roles used to hold", () => {
    const LEVEL =
      /\b(?:console|power|data|config|configuration|network|access|node)[ -](?:read|write|full|none)\b/iu;
    assert.deepStrictEqual(
      Arr.filter(definitions, (tool) => LEVEL.test(tool.description ?? "")).map(
        (tool) => tool.name,
      ),
      [],
    );
    const exec = definitions.find((tool) => tool.name === "alloco_unit_exec");
    assert.include(exec?.description, "`console.exec`");
    for (const permission of ["console.send", "files.write", "settings.write"]) {
      assert.notInclude(exec?.description, `\`${permission}\``);
    }
  });
});
