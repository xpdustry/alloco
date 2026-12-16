import * as NodeFS from "node:fs";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
  argsOf,
  changesOf,
  draftOf,
  edited,
  fitsAt,
  getIn,
  headerOf,
  isLineCommand,
  isRefusal,
  keptOf,
  lineOf,
  mapAt,
  move,
  push,
  remove,
  rename,
  set,
  yamlOf,
  type Draft,
  type Json,
  type Op,
} from "./draft.ts";
import {
  declaredPortsOf,
  listEdit,
  readinessTimeoutOf,
  setPortNumber,
  setReadinessTimeout,
  setReadinessType,
} from "./parts.ts";
import { hintAt, isKnown } from "./schema.ts";
import { plainProblem } from "./words.ts";

const repo = new URL("../../../../", import.meta.url);
const folders = ["recipes/", "packages/server/src/recipe-format/shipped/"];
const filesIn = (folder: string) =>
  NodeFS.readdirSync(new URL(folder, repo))
    .filter((name) => name.endsWith(".yaml"))
    .map((name) => `${folder}${name}`);
const shipped = filesIn("recipes/");
const files = folders.flatMap(filesIn);
const read = (file: string) => NodeFS.readFileSync(new URL(file, repo), "utf8");
const paper = read("recipes/paper.yaml");
const mindustry = read("recipes/mindustry.yaml");

const edit = (draft: Draft, ops: ReadonlyArray<Op>) => {
  const next = edited(draft, ops);
  if (isRefusal(next)) throw new Error(`Refused: ${next.refused}`);
  return next;
};
const editText = (text: string, ops: ReadonlyArray<Op>) => edit(draftOf(text), ops).text;
/** The text, read back as YAML, holds exactly `value`, keys in the same order. */
const expectReads = (text: string, value: Json) =>
  expect(JSON.stringify(parse(text))).toBe(JSON.stringify(value));

/** Leaf paths of a value: where the form shows a field. */
const leavesOf = (
  value: Json,
  path: ReadonlyArray<string | number> = [],
): ReadonlyArray<ReadonlyArray<string | number>> =>
  Array.isArray(value)
    ? value.flatMap((item, index) => leavesOf(item, [...path, index]))
    : typeof value === "object" && value !== null
      ? Object.entries(value).flatMap(([key, item]) => leavesOf(item, [...path, key]))
      : [path];

describe("every recipe alloco ships", () => {
  it("is found", () => {
    expect(shipped.length).toBeGreaterThanOrEqual(9);
  });

  it.each(shipped)("%s is written exactly as a form edit writes it", (file) => {
    const text = read(file);
    expect(yamlOf(draftOf(text).root, headerOf(text))).toBe(text);
  });

  it.each(files)("%s changes one line for one edit", (file) => {
    const text = read(file);
    const draft = draftOf(text);
    const next = edit(draft, [set(["runtime", "stopGraceSeconds"], 42)]);
    expectReads(next.text, next.root);
    expect(next.root).toEqual({
      ...draft.root,
      runtime: { ...mapAt(draft.root, ["runtime"]), stopGraceSeconds: 42 },
    });
    if (!shipped.includes(file)) return;
    const before = text.split("\n");
    const after = next.text.split("\n");
    expect(after.filter((line, index) => line !== before[index])).toEqual([
      "  stopGraceSeconds: 42",
    ]);
  });

  it.each(files)("%s has no hint against a field it holds", (file) => {
    const { root } = draftOf(read(file));
    const hinted = leavesOf(root).flatMap((path) => {
      const hint = hintAt(root, path);
      return hint === null ? [] : [{ path, hint }];
    });
    expect(hinted).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Writing values

/** Strings YAML would read as something else, or only keep in some styles. */
const AWKWARD: ReadonlyArray<string> = [
  "",
  " ",
  "1",
  "007",
  "1e3",
  "0x10",
  ".inf",
  "-.5",
  "true",
  "TRUE",
  "yes",
  "no",
  "null",
  "~",
  "NULL",
  "- x",
  "a: b",
  "a #b",
  "#x",
  "{{ALLOCO_PORT}}",
  "[x]",
  "it's",
  'say "hi"',
  "back\\slash",
  "tab\there",
  "ünïcode ✓",
  "trailing ",
  " leading",
  "x\n",
  "x\n\n\n",
  "\nx",
  "  indented\nx\n",
  "line  \nnext \n",
  "end\n ",
  "crlf\r\nline",
  "#!/bin/sh\nexec java -jar server.jar\n",
  "echo $HOME | tr a-z A-Z\n\t\tif [ -d x ]; then :; fi\n",
  "| not a block\n> nor this\n",
  "---\n...\n",
];

describe("a form edit", () => {
  it("writes every awkward string so it reads back the same, as a value and as a key", () => {
    const value = {
      scalars: Object.fromEntries(AWKWARD.map((text, index) => [`s${index}`, text])),
      list: AWKWARD,
      keys: Object.fromEntries(AWKWARD.map((text, index) => [text, index])),
      numbers: [0, -1, 1.5, Number.MAX_SAFE_INTEGER, -0.25, 1e-7],
      flags: [true, false, null],
      empty: { map: {}, list: [] },
    };
    const text = yamlOf(value);
    expectReads(text, value);
    expect(draftOf(text).yamlOnly).toBeNull();
  });

  it("writes the whole file in one style, the comment at the top kept and others dropped", () => {
    const text = `# About this recipe.
#
#   Indented in the comment.

slug: x   # gone
runtime: {image: a,   user: {uid: 1, gid: 1}}
# gone too
install:
  - name: Get
    shell:
      script: "echo one\\necho two\\n"
`;
    const next = editText(text, [set(["runtime", "image"], "b")]);
    expect(next).toBe(`# About this recipe.
#
#   Indented in the comment.
slug: x
runtime:
  image: b
  user: { uid: 1, gid: 1 }
install:
  - name: Get
    shell:
      script: |
        echo one
        echo two
`);
  });

  it("applies each op to the value", () => {
    const text = "a: 1\nlist: [x, y, z]\nvariables:\n  A: { secret: true }\n";
    expect(draftOf(editText(text, [set(["b", "c"], 2)])).root).toEqual({
      a: 1,
      list: ["x", "y", "z"],
      variables: { A: { secret: true } },
      b: { c: 2 },
    });
    expect(draftOf(editText(text, [remove(["list", 1])])).root["list"]).toEqual(["x", "z"]);
    expect(draftOf(editText(text, [push(["list"], "w")])).root["list"]).toEqual([
      "x",
      "y",
      "z",
      "w",
    ]);
    expect(draftOf(editText(text, [push(["new"], "w")])).root["new"]).toEqual(["w"]);
    expect(draftOf(editText(text, [move(["list"], 0, 1)])).root["list"]).toEqual(["y", "x", "z"]);
    // A rename keeps the key's place.
    expect(Object.keys(draftOf(editText(text, [rename([], "a", "first")])).root)).toEqual([
      "first",
      "list",
      "variables",
    ]);
    // A removal drops maps it empties, but never a variable.
    expect(draftOf(editText("a:\n  b:\n    c: 1\nd: 2\n", [remove(["a", "b", "c"])])).root).toEqual(
      { d: 2 },
    );
    expect(
      draftOf(editText(text, [remove(["variables", "A", "secret"])])).root["variables"],
    ).toEqual({ A: {} });
    expect(draftOf(editText("a:\n  b: 1\n", [remove(["a", "b"], true)])).root).toEqual({ a: {} });
  });

  it("quotes a variable's name YAML would read as something else", () => {
    const renamed = (to: string) =>
      editText("variables:\n  A: {}\n", [rename(["variables"], "A", to)]);
    expect(renamed("NULL")).toBe('variables:\n  "NULL": {}\n');
    expect(renamed("TRUE")).toBe('variables:\n  "TRUE": {}\n');
    expect(renamed("1")).toBe('variables:\n  "1": {}\n');
    expect(draftOf(renamed("TRUE")).yamlOnly).toBeNull();
  });

  it("gives back the same draft for no-op edits, and refuses edits that do not fit", () => {
    const draft = draftOf("name: x # kept\nruntime: 5\nlist: [a]\nports: {}\n");
    expect(edit(draft, [set(["name"], "x")])).toBe(draft);
    expect(edit(draft, [remove(["missing"])])).toBe(draft);
    expect(isRefusal(edited(draft, [set(["runtime", "image"], "a")]))).toBe(true);
    expect(isRefusal(edited(draft, [move(["list"], 0, 1)]))).toBe(true);
    expect(isRefusal(edited(draft, [rename([], "name", "list")]))).toBe(true);
    expect(isRefusal(edited(draft, [push(["ports"], { name: "http" })]))).toBe(true);
    // All or nothing: one op that does not fit refuses the whole edit.
    expect(isRefusal(edited(draft, [set(["name"], "y"), push(["runtime"], 1)]))).toBe(true);
  });

  it("writes into a half-written map", () => {
    expect(editText("name: x\nruntime:\nkind: app", [set(["runtime", "image"], "a")])).toBe(
      "name: x\nruntime: { image: a }\nkind: app\n",
    );
  });

  it("knows when a field's parts hold something else", () => {
    const { root } = draftOf("runtime: 5\nports: [{ name: a }]\n");
    expect(fitsAt(root, ["runtime", "image"])).toBe(false);
    expect(fitsAt(root, ["runtime", "user", "uid"])).toBe(false);
    expect(fitsAt(root, ["ports", 0, "name"])).toBe(true);
    expect(fitsAt(root, ["volumes", 0, "name"])).toBe(true);
  });

  it("keeps CRLF in a file written with them, and writes LF otherwise", () => {
    const crlf = "# top\r\nname: x\r\nscript: |\r\n  a\r\n  b\r\n";
    const next = editText(crlf, [set(["name"], "y")]);
    expect(next).toBe("# top\r\nname: y\r\nscript: |\r\n  a\r\n  b\r\n");
    expect(editText("name: x\r\nkind: app\n", [set(["name"], "y")])).toBe("name: y\nkind: app\n");
  });

  it("writes short lists and maps of one-line values on one line", () => {
    const text = yamlOf({
      cmd: ["java", "-jar", "server.jar"],
      long: [
        "/data/server/TerrariaServer.bin.x86_64",
        "-config",
        "/config/serverconfig.txt",
        "-ip",
      ],
      user: { uid: 1000, gid: 1000 },
      nested: [{ name: "a", list: ["x"] }],
      lines: ["one\ntwo\n"],
    });
    expect(text).toBe(`cmd: [ java, -jar, server.jar ]
long:
  - /data/server/TerrariaServer.bin.x86_64
  - -config
  - /config/serverconfig.txt
  - -ip
user: { uid: 1000, gid: 1000 }
nested:
  - name: a
    list: [ x ]
lines:
  - |
    one
    two
`);
  });
});

/** A small seeded generator, so a failing string is the same on every run. */
const randomOf = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};
/** Characters YAML treats specially somewhere: spaces, breaks, indicators, quotes, escapes. */
const CHARS = [" ", " ", "\t", "\n", "\n", "\r", "a", "b", "#", ":", "-", "?", "'", '"', "\\", "|"];
const MORE = [
  ">",
  "%",
  "&",
  "*",
  "!",
  "[",
  "{",
  ",",
  "\u0085",
  "\u2028",
  "\u00a0",
  "\ufeff",
  "\u0007",
  "é",
];

describe("writing strings", () => {
  it("writes any generated string so it reads back the same, as a value, an item and a key", () => {
    const random = randomOf(42);
    const pick = (from: ReadonlyArray<string>) => from[Math.floor(random() * from.length)] ?? "";
    const stringOf = () =>
      Array.from({ length: Math.floor(random() * 9) }, () =>
        random() < 0.85 ? pick(CHARS) : pick(MORE),
      ).join("");
    for (let batch = 0; batch < 10; batch += 1) {
      const strings = Array.from({ length: 200 }, stringOf);
      const value = {
        values: Object.fromEntries(strings.map((text, index) => [`s${index}`, text])),
        items: strings,
        keys: Object.fromEntries(strings.map((text, index) => [text, index])),
        nested: strings.map((text) => ({ list: [text], map: { v: text } })),
      };
      const text = yamlOf(value);
      const draft = draftOf(text);
      expect(draft.parseProblem).toBeNull();
      expect(draft.yamlOnly).toBeNull();
      expectReads(text, value);
    }
  });

  it.each([" \n", "  \n\t\n", "\n \n", "a\n \n", " \n a", "\t\n", " "])(
    "keeps %j through an edit of another field",
    (text) => {
      const draft = draftOf(yamlOf({ name: "x", variables: { V: { default: text } } }));
      const next = edit(draft, [set(["name"], "y")]);
      expect(getIn(next.root, ["variables", "V", "default"])).toBe(text);
      expectReads(next.text, next.root);
    },
  );
});

describe("an edit the form cannot write", () => {
  it("is refused when the written YAML would hold more tokens than the server reads", () => {
    const args = Array.from({ length: 6000 }, () => "a");
    const text = `runtime:\n  cmd: [${args.join(",")}]\n`;
    const draft = draftOf(text);
    expect(draft.yamlOnly).toBeNull();
    const next = edited(draft, [set(["name"], "x")]);
    expect(isRefusal(next) ? next.refused : null).toContain("YAML editor");
  });

  it("is refused when the written YAML would be larger than the server takes", () => {
    const text = `description: "${"\\x01".repeat(60_000)}"\n`;
    expect(text.length).toBeLessThan(262_144);
    const next = edited(draftOf(text), [set(["name"], "x")]);
    expect(isRefusal(next) ? next.refused : null).toContain("YAML editor");
  });
});

describe("the comment at the top", () => {
  it.each([
    ["a byte order mark", "\ufeff# top\nname: x\n"],
    ["a version directive", "%YAML 1.2\n---\n# top\nname: x\n"],
    ["a comment before the directive", "# top\n%YAML 1.2\n---\nname: x\n"],
    ["a document start", "# top\n---\nname: x\n"],
    ["a document start with trailing spaces", "---   \n# top\nname: x\n"],
    ["a document start with a comment", "# top\n--- # gone\nname: x\n"],
    [
      "a directive between comments",
      "# top\n%YAML 1.2\n---\n\n# more\nname: x\n",
      "# top\n\n# more",
    ],
  ])("is kept after %s, which goes", (_, text, header = "# top") => {
    expect(headerOf(text)).toBe(header);
    expect(editText(text, [set(["name"], "y")])).toBe(`${header}\nname: y\n`);
  });
});

describe("numbers and edits that change nothing", () => {
  it("tells -0 from 0", () => {
    const draft = draftOf("a: 0\n");
    expect(edit(draft, [set(["a"], -0)]).text).toBe("a: -0\n");
    expect(changesOf({ a: 0 }, { a: -0 })).toHaveLength(1);
  });

  it("leaves an empty map alone when the key it removes is not there", () => {
    const draft = draftOf("name: x\nlimits: {}\n");
    expect(edit(draft, [remove(["limits", "pidsLimit"])])).toBe(draft);
  });
});

describe("the YAML only", () => {
  it.each([
    ["aliases", "slug: &id paper\nname: *id\n", "aliases"],
    ["an anchor", "runtime: &r { image: a }\n", "aliases"],
    ["a merge key", "base: { a: 1 }\nrecipe:\n  <<: { a: 2 }\n", "merge keys"],
    ["a bare true key", "variables:\n  TRUE: {}\n", "not plain text"],
    ["a bare null key", "variables:\n  null: {}\n", "not plain text"],
    ["a bare ~ key", "variables:\n  ~: {}\n", "not plain text"],
    ["a number key", "ports:\n  - 1: x\n", "not plain text"],
    ["a list as a key", "? [a, b]\n: x\n", "not plain text"],
    ["a list at the top", "- a\n- b\n", "written as keys"],
    ["a text at the top", "just text\n", "written as keys"],
    ["null at the top", "null\n", "written as keys"],
    ["~ at the top", "~\n", "written as keys"],
    ["a timestamp tag", "built: !!timestamp 2001-12-14\n", "tags"],
    ["a string tag", "name: !!str 1\n", "tags"],
    ["a local tag", "name: !thing x\n", "tags"],
    ["an ordered map", "o: !!omap [a: 1]\n", "tags"],
    ["a set", "s: !!set { a, b }\n", "tags"],
    ["binary", "b: !!binary aGk=\n", "tags"],
    ["a YAML 1.1 date", "%YAML 1.1\n---\nbuilt: 2001-12-14\n", "only YAML"],
    ["an integer too large to keep", "big: 9007199254740993\n", "only YAML"],
    ["infinity", "n: .inf\n", "only YAML"],
    ["not a number", "n: .nan\n", "only YAML"],
  ])("keeps a recipe with %s", (_, text, reason) => {
    const draft = draftOf(text);
    expect(draft.parseProblem).toBeNull();
    expect(draft.yamlOnly).toContain(reason);
    // The review still reads it as plain values.
    expect(JSON.parse(JSON.stringify(draft.root))).toEqual(draft.root);
    expect(edit(draft, [set(["name"], "Next")])).toBe(draft);
  });

  it("keeps a recipe with cyclic aliases without crashing", () => {
    for (const text of ["a: &a [*a]\n", "a: &a {b: *a}\n"]) {
      const draft = draftOf(text);
      expect(draft.parseProblem).toBeNull();
      expect(draft.yamlOnly).toContain("aliases");
      expect(draft.root).toEqual({});
    }
  });

  it("keeps a recipe whose aliases expand too far", () => {
    const text = `a: &a [x, x, x, x, x, x, x, x, x, x]
b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]
c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]
d: [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]
`;
    const draft = draftOf(text);
    expect(draft.yamlOnly).toContain("aliases");
    expect(draft.root).toEqual({});
  });

  it("leaves a quoted key, and an empty file, to the form", () => {
    expect(draftOf('variables:\n  "true": {}\n  "1": {}\n').yamlOnly).toBeNull();
    expect(draftOf("").yamlOnly).toBeNull();
    expect(editText("# only a comment\n", [set(["slug"], "x")])).toBe(
      "# only a comment\nslug: x\n",
    );
  });
});

describe("a list typed as text", () => {
  it("writes the whole list, and takes an emptied one out", () => {
    expect(listEdit(["o"], ["a"], ["a", "b"])).toEqual([set(["o"], ["a", "b"])]);
    expect(listEdit(["o"], ["a"], [])).toEqual([remove(["o"])]);
    expect(listEdit(["o"], [], [])).toEqual([]);
  });
});

describe("a command", () => {
  it("gives back the same arguments from its line", () => {
    const cases: ReadonlyArray<ReadonlyArray<string>> = [
      ["sh", "-c", 'echo "hi there"'],
      ["java", "-jar", "a b.jar", ""],
      ["printf", "%s\\n", "it's", "\\", '"', "$HOME"],
      ["tab\there", "ünïcode", "-Dx=y,z"],
    ];
    for (const args of cases) expect(argsOf(lineOf(args))).toEqual(args);
    // Typing after the line keeps every argument there.
    const line = lineOf(["sh", "-c", 'echo "hi there"']);
    expect(argsOf(`${line} -v`)).toEqual(["sh", "-c", 'echo "hi there"', "-v"]);
    expect(isLineCommand(["sh", "-c", "two\nlines"])).toBe(false);
  });
});

describe("ready when", () => {
  const ports = `ports:
  - { name: web, containerPort: 80 }
  - { name: alt, containerPort: 8080 }
`;

  it("switches its check in place, keeping shared settings, unknown keys and the port", () => {
    const text = `${ports}readiness:
  type: tcp
  port: 8080
  intervalSeconds: 30
  probeTimeoutSeconds: 8
  mystery: kept
`;
    const draft = draftOf(text);
    const http = edit(draft, setReadinessType(draft.root, "http"));
    expect(http.root["readiness"]).toEqual({
      type: "http",
      port: 8080,
      intervalSeconds: 30,
      probeTimeoutSeconds: 8,
      mystery: "kept",
      path: "/",
    });
    expect(http.text).toContain("readiness:\n  type: http\n  port: 8080\n");
    const console = edit(http, setReadinessType(http.root, "console"));
    expect(console.root["readiness"]).toEqual({ type: "console", mystery: "kept", doneLine: "" });
  });

  it("writes the old console line in the typed form only when the check changes", () => {
    const draft = draftOf(paper);
    expect(edit(draft, setReadinessType(draft.root, "tcp")).root["readiness"]).toEqual({
      type: "tcp",
      timeoutSeconds: 300,
      port: 25_565,
    });
  });

  it("keeps a legacy wait in milliseconds, showing what was typed there", () => {
    const draft = draftOf(paper);
    const typed = edit(draft, setReadinessTimeout(draft.root, "abc"));
    expect(typed.root["readiness"]).toMatchObject({ timeoutMs: "abc" });
    expect(readinessTimeoutOf(typed.root)).toBe("abc");
    expect(hintAt(typed.root, ["readiness", "timeoutMs"])).toBe("Use a whole number.");
    const cleared = edit(typed, setReadinessTimeout(typed.root, ""));
    expect(cleared.root["readiness"]).toEqual({ doneLine: ")! For help, type" });
  });

  it("offers and follows TCP ports only, one per number", () => {
    expect(declaredPortsOf(draftOf(mindustry).root, true)).toEqual([
      { name: "game", number: 6567, protocol: "tcp" },
    ]);
    const text = `ports:
  - { name: game, containerPort: 25565 }
  - { name: query, containerPort: 25565, protocol: udp }
readiness: { type: tcp, port: 25565 }
`;
    const draft = draftOf(text);
    expect(edit(draft, setPortNumber(draft.root, 1, 25_566)).root["readiness"]).toEqual({
      type: "tcp",
      port: 25_565,
    });
    // A check written by hand on a number only a UDP port has stays where it is too.
    const udp = draftOf(
      "ports:\n  - { name: query, containerPort: 7777, protocol: udp }\nreadiness: { type: tcp, port: 7777 }\n",
    );
    expect(edit(udp, setPortNumber(udp.root, 0, 7778)).root["readiness"]).toEqual({
      type: "tcp",
      port: 7777,
    });
    expect(edit(draft, setPortNumber(draft.root, 0, 25_566)).root["readiness"]).toEqual({
      type: "tcp",
      port: 25_566,
    });
  });

  it("knows each check's own keys, unions inside unions included", () => {
    const { root } = draftOf("readiness: { type: tcp, port: 1, intervalSeconds: 30 }\n");
    expect(isKnown(root, ["readiness", "intervalSeconds"])).toBe(true);
    expect(isKnown(root, ["readiness", "path"])).toBe(false);
  });
});

describe("the review", () => {
  it("lists what the form leaves alone, down to an item's key", () => {
    const text = `${paper}volumes2: 1\n`.replace(
      "{ name: data, target: /data, sizeGiB: 20 }",
      "{ name: data, target: /data, sizeGiB: 20, shareGroup: { name: games, gid: 1000 } }",
    );
    expect(keptOf(draftOf(text).root)).toEqual([
      ["volumes", 0, "shareGroup"],
      ["tmpfs"],
      ["keyPatches"],
      ["lifecycle"],
      ["wipe"],
      ["volumes2"],
    ]);
  });

  it("names changed fields, and a renamed empty variable as two changes", () => {
    const before = draftOf(paper).root;
    const after = { ...before, limits: { cpuMillis: 2000, memoryMiB: 8192 } };
    expect(changesOf(before, after)).toEqual([
      { path: ["limits", "memoryMiB"], before: 4096, after: 8192 },
    ]);
    expect(changesOf({ variables: { OPT: {} } }, { variables: { OTHER: {} } })).toEqual([
      { path: ["variables", "OPT"], before: {}, after: undefined },
      { path: ["variables", "OTHER"], before: undefined, after: {} },
    ]);
  });

  it("counts a rename, and an empty value added or taken out, as changes", () => {
    const blank = { variables: { A: { default: "" } } };
    expect(changesOf(blank, { variables: { NEW_KEY: { default: "" } } })).toEqual([
      { path: ["variables", "A", "default"], before: "", after: undefined },
      { path: ["variables", "NEW_KEY", "default"], before: undefined, after: "" },
    ]);
    expect(changesOf({ variables: { A: {} } }, blank)).toEqual([
      { path: ["variables", "A", "default"], before: undefined, after: "" },
    ]);
    expect(changesOf({ a: 1, b: 2 }, { b: 2, a: 1 })).toEqual([]);
  });

  it("says the node's common answers the way the form does", () => {
    expect(plainProblem("Expected a value between 1 and 65535")).toBe(
      "Use a whole number from 1 to 65535.",
    );
    expect(plainProblem("steps run in a volume: declare one")).toBe(
      "Install steps run in a volume. Add one under Ports and storage.",
    );
    expect(plainProblem("doneLine needs runtime.console")).toBe("DoneLine needs runtime.console.");
  });
});
