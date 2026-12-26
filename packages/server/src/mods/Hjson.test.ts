import { assert, describe, it } from "@effect/vitest";

import { parse } from "./Hjson.ts";

describe("Hjson", () => {
  it("reads Mindustry metadata with comments, quoteless values and no root braces", () => {
    const text = `
      # A comment
      name: example-mod
      displayName: "Example [accent]Mod[]"
      version: 1.0 beta,
      author: Anuke # ends at the comment
      minGameVersion: 999 # requires v9
      // hidden: true
      /* hidden: true */
      java: true # a boolean
      dependencies: [ "a", b, c ]
      nested: { hidden: false, deep: { x: 1 } }
    `;
    assert.deepStrictEqual(parse(text), {
      name: "example-mod",
      displayName: "Example [accent]Mod[]",
      version: "1.0 beta",
      author: "Anuke",
      minGameVersion: "999",
      java: true,
      dependencies: ["a", "b", "c"],
      nested: { hidden: false, deep: { x: "1" } },
    });
  });

  it("reads JSON, multiline strings and escapes", () => {
    assert.deepStrictEqual(parse('{"name":"a\\u0041\\tb","hidden":true,"x":null}'), {
      name: "aA\tb",
      hidden: true,
      x: null,
    });
    assert.deepStrictEqual(parse("description:\n  '''\n  two\n  lines\n  '''"), {
      description: "two\nlines",
    });
    assert.deepStrictEqual(
      parse('description: "Beta.\\n\\nCampaign \\"WIP\\"."\nversion: "2.3.0"\n'),
      {
        description: 'Beta.\n\nCampaign "WIP".',
        version: "2.3.0",
      },
    );
    assert.deepStrictEqual(parse('description: "two\nlines"\nversion: 1.3'), {
      description: "two\nlines",
      version: "1.3",
    });
  });

  it("answers an empty object for empty metadata and undefined for broken text", () => {
    assert.deepStrictEqual(parse(""), {});
    assert.deepStrictEqual(parse("  # only a comment\n"), {});
    assert.strictEqual(parse("{ name: a"), undefined);
    assert.strictEqual(parse('name: "unterminated'), undefined);
    assert.strictEqual(parse("/* open"), undefined);
    assert.strictEqual(parse("{} trailing"), undefined);
  });
});
