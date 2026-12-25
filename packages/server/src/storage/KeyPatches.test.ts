import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import * as Patch from "./KeyPatchEngine.ts";
import * as Codec from "./patch/Codec.ts";

const set = (format: Codec.Format, text: string, entries: ReadonlyArray<Patch.PatchEntry>) =>
  Patch.patch(format, text, entries);

const value = (format: Codec.Format, text: string, key: string) =>
  Result.getOrElse(Patch.read(format, text, key), (reason) => `error: ${reason}`);

describe("storage/Patch properties", () => {
  const file = `#Minecraft server properties
# keep me
motd=A Minecraft Server
server-port = 25565
  white-list: false
long=one \\
  two

pvp=true
`;

  it("changes only the values, keeping comments, spacing and separators", () => {
    const out = set("properties", file, [
      { key: "server-port", value: 25_566 },
      { key: "white-list", value: true },
      { key: "long", value: "joined" },
      { key: "motd", value: " leading space and \\ backslash" },
    ]);
    assert.deepStrictEqual(out.warnings, []);
    assert.strictEqual(
      out.text,
      `#Minecraft server properties
# keep me
motd=\\ leading space and \\\\ backslash
server-port = 25566
  white-list: true
long=joined

pvp=true
`,
    );
  });

  it("appends a key the file lacks and reads continuations back joined", () => {
    const out = set("properties", "pvp=true", [{ key: "level seed", value: "abc" }]);
    assert.strictEqual(out.text, "pvp=true\nlevel\\ seed=abc\n");
    assert.strictEqual(value("properties", file, "long"), "one two");
    assert.isUndefined(Result.getOrThrow(Patch.read("properties", file, "missing")));
  });

  it("gives a key written alone a separator before its new value", () => {
    const out = set("properties", "# flags\nflag\nother=1\n", [{ key: "flag", value: "enabled" }]);
    assert.strictEqual(out.text, "# flags\nflag=enabled\nother=1\n");
    assert.strictEqual(value("properties", "flag\n", "flag"), "");
  });
});

describe("storage/Patch ini", () => {
  const file = `; global
name = alpha

[server]
port = 7777 ; game port
password=

[logs]
level=info
`;

  it("sets keys by [section].key, keeping inline comments", () => {
    const out = set("ini", file, [
      { key: "[server].port", value: 7778 },
      { key: "[server].maxPlayers", value: 16 },
      { key: "name", value: "beta" },
      { key: "[new].enabled", value: true },
    ]);
    assert.deepStrictEqual(out.warnings, []);
    assert.strictEqual(
      out.text,
      `; global
name = beta

[server]
port = 7778 ; game port
password=
maxPlayers = 16

[logs]
level=info

[new]
enabled = true
`,
    );
  });

  it("quotes values a comment or edge spaces would cut, and reads them back whole", () => {
    const out = set("ini", file, [
      { key: "[server].password", value: "hello ; world" },
      { key: "[server].port", value: "77 # 78" },
      { key: "[logs].level", value: "  padded  " },
      { key: "[logs].banner", value: "'quoted'" },
      { key: "[logs].plain", value: 'say "hi"' },
    ]);
    assert.deepStrictEqual(out.warnings, []);
    assert.strictEqual(
      out.text,
      `; global
name = alpha

[server]
port = "77 # 78" ; game port
password="hello ; world"

[logs]
level="  padded  "
banner = "'quoted'"
plain = say "hi"
`,
    );
    const again = set("ini", out.text, [{ key: "[server].password", value: "plain" }]);
    assert.include(again.text, 'password="plain"\n');
    assert.deepStrictEqual(set("ini", file, [{ key: "name", value: '"quoted"' }]).warnings, [
      { key: "name", reason: "INI values needing quotes cannot contain double quotes" },
    ]);
    assert.deepStrictEqual(set("ini", file, [{ key: "name", value: "a\nb" }]).warnings, [
      { key: "name", reason: "INI values cannot hold line breaks or control characters" },
    ]);
  });
});

describe("storage/Patch yaml", () => {
  const file = `# Paper configuration
settings:
  # how far players see
  view-distance: 10 # chunks
  motd: 'It''s up'
  nested:
    deep: "x"
  list:
    - a
    - b
other: plain
`;

  it("replaces nested scalars in place, keeping comments and quote style", () => {
    const out = set("yaml", file, [
      { key: "settings.view-distance", value: 12 },
      { key: "settings.motd", value: "Players' world" },
      { key: "settings.nested.deep", value: "y\nz" },
      { key: "other", value: "true" },
    ]);
    assert.deepStrictEqual(out.warnings, []);
    assert.strictEqual(
      out.text,
      `# Paper configuration
settings:
  # how far players see
  view-distance: 12 # chunks
  motd: 'Players'' world'
  nested:
    deep: "y\\nz"
  list:
    - a
    - b
other: "true"
`,
    );
  });

  it("leaves single quotes for double ones when the value holds a line break", () => {
    const out = set("yaml", file, [
      { key: "settings.motd", value: "line one\nline two\ttabbed" },
      { key: "other", value: "bell\u0007" },
    ]);
    assert.deepStrictEqual(out.warnings, []);
    assert.include(out.text, '  motd: "line one\\nline two\\ttabbed"\n');
    assert.include(out.text, 'other: "bell\\u0007"\n');
    assert.include(out.text, "  view-distance: 10 # chunks\n");
  });

  it("inserts missing keys at the mapping's own indent", () => {
    const out = set("yaml", file, [
      { key: "settings.nested.extra", value: false },
      { key: "settings.brand.new", value: "v" },
      { key: "top", value: 1 },
    ]);
    assert.deepStrictEqual(out.warnings, []);
    assert.include(out.text, '    deep: "x"\n    extra: false\n  list:');
    assert.include(out.text, "    - b\n  brand:\n    new: v\nother: plain\ntop: 1\n");
  });

  it("refuses to treat a mapping or a list as a scalar", () => {
    const out = set("yaml", file, [
      { key: "settings.list", value: "x" },
      { key: "settings", value: "x" },
      { key: "other.child", value: "x" },
    ]);
    assert.deepStrictEqual(out.warnings, [
      { key: "settings.list", reason: "settings.list is not a scalar" },
      { key: "settings", reason: "settings is not a scalar" },
      { key: "other.child", reason: "other is not a mapping" },
    ]);
    assert.strictEqual(out.text, file);
  });
});

describe("storage/Patch json", () => {
  const file = `{
    // server config
    "name": "lobby",
    "net": {
        "port": 7777,
        "tags": ["a", "b"]
    }
}
`;

  it("replaces scalars and inserts keys with the file's own indentation", () => {
    const out = set("json", file, [
      { key: "net.port", value: 7778 },
      { key: "name", value: 'say "hi"' },
      { key: "net.public", value: true },
      { key: "limits.players", value: 16 },
    ]);
    assert.deepStrictEqual(out.warnings, []);
    assert.strictEqual(
      out.text,
      `{
    // server config
    "name": "say \\"hi\\"",
    "net": {
        "port": 7778,
        "tags": ["a", "b"],
        "public": true
    },
    "limits": {
        "players": 16
    }
}
`,
    );
  });

  it("fills an empty object, keeps inline objects inline, refuses arrays", () => {
    assert.strictEqual(set("json", "{}", [{ key: "a", value: 1 }]).text, '{\n  "a": 1\n}');
    assert.strictEqual(
      set("json", '{"a": 1}', [{ key: "b", value: "x" }]).text,
      '{"a": 1, "b": "x"}',
    );
    assert.deepStrictEqual(set("json", file, [{ key: "net.tags", value: "x" }]).warnings, [
      { key: "net.tags", reason: "net.tags is not a scalar" },
    ]);
    assert.strictEqual(value("json", "[1]", "a"), "error: a: the document is not an object");
  });

  it("inserts with the file's tabs and line endings, opening nested empty objects", () => {
    const tabs = '{\r\n\t"a": {\r\n\t\t"b": 1\r\n\t}\r\n}\r\n';
    assert.strictEqual(
      set("json", tabs, [{ key: "a.c.d", value: "v" }]).text,
      '{\r\n\t"a": {\r\n\t\t"b": 1,\r\n\t\t"c": {\r\n\t\t\t"d": "v"\r\n\t\t}\r\n\t}\r\n}\r\n',
    );
    assert.strictEqual(
      set("json", '{\n  "a": {},\n  "z": 1\n}\n', [{ key: "a.b", value: "v" }]).text,
      '{\n  "a": {\n    "b": "v"\n  },\n  "z": 1\n}\n',
    );
  });
});
