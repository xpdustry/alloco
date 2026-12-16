import * as NodeFS from "node:fs";

import { describe, expect, it } from "vitest";
import { isMap, isNode, isScalar, isSeq, Parser, parseDocument, type Node } from "yaml";

import {
  argsOf,
  changesOf,
  draftOf,
  edited,
  fitsAt,
  getIn,
  isLineCommand,
  isList,
  isObj,
  keptOf,
  lineOf,
  listAt,
  mapAt,
  move,
  push,
  remove,
  rename,
  set,
  usesCrlf,
  type Draft,
  type Json,
  type Obj,
  type Op,
  type Path,
} from "./draft.ts";
import {
  declaredPortsOf,
  READINESS,
  readinessTimeoutOf,
  setGenerated,
  setPortNumber,
  setReadinessTimeout,
  setReadinessType,
  listEdit,
  setVariableType,
  VARIABLE_TYPES,
} from "./parts.ts";
import { hintAt, isKnown } from "./schema.ts";
import { plainProblem } from "./words.ts";

const repo = new URL("../../../../", import.meta.url);
const folders = ["recipes/", "packages/server/src/recipe-format/shipped/"];
const files = folders.flatMap((folder) =>
  NodeFS.readdirSync(new URL(folder, repo))
    .filter((name) => name.endsWith(".yaml"))
    .map((name) => `${folder}${name}`),
);
const read = (file: string) => NodeFS.readFileSync(new URL(file, repo), "utf8");
const paper = read("recipes/paper.yaml");
const mindustry = read("recipes/mindustry.yaml");

/** An edit that must be taken. */
const edit = (draft: Draft, ops: ReadonlyArray<Op>) => {
  const next = edited(draft, ops);
  if (next === null) throw new Error(`refused: ${JSON.stringify(ops)}`);
  return next;
};
const editText = (text: string, ops: ReadonlyArray<Op>) => edit(draftOf(text), ops).text;

/** The lines that differ: everything before and after them is the same, byte for byte. */
const changed = (before: string, after: string) => {
  const old = before.split(/(?<=\n)/u);
  const now = after.split(/(?<=\n)/u);
  let head = 0;
  while (head < old.length && head < now.length && old[head] === now[head]) head += 1;
  let tail = 0;
  while (
    tail < old.length - head &&
    tail < now.length - head &&
    old[old.length - 1 - tail] === now[now.length - 1 - tail]
  )
    tail += 1;
  return {
    from: head,
    to: old.length - tail,
    before: old.slice(head, old.length - tail),
    after: now.slice(head, now.length - tail),
  };
};

/** Leaf paths of a value: where the form shows a field. */
const leavesOf = (value: Json, path: Path = []): ReadonlyArray<Path> =>
  isList(value)
    ? value.flatMap((item, index) => leavesOf(item, [...path, index]))
    : isObj(value)
      ? Object.entries(value).flatMap(([key, item]) => leavesOf(item, [...path, key]))
      : [path];

describe("every recipe alloco ships", () => {
  it("is found", () => {
    expect(files.length).toBeGreaterThanOrEqual(8);
  });

  it.each(files)("%s changes one line for one edit", (file) => {
    const text = read(file);
    const { before, after } = changed(
      text,
      editText(text, [set(["runtime", "stopGraceSeconds"], 42)]),
    );
    expect(before.every((line) => line.includes("stopGraceSeconds"))).toBe(true);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatch(/stopGraceSeconds: 42\n$/u);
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
// Random form edits over texts written every way the form must keep.

const crlf = (text: string) => text.replaceAll("\n", "\r\n");
const doubleSpaced = (text: string) => text.replaceAll("\n", "\n\n");

const ODD = `# @next slug
slug:    odd   # @slug
name:  "Odd Spacing"  # @name
description: 'It''s written oddly'
kind: app
runtime: {image: "nginx:alpine", user: {uid: 101, gid: 101}, # @user
  cmd: [nginx, # @nginx
    -g, "daemon off;"]}
limits:
    cpuMillis: 500     # @cpuMillis
    memoryMiB: 256
ports:
- name: web
  containerPort: 8080
  http: true
# @next admin
-   name: admin
    containerPort: 9000
volumes: [{name: data, target: /data} # @=/data}
  ]
variables:
    LEVEL:   {type: choice, options: [low, high # @=high
      ], default: low}
    TOKEN:
        secret: true   # @secret
        description: >
            Folded help
            on two lines.
install:
# @next fetch
-   name: fetch
    shell:
        script: |
              echo deep
              echo deeper

        image: runtime
-   shell: {script: "echo flow"}
mystery:   kept   # @mystery
lifecycle: { backup: { mode: none } }
# @end
`;

const FIXTURES: ReadonlyArray<readonly [string, string]> = [
  ["paper", paper],
  ["mindustry", mindustry],
  ["paper with CRLF", crlf(paper)],
  ["paper, double-spaced", doubleSpaced(paper)],
  ["odd spacing, flow maps, scripts and unknown keys", ODD],
  ["odd spacing with CRLF", crlf(ODD)],
  ["odd spacing without a final line break", ODD.trimEnd()],
];

/** A small seeded generator, so a failure runs again the same way. */
const random = (seed: number) => {
  let state = seed;
  const next = () => {
    state = (state + 0x6d_2b_79_f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const pick = <T>(items: ReadonlyArray<T>): T => {
    const [first] = items;
    if (first === undefined) throw new Error("nothing to pick");
    return items[Math.floor(next() * items.length)] ?? first;
  };
  return { next, pick };
};

const WORDS = [
  "Paper",
  "two words",
  "",
  "  leading",
  "trailing  ",
  "colon: inside",
  "hash # inside",
  "'single'",
  '"double"',
  "123",
  "true",
  "null",
  "- dash",
  "{ brace }",
  "[list]",
  "émoji ✨",
  "a,b",
];
const SCRIPTS = [
  "echo one\n",
  "echo one\necho two",
  "set -e\n\nif true; then\n  echo indented\nfi\n",
  "echo keep\n\n\n",
  "  leading space\n",
  "tab\there\n",
];

/** Picked in place of a value: the edit removes the key. */
const REMOVE = "(remove)";
const or = <T>(value: T | typeof REMOVE) => (value === REMOVE ? undefined : value);

/** One form edit, the way a sheet would make it, over the draft's own value. */
const opsOf = (root: Obj, { pick, next }: ReturnType<typeof random>): ReadonlyArray<Op> => {
  const names = Object.keys(mapAt(root, ["variables"])).filter((each) =>
    isObj(getIn(root, ["variables", each])),
  );
  const ports = listAt(root, ["ports"]);
  const steps = listAt(root, ["install"]);
  const name = names.length > 0 ? pick(names) : "NONE";
  const choices: ReadonlyArray<() => ReadonlyArray<Op>> = [
    () => [set(["name"], pick(WORDS))],
    () => [set(["description"], or(pick([pick(WORDS), "two\nlines\n", REMOVE])))],
    () => [set(["runtime", "image"], pick(WORDS))],
    () => [set(["runtime", "workingDir"], or(pick(["/data", REMOVE])))],
    () => [set(["runtime", "stopGraceSeconds"], or(pick<number | typeof REMOVE>([30, REMOVE])))],
    () => [
      set(
        ["runtime", "cmd"],
        or(pick<ReadonlyArray<string> | typeof REMOVE>([["java", "-jar", "a b.jar"], REMOVE])),
        "flow",
      ),
    ],
    () => {
      const cmd = listAt(root, ["runtime", "cmd"]);
      return listEdit(
        ["runtime", "cmd"],
        cmd,
        pick([
          cmd.slice(1),
          [...cmd, "-v"],
          cmd.map((arg, at) => (at === 0 && typeof arg === "string" ? `${arg}x` : arg)),
        ]),
      );
    },
    () => [set(["limits", "memoryMiB"], pick([512, 4096]))],
    () => [
      set(
        ["architectures"],
        or(pick<ReadonlyArray<string> | typeof REMOVE>([["amd64"], REMOVE])),
        "flow",
      ),
    ],
    () => [set(["variables", `NEW_${Math.floor(next() * 1000)}`], {})],
    () => [set(["variables", name, "description"], or(pick([pick(WORDS), REMOVE])))],
    () => [set(["variables", name, "default"], or(pick([pick(WORDS), REMOVE])))],
    () => setGenerated(["variables", name], next() > 0.5),
    () => setVariableType(["variables", name], pick(VARIABLE_TYPES)),
    () => [rename(["variables"], name, `${name}_X`)],
    () => [remove(["variables", name])],
    () => [push(["ports"], { name: "extra", containerPort: 7000 }, true)],
    () => [push(["volumes"], { name: "logs", target: "/logs" }, true)],
    () => [set(["variables", "LEVEL", "options"], ["high"], "flow")],
    () => (ports.length > 0 ? [remove(["ports", ports.length - 1])] : []),
    () => (ports.length > 0 ? setPortNumber(root, 0, pick([25_566, ""])) : []),
    () => [push(["install"], { shell: { script: "" } })],
    () => (steps.length > 1 ? [move(["install"], 0, 1)] : []),
    () => (steps.length > 0 ? [set(["install", 0, "shell", "script"], pick(SCRIPTS))] : []),
    () => (steps.length > 0 ? [remove(["install", steps.length - 1])] : []),
    () => setReadinessType(root, pick(READINESS)),
    () => setReadinessTimeout(root, pick(["60", "", "abc"])),
  ];
  return pick(choices)();
};

const nodeAt = (text: string, path: Path): Node | null => {
  let node: unknown = parseDocument(text).contents;
  for (const part of path) node = isMap(node) || isSeq(node) ? node.get(part, true) : null;
  return isNode(node) ? node : null;
};

/**
 * The lines an edit at `path` may touch: from the line above the nearest part both sides still
 * hold, through the line after it, where a new key or item lands.
 */
const spanOf = (before: Draft, after: Draft, path: Path) => {
  let at = path;
  while (
    at.length > 0 &&
    (getIn(before.root, at) === undefined || getIn(after.root, at) === undefined)
  )
    at = at.slice(0, -1);
  const range = at.length === 0 ? null : nodeAt(before.text, at)?.range;
  if (range === null || range === undefined) return null;
  // From the key's own line, which blank lines may set apart from its value.
  const parent = nodeAt(before.text, at.slice(0, -1));
  const key = isMap(parent)
    ? parent.items.find((pair) => isScalar(pair.key) && pair.key.value === at.at(-1))?.key
    : null;
  const start = Math.min(range[0], isNode(key) ? (key.range?.[0] ?? range[0]) : range[0]);
  const lineAt = (offset: number) => before.text.slice(0, offset).split("\n").length - 1;
  return { from: Math.max(0, lineAt(start) - 1), to: lineAt(range[2]) + 1 };
};

/** The text's comments, as the yaml library's own syntax tree finds them, in order. */
const commentsIn = (text: string) => {
  const found: Array<string> = [];
  const walk = (token: unknown) => {
    if (Array.isArray(token)) for (const each of token) walk(each);
    else if (typeof token === "object" && token !== null) {
      if ("type" in token && token.type === "comment" && "source" in token)
        found.push(String(token.source));
      for (const each of Object.values(token)) walk(each);
    }
  };
  for (const token of new Parser().parse(text)) walk(token);
  return found;
};

const takesOut = (op: Op) => op.op === "set" && op.value === undefined;

/**
 * Where each marked comment sits, read from the text alone: `# @key` on a line holding the key,
 * `# @=value` right after the value, `# @next word` right above a line holding the word, and
 * `# @end` after everything else.
 */
const expectPlaced = (text: string) => {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const content = (line: string) => line.trim() !== "" && !line.trim().startsWith("#");
  lines.forEach((line, index) => {
    const at = line.indexOf("# @");
    if (at === -1) return;
    const [mark = "", word = ""] = line
      .slice(at + 3)
      .trim()
      .split(" ");
    if (mark === "end") expect(lines.slice(index + 1).some(content)).toBe(false);
    else if (mark.startsWith("="))
      expect(line.slice(0, at).trimEnd().replace(/,$/u, "").endsWith(mark.slice(1))).toBe(true);
    else if (mark === "next") expect(lines.slice(index + 1).find(content)).toContain(word);
    else expect(line.slice(0, at)).toContain(mark);
  });
};

/**
 * What every taken edit keeps: it parses, holds what it set, and leaves other lines as written.
 * An edit that takes nothing out keeps every comment; one that does keeps all but some of those
 * on the lines it changed.
 */
const expectKept = (draft: Draft, next: Draft, ops: ReadonlyArray<Op>) => {
  expect(parseDocument(next.text, { uniqueKeys: true }).errors).toEqual([]);
  // A list item taken out leaves its place to the next one.
  for (const op of ops)
    if (op.op === "set" && !(takesOut(op) && typeof op.path.at(-1) === "number"))
      expect(getIn(next.root, op.path)).toEqual(op.value);
  if (usesCrlf(draft.text)) expect(usesCrlf(next.text)).toBe(true);
  expectPlaced(next.text);
  const before = commentsIn(draft.text);
  const after = commentsIn(next.text);
  if (!ops.some(takesOut)) expect(after.toSorted()).toEqual(before.toSorted());
  // Taking an item out of a list can touch the list's lines around it.
  const spans = ops.map((op) =>
    spanOf(
      draft,
      next,
      takesOut(op) && typeof op.path.at(-1) === "number" ? op.path.slice(0, -1) : op.path,
    ),
  );
  if (next.text === draft.text || spans.some((span) => span === null)) return;
  const diff = changed(draft.text, next.text);
  expect(diff.from).toBeGreaterThanOrEqual(Math.min(...spans.map((span) => span?.from ?? 0)));
  expect(diff.to).toBeLessThanOrEqual(Math.max(...spans.map((span) => span?.to ?? 0)));
  for (const comment of before)
    if (!after.includes(comment)) expect(diff.before.join("")).toContain(comment);
};

describe("random form edits", () => {
  it.each(FIXTURES)("keep %s parsing, as meant, untouched lines as written", (_, text) => {
    for (let seed = 1; seed <= 12; seed += 1) {
      const rng = random(seed);
      let draft = draftOf(text);
      let taken = 0;
      for (let step = 0; step < 40; step += 1) {
        const ops = opsOf(draft.root, rng);
        const next = ops.length === 0 ? null : edited(draft, ops);
        if (next === null) continue;
        taken += 1;
        expectKept(draft, next, ops);
        draft = next;
      }
      // Nearly every edit is taken; one refused changes nothing.
      expect(taken).toBeGreaterThan(20);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// What the reviews found, each at its smallest.

describe("form edits", () => {
  it("replace a script line in place, however deep its lines are indented", () => {
    const text = `slug: s
install:
  - shell:
      script: |
          echo step 0
          echo step 1
`;
    const next = editText(text, [
      set(["install", 0, "shell", "script"], "echo replacement\necho step 1\n"),
    ]);
    expect(next).toBe(text.replace("echo step 0", "echo replacement"));
  });

  it("rename in a CRLF file, or one spaced oddly, without a second key", () => {
    const text = crlf("slug: x\nname:   Hi # note\nruntime:\n  image: a\n");
    expect(editText(text, [set(["name"], "Paper 2")])).toBe(text.replace("Hi", "Paper 2"));
    const spaced = doubleSpaced(paper);
    expect(changed(spaced, editText(spaced, [set(["name"], "Paper 2")])).after).toEqual([
      "name: Paper 2\n",
    ]);
  });

  it("write into a half-written map, and refuse what cannot hold a field", () => {
    expect(editText("name: x\nruntime:\nkind: app", [set(["runtime", "image"], "a")])).toBe(
      "name: x\nruntime:\n  image: a\nkind: app",
    );
    expect(edited(draftOf("name: x\nruntime: 5\n"), [set(["runtime", "image"], "a")])).toBeNull();
  });

  it("know when a field's parts hold something else", () => {
    const { root } = draftOf("runtime: 5\nports: [{ name: a }]\n");
    expect(fitsAt(root, ["runtime", "image"])).toBe(false);
    expect(fitsAt(root, ["runtime", "user", "uid"])).toBe(false);
    expect(fitsAt(root, ["ports", 0, "name"])).toBe(true);
    expect(fitsAt(root, ["volumes", 0, "name"])).toBe(true);
  });

  it("keep quotes and comments on the value they change", () => {
    expect(editText('image: "alpine:3" # pinned\n', [set(["image"], "alpine:4")])).toBe(
      'image: "alpine:4" # pinned\n',
    );
    expect(editText("user: {uid: 1000, gid: 1000}\n", [set(["user", "uid"], 1)])).toBe(
      "user: {uid: 1, gid: 1000}\n",
    );
  });

  it("add in the style of the list, rename in place, and remove whole lines", () => {
    const next = editText(paper, [
      push(["ports"], { name: "rcon", containerPort: 25_575 }, true),
      rename(["variables"], "MC_VERSION", "MINECRAFT_VERSION"),
    ]);
    expect(next).toContain("  - { name: rcon, containerPort: 25575 }\n");
    expect(next.indexOf("MINECRAFT_VERSION")).toBeLessThan(next.indexOf("ACCEPT_EULA"));
    expect(editText("a: 1\nb:\n  c: 2 # gone\nd: 3\n", [remove(["b", "c"])])).toBe("a: 1\nd: 3\n");
    expect(
      editText("variables:\n  A:\n    secret: true\n", [remove(["variables", "A", "secret"])]),
    ).toBe("variables:\n  A: {}\n");
  });

  it("keep blank lines at a script's end, even before blank lines in the file", () => {
    const text = 'install:\n  - shell:\n      script: ""\n\nkind: game\n';
    const next = edit(draftOf(text), [set(["install", 0, "shell", "script"], "echo keep\n\n\n")]);
    expect(getIn(next.root, ["install", 0, "shell", "script"])).toBe("echo keep\n\n\n");
    expect(changed(text, next.text).after).toEqual(['      script: "echo keep\\n\\n\\n"\n']);
    const typed = edit(next, [set(["install", 0, "shell", "script"], "echo keep\necho more\n")]);
    expect(typed.text).toContain("      script: |\n        echo keep\n        echo more\n\nkind");
  });

  it("write a multi-line script as a literal block", () => {
    const next = editText('install:\n  - shell:\n      script: ""\n', [
      set(["install", 0, "shell", "script"], "echo one\necho two\n"),
    ]);
    expect(next).toBe(
      "install:\n  - shell:\n      script: |\n        echo one\n        echo two\n",
    );
  });

  it("keep quotes someone chose, not those a value typed on the way needed", () => {
    const typed = ["Hand written ", "Hand written a", "Hand written again"].reduce(
      (draft, name) => edit(draft, [set(["name"], name)]),
      draftOf("name: Hand written # spaced\nimage: 'alpine:3'\n"),
    );
    expect(typed.text).toBe("name: Hand written again # spaced\nimage: 'alpine:3'\n");
    expect(editText("image: 'alpine:3'\n", [set(["image"], "alpine:4")])).toBe(
      "image: 'alpine:4'\n",
    );
  });

  it("keep an emptied required field in its place", () => {
    const text = "runtime:\n  image: a\n  workingDir: /data\n";
    const cleared = edit(draftOf(text), [set(["runtime", "image"], "")]);
    expect(edit(cleared, [set(["runtime", "image"], "b")]).text).toBe(
      text.replace("image: a", "image: b"),
    );
  });

  it("leave a recipe with aliases to the YAML", () => {
    const draft = draftOf("slug: &id paper\nname: *id\n");
    expect(draft.yamlOnly).toContain("aliases");
    expect(edited(draft, [set(["name"], "Next")])).toBeNull();
  });
});

describe("comments", () => {
  it("stay when a flow map loses its last key", () => {
    const text =
      "runtime: {image: alpine, user: {uid: 1000, gid: 1000}, # keep identity\n  workingDir: /data}\n";
    expect(editText(text, [remove(["runtime", "workingDir"])])).toBe(
      "runtime: {image: alpine, user: {uid: 1000, gid: 1000} # keep identity\n  }\n",
    );
    const middle = "r: {a: 1, # on a\n  b: 2, c: 3}\n";
    expect(editText(middle, [remove(["r", "b"])])).toBe("r: {a: 1, # on a\n  c: 3}\n");
  });

  it("stay on a script's header, and move to the header a value written anew takes", () => {
    const header = "install:\n  - shell:\n      script: | # setup\n        echo one\n";
    expect(editText(header, [set(["install", 0, "shell", "script"], "echo two\n")])).toBe(
      "install:\n  - shell:\n      script: | # setup\n        echo two\n",
    );
    const quoted = 'install:\n  - shell:\n      script: "echo first" # run\n';
    expect(editText(quoted, [set(["install", 0, "shell", "script"], "echo a\necho b\n")])).toBe(
      "install:\n  - shell:\n      script: | # run\n        echo a\n        echo b\n",
    );
    const lines =
      "variables:\n  MESSAGE:\n    default: |- # keep lines\n      part one\n      part two\n";
    expect(editText(lines, [set(["variables", "MESSAGE", "default"], "part one\npart two!")])).toBe(
      lines.replace("part two", "part two!"),
    );
  });

  it("move with the step they are written above, and go when it goes", () => {
    const steps =
      "install:\n  # Setup\n  - shell: {script: echo setup}\n  # Publish\n  - shell: {script: echo publish}\n";
    expect(editText(steps, [move(["install"], 0, 1)])).toBe(
      "install:\n  # Publish\n  - shell: {script: echo publish}\n  # Setup\n  - shell: {script: echo setup}\n",
    );
    expect(editText(steps, [remove(["install", 0])])).toBe(
      "install:\n  # Publish\n  - shell: {script: echo publish}\n",
    );
  });

  it("stay inside an empty list or map that takes its first item", () => {
    expect(
      editText("ports: [ # none yet\n  ]\n", [
        push(["ports"], { name: "a", containerPort: 1 }, true),
      ]),
    ).toBe("ports: [{ name: a, containerPort: 1 } # none yet\n  ]\n");
    expect(editText("variables: {} # filled by ops\n", [set(["variables", "NEW"], {})])).toBe(
      "variables: { NEW: {} } # filled by ops\n",
    );
  });

  it("never land on a neighbour: a new port is refused before another's comment, a last port takes its own", () => {
    const admin = "ports: [{name: admin, containerPort: 9000} # admin only\n  ]\n";
    expect(
      edited(draftOf(admin), [push(["ports"], { name: "public", containerPort: 8080 }, true)]),
    ).toBeNull();
    const two =
      "ports: [{name: admin, containerPort: 9000}, {name: public, containerPort: 8080} # public only\n  ]\n";
    expect(editText(two, [remove(["ports", 1])])).toBe(
      "ports: [{name: admin, containerPort: 9000}\n  ]\n",
    );
    const kept = "runtime: {image: alpine, user: {uid: 1000, gid: 1000} # run unprivileged\n  }\n";
    expect(edited(draftOf(kept), [set(["runtime", "workingDir"], "/data")])).toBeNull();
  });

  it("refuse a rewritten list that would drop a comment of an item that stays", () => {
    const block = "options:\n  - alpha\n  - beta # keep on beta\n";
    expect(edited(draftOf(block), [set(["options"], ["beta"], "flow")])).toBeNull();
    expect(
      edited(draftOf("o: [alpha, beta # on beta\n  ]\n"), [set(["o"], ["beta"], "flow")]),
    ).toBeNull();
  });

  it("stay the step's when its first key goes, and keep $$ in a header", () => {
    const steps = "install:\n  # Setup\n  - name: one\n    shell: {script: echo first}\n";
    expect(editText(steps, [remove(["install", 0, "name"])])).toBe(
      "install:\n  # Setup\n  - shell: {script: echo first}\n",
    );
    const dollars = "install:\n  - shell:\n      script: | # echo $$\n        echo first\n";
    expect(editText(dollars, [set(["install", 0, "shell", "script"], "echo first!\n")])).toBe(
      dollars.replace("echo first\n", "echo first!\n"),
    );
  });

  it("refuse an edit when where a comment belongs would be unclear", () => {
    const flow = "install: [{shell: {script: one}}, # after one\n  {shell: {script: two}}]\n";
    expect(edited(draftOf(flow), [move(["install"], 0, 1)])).toBeNull();
    const command = "runtime:\n  cmd: [sh, # the shell\n    -c, echo]\n";
    expect(
      edited(draftOf(command), [set(["runtime", "cmd"], ["sh", "-c", "date"], "flow")]),
    ).toBeNull();
    const block = "runtime:\n  cmd:\n    - sh # the shell\n    - -c\n";
    expect(edited(draftOf(block), [set(["runtime", "cmd"], ["bash"], "flow")])).toBeNull();
  });

  it("write a text that keeps its blank lines in quotes, so it takes none after it", () => {
    expect(editText("a: 1\n\nb: 2\n", [set(["s"], "x\n\n")])).toBe('a: 1\n\nb: 2\ns: "x\\n\\n"\n');
  });
});

describe("a list typed as text", () => {
  const block = "options:\n  - alpha\n  - beta # keep on beta\n";
  const flow = "cmd: [sh, # run shell\n  -c, echo]\n";

  it("changes only the item that changed, keeping the others' comments", () => {
    expect(editText(block, listEdit(["options"], ["alpha", "beta"], ["beta"]))).toBe(
      "options:\n  - beta # keep on beta\n",
    );
    expect(editText(block, listEdit(["options"], ["alpha", "beta"], ["alphas", "beta"]))).toBe(
      "options:\n  - alphas\n  - beta # keep on beta\n",
    );
    expect(editText(block, listEdit(["options"], ["alpha", "beta"], ["alpha", "beta", "c"]))).toBe(
      `${block}  - c\n`,
    );
    expect(
      editText(flow, listEdit(["cmd"], ["sh", "-c", "echo"], ["sh", "-c", "echo", "-v"])),
    ).toBe("cmd: [sh, # run shell\n  -c, echo, -v]\n");
  });

  it("writes nothing for the same items, and the whole list for anything more", () => {
    expect(listEdit(["o"], ["a"], ["a"])).toEqual([]);
    expect(listEdit(["o"], ["a", "b"], ["b", "a"])).toEqual([set(["o"], ["b", "a"], "flow")]);
    expect(listEdit(["o"], [], ["a"])).toEqual([set(["o"], ["a"], "flow")]);
  });
});

describe("a variable's name", () => {
  it("is quoted where YAML would read it as something else", () => {
    expect(editText("variables: {A: {}}\n", [rename(["variables"], "A", "NULL")])).toBe(
      'variables: {"NULL": {}}\n',
    );
    expect(editText("variables:\n  A: {}\n", [rename(["variables"], "A", "TRUE")])).toBe(
      'variables:\n  "TRUE": {}\n',
    );
    expect(editText("variables:\n  A: {}\n", [rename(["variables"], "A", "yes")])).toBe(
      "variables:\n  yes: {}\n",
    );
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

  it("switches its check in place, keeping shared settings, unknown keys, comments and the port", () => {
    const text = `${ports}readiness: # pacing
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
    expect(http.text).toContain("readiness: # pacing\n  type: http\n  port: 8080\n");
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
