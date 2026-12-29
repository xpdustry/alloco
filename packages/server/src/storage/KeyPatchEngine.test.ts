import type { Runtime } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";

import * as Patch from "./KeyPatchEngine.ts";

interface Case {
  readonly does: string;
  readonly file: string;
  readonly set: Readonly<Record<string, Runtime.PatchScalar>>;
  readonly becomes: string;
}

/** A key that cannot be set leaves the file as it is, and says why. */
interface Refusal {
  readonly file: string;
  readonly set: Readonly<Record<string, Runtime.PatchScalar>>;
  readonly reasons: ReadonlyArray<string>;
}

const patch = (format: Runtime.PatchFormat, { file, set }: Pick<Case, "file" | "set">) =>
  Patch.patch(
    format,
    file,
    Object.entries(set).map(([key, value]) => ({ key, value })),
  );

const setsAll = (format: Runtime.PatchFormat) => (example: Case) => {
  const out = patch(format, example);
  assert.deepStrictEqual(out.warnings, []);
  assert.strictEqual(out.text, example.becomes);
};

const refusesAll = (format: Runtime.PatchFormat) => (example: Refusal) => {
  const out = patch(format, example);
  assert.strictEqual(out.text, example.file);
  assert.deepStrictEqual(
    out.warnings.map(({ reason }) => reason),
    example.reasons,
  );
};

describe("storage/KeyPatchEngine properties", () => {
  it.each<Case>([
    {
      does: "changes only values, keeping comments, spacing and separators",
      file: "# keep me\nmotd=A Minecraft Server\nserver-port = 25565\n  white-list: false\nlong=one \\\n  two\n\npvp=true\n",
      set: {
        "server-port": 25_566,
        "white-list": true,
        long: "joined",
        motd: " leading space and \\ backslash",
      },
      becomes:
        "# keep me\nmotd=\\ leading space and \\\\ backslash\nserver-port = 25566\n  white-list: true\nlong=joined\n\npvp=true\n",
    },
    {
      does: "adds a key it lacks, escaping its spaces",
      file: "pvp=true",
      set: { "level seed": "abc" },
      becomes: "pvp=true\nlevel\\ seed=abc\n",
    },
    {
      does: "gives a key written alone a separator",
      file: "# flags\nflag\nother=1\n",
      set: { flag: "enabled" },
      becomes: "# flags\nflag=enabled\nother=1\n",
    },
    {
      does: "adds a key after a line that a backslash continues",
      file: "a\\\n",
      set: { b: "v" },
      becomes: "a\\\n\nb=v\n",
    },
    {
      does: "reads what looks like a comment or a key in a continued value as the value",
      file: "a=x\\\r\n#hi\\\r\nb=keep\r\n",
      set: { b: "new" },
      becomes: "a=x\\\r\n#hi\\\r\nb=keep\r\nb=new\r\n",
    },
  ])("$does", setsAll("properties"));
});

describe("storage/KeyPatchEngine ini", () => {
  const file =
    "; global\nname = alpha\n\n[server]\nport = 7777 ; game port\npassword=\n\n[logs]\nlevel=info\n";

  it.each<Case>([
    {
      does: "sets keys by [section].key, keeping comments and adding sections",
      file,
      set: {
        "[server].port": 7778,
        "[server].maxPlayers": 16,
        name: "beta",
        "[new].enabled": true,
      },
      becomes:
        "; global\nname = beta\n\n[server]\nport = 7778 ; game port\npassword=\nmaxPlayers = 16\n\n[logs]\nlevel=info\n\n[new]\nenabled = true\n",
    },
    {
      does: "quotes values a comment or the edges would cut short",
      file,
      set: {
        "[server].password": "hello ; world",
        "[server].port": "77 # 78",
        "[logs].level": "  padded  ",
        "[logs].banner": "'quoted'",
        "[logs].plain": 'say "hi"',
      },
      becomes:
        '; global\nname = alpha\n\n[server]\nport = "77 # 78" ; game port\npassword="hello ; world"\n\n[logs]\nlevel="  padded  "\nbanner = "\'quoted\'"\nplain = say "hi"\n',
    },
    {
      does: "keeps the quotes a value had",
      file: 'a="x ; y" ; why\n',
      set: { a: "plain" },
      becomes: 'a="plain" ; why\n',
    },
  ])("$does", setsAll("ini"));

  it("refuses what INI readers disagree on", () => {
    refusesAll("ini")({
      file,
      set: { name: '"quoted"', "[server].port": "a\nb", "[server": 1 },
      reasons: [
        "INI values needing quotes cannot contain double quotes",
        "INI values cannot contain line breaks or control characters",
        "[server is not [section].key",
      ],
    });
  });
});

describe("storage/KeyPatchEngine yaml", () => {
  const file =
    "# Paper\nsettings:\n  # how far\n  view-distance: 10 # chunks\n  motd: 'It''s up'\n  nested:\n    deep: \"x\"\n  list:\n    - a\nother: plain\n";

  it.each<Case>([
    {
      does: "replaces nested scalars, keeping comments and quotes",
      file,
      set: {
        "settings.view-distance": 12,
        "settings.motd": "Players' world",
        "settings.nested.deep": "y\nz",
        other: "true",
      },
      becomes:
        "# Paper\nsettings:\n  # how far\n  view-distance: 12 # chunks\n  motd: 'Players'' world'\n  nested:\n    deep: \"y\\nz\"\n  list:\n    - a\nother: \"true\"\n",
    },
    {
      does: "adds keys at the indent of their mapping",
      file,
      set: { "settings.nested.extra": false, "settings.brand.new": "v", top: 1 },
      becomes:
        "# Paper\nsettings:\n  # how far\n  view-distance: 10 # chunks\n  motd: 'It''s up'\n  nested:\n    deep: \"x\"\n    extra: false\n  list:\n    - a\n  brand:\n    new: v\nother: plain\ntop: 1\n",
    },
    {
      does: "adds a key after a list at its parent's indent, and under an empty key",
      file: "a:\n- 1\nempty:\n",
      set: { b: "v", "empty.on": 1 },
      becomes: 'a:\n- 1\nempty:\n  "on": 1\nb: v\n',
    },
    {
      does: "quotes strings that YAML 1.1 or 1.2 would read as something else",
      file: "a: x\nb: x\nc: x\n",
      set: { a: "0o17", b: ".inf", c: "2026-01-01" },
      becomes: 'a: "0o17"\nb: ".inf"\nc: "2026-01-01"\n',
    },
    {
      does: "patches beside anchors that point at themselves",
      file: "a: &a\n  b: *a\nx: 1\n",
      set: { x: 2 },
      becomes: "a: &a\n  b: *a\nx: 2\n",
    },
  ])("$does", setsAll("yaml"));

  it.each<Refusal>([
    {
      file,
      set: { "settings.list": "x", settings: "x", "other.child": "x", "settings.list.a": 1 },
      reasons: [
        "settings.list is not a scalar",
        "settings is not a scalar",
        "other is not a mapping",
        "settings.list is not a mapping",
      ],
    },
    { file: "a: 1\n---\na: 2\n", set: { a: 3 }, reasons: ["the file has several YAML documents"] },
    {
      file: "a: &x 1\nb: *x\nc: {d: 1}\n",
      set: { a: 2, b: 2, "c.d": 2 },
      reasons: ["a is an anchor other keys may use", "b is not a scalar", "c is a flow mapping"],
    },
    { file: 'server: ""\n', set: { "server.port": 1 }, reasons: ["server is not a mapping"] },
    {
      file: "base: &b\n  port: 1\nother: *b\n",
      set: { "base.port": 2 },
      reasons: ["base is an anchor other keys may use"],
    },
    {
      file: `a: &a [${"x, ".repeat(10)}]\nb: &b [${"*a, ".repeat(10)}]\nc: [${"*b, ".repeat(10)}]\nd: 1\n`,
      set: { d: 2 },
      reasons: [
        "the file cannot be read: Excessive alias count indicates a resource exhaustion attack",
      ],
    },
  ])("refuses $reasons", refusesAll("yaml"));
});

describe("storage/KeyPatchEngine json", () => {
  const file =
    '{\n    // server config\n    "name": "lobby",\n    "net": {\n        "port": 7777,\n        "tags": ["a", "b"]\n    }\n}\n';

  it.each<Case>([
    {
      does: "replaces scalars and adds keys at the file's indent",
      file,
      set: { "net.port": 7778, name: 'say "hi"', "net.public": true, "limits.players": 16 },
      becomes:
        '{\n    // server config\n    "name": "say \\"hi\\"",\n    "net": {\n        "port": 7778,\n        "tags": ["a", "b"],\n        "public": true\n    },\n    "limits": {\n        "players": 16\n    }\n}\n',
    },
    {
      does: "keeps tabs and line endings",
      file: '{\r\n\t"a": {\r\n\t\t"b": 1\r\n\t}\r\n}\r\n',
      set: { "a.c.d": "v" },
      becomes:
        '{\r\n\t"a": {\r\n\t\t"b": 1,\r\n\t\t"c": {\r\n\t\t\t"d": "v"\r\n\t\t}\r\n\t}\r\n}\r\n',
    },
    {
      does: "fills an empty object, even with the name of an inherited property",
      file: "{}",
      set: { "constructor.enabled": true },
      becomes: '{\n  "constructor": {\n    "enabled": true\n  }\n}',
    },
    {
      does: "keeps comments in an empty object",
      file: "{\n  // first\n\n  // second\n}\n",
      set: { a: 1 },
      becomes: '{\n  "a": 1\n  // first\n\n  // second\n}\n',
    },
  ])("$does", setsAll("json"));

  it.each<Refusal>([
    {
      file,
      set: { "net.tags": "x", net: 1 },
      reasons: ["net.tags is not a scalar", "net is not a scalar"],
    },
    { file: "[1]", set: { a: 1 }, reasons: ["a: the document is not an object"] },
    { file: "{", set: { a: 1 }, reasons: ["the file is not valid JSON: CloseBraceExpected"] },
    {
      file: '{"a": 1, "a": 2}',
      set: { a: 3 },
      reasons: ["a cannot be set without breaking the file"],
    },
  ])("refuses $reasons", refusesAll("json"));
});
