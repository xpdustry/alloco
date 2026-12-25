import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import * as FastCheck from "fast-check";
import * as Ini from "ini";
import * as JsoncParser from "jsonc-parser";
import * as PropertiesFile from "properties-file";
import * as Yaml from "yaml";

import * as Patch from "./KeyPatchEngine.ts";
import * as Codec from "./patch/Codec.ts";

const SERVER_PROPERTIES = `#Minecraft server properties
#Sun Nov 22 10:00:00 CET 2026
accepts-transfers=false
allow-flight=false
difficulty=easy
enable-rcon=false
gamemode=survival
generator-settings={}
level-name=world
level-seed=
max-players=20
motd=A Minecraft Server
online-mode=true
pvp=true
rcon.password=
server-port=25565
spawn-protection=16
view-distance=10
white-list=false
`;

const PAPER_WORLD_DEFAULTS = `_version: 31
anticheat:
  anti-xray:
    enabled: false
    engine-mode: 1
    hidden-blocks:
    - copper_ore
    - deepslate_copper_ore
    lava-obscures: false
    max-block-height: 64
  obfuscation:
    items:
      hide-durability: false
chunks:
  auto-save-interval: default
  delay-chunk-unloads-by: 10s
  entity-per-chunk-save-limit:
    arrow: -1
    ender_pearl: -1
  max-auto-save-chunks-per-tick: 24
  prevent-moving-into-unloaded-chunks: false
collisions:
  max-entity-collisions: 8 # per tick
misc:
  redstone-implementation: VANILLA
  shield-blocking-delay: 5
  update-pathfinding-on-block-update: true
`;

const FACTORIO_SETTINGS = `{
  "name": "Name of the game as it will appear in the game listing",
  "description": "Description of the game that will appear in the listing",
  "tags": ["game", "tags"],

  "_comment_max_players": "Maximum number of players allowed, admins can join even a full server. 0 means unlimited.",
  "max_players": 0,

  "_comment_visibility": ["public: Game will be published on the official Factorio matching server",
                          "lan: Game will be broadcast on LAN"],
  "visibility":
  {
    "public": true,
    "lan": true
  },

  "username": "",
  "password": "",
  "game_password": "",
  "require_user_verification": true,
  "max_upload_slots": 5,
  "autosave_interval": 10,
  "auto_pause": true,
  "non_blocking_saving": false
}
`;

const GITEA_APP_INI = `APP_NAME = Gitea: Git with a cup of tea
RUN_MODE = prod
RUN_USER = git

[server]
PROTOCOL = http
DOMAIN = localhost
HTTP_PORT = 3000
ROOT_URL = http://localhost:3000/
DISABLE_SSH = false
SSH_PORT = 22
LFS_START_SERVER = true

[database]
DB_TYPE = sqlite3
PATH = /data/gitea/gitea.db
LOG_SQL = false

[security]
INSTALL_LOCK = true
PASSWORD_HASH_ALGO = pbkdf2

[service]
DISABLE_REGISTRATION = false
REQUIRE_SIGNIN_VIEW = false

[log]
MODE = console
LEVEL = info
`;

type Tree = Readonly<Record<string, unknown>>;

/** `ini` nests sections and reads `true`/`null` as values: flatten back to `[section].key` text. */
const flatIni = (text: string): Tree =>
  Rec.fromEntries(
    Arr.flatMap(Rec.toEntries(Ini.parse(text)), ([name, entry]) =>
      Predicate.isObject(entry)
        ? Arr.map(
            Rec.toEntries(entry),
            ([key, value]) => [`[${name}].${key}`, String(value)] as const,
          )
        : [[name, String(entry)] as const],
    ),
  );

const jsonc = (text: string): unknown => {
  const errors: Array<JsoncParser.ParseError> = [];
  const value: unknown = JsoncParser.parse(text, errors, { allowTrailingComma: true });
  assert.deepStrictEqual(errors, []);
  return value;
};

/** Dates become tagged text, so trees from every parser compare with `deepStrictEqual`. */
const plain = (value: unknown): unknown => {
  if (value instanceof Date) return `date:${value.toISOString()}`;
  if (Arr.isArray(value)) return Arr.map(value, plain);
  return Predicate.isObject(value) ? Rec.map(value, plain) : value;
};

const setIn = (tree: unknown, path: ReadonlyArray<string>, value: unknown): unknown => {
  const [head, ...rest] = path;
  if (head === undefined) return value;
  const node: Tree = typeof tree === "object" && tree !== null ? { ...tree } : {};
  return { ...node, [head]: setIn(node[head], rest, value) };
};

interface Spec {
  readonly format: Codec.Format;
  readonly fixture: string;
  /** Independent readers, one per dialect a server may load the file with. */
  readonly oracles: ReadonlyArray<(text: string) => unknown>;
  readonly flat: boolean;
  /** Scalars the file sets and keys it lacks: each must take any value `applies` accepts. */
  readonly keys: ReadonlyArray<string>;
  /** Collections and other keys the codec has to refuse, leaving the text untouched. */
  readonly refused: ReadonlyArray<string>;
  readonly strings: FastCheck.Arbitrary<string>;
  readonly applies: (value: Codec.Scalar) => boolean;
}

/** Values every format's quoting must survive: YAML 1.1 and 1.2 reserved words, escapes, quotes. */
const HAZARDS = [
  "0o17",
  "017",
  "0x1f",
  "1_000",
  "12:30",
  ".inf",
  "-.inf",
  ".nan",
  "2026-01-01",
  "2026-01-01T10:00:00Z",
  "y",
  "n",
  "yes",
  "no",
  "on",
  "off",
  "true",
  "False",
  "~",
  "null",
  "",
  " ",
  "\f",
  "\fleading",
  "a\\",
  "\\",
  "'",
  '"',
  "it's",
  ": ",
  "a: b",
  "#",
  " # x",
  "- x",
  "  padded  ",
  "=",
  "[x]",
  "{}",
  "*a",
  "&a",
  "!tag",
  "%",
  "@",
  "|",
  ">",
  "\t",
  "\n",
  "\r\n",
  "\u0085",
  "\u2028",
  "\u007F",
  "\u0007",
  "é",
  "日本語",
  "😀",
];

const anyString = FastCheck.array(
  FastCheck.oneof(FastCheck.constantFrom(...HAZARDS), FastCheck.string({ unit: "grapheme" })),
  { maxLength: 4 },
).map((parts) => Arr.join(parts, ""));

/** INI dialects agree on bare text and on quotes around it, not on escapes, quotes or controls. */
const iniString = FastCheck.array(
  FastCheck.oneof(
    FastCheck.constantFrom("true", "null", "0o17", "2026-01-01", " ; x", " # y", "a=b", "[s]"),
    FastCheck.stringMatching(/^[\w .:;#=[\]/é日😀-]{0,12}$/u),
  ),
  { maxLength: 3 },
).map((parts) => Arr.join(parts, ""));

/** What INI cannot hold: C0 controls, DEL and Unicode line breaks. */
const hasControl = (text: string) =>
  Arr.some(Arr.fromIterable(text), (character) => {
    const code = Option.getOrElse(Str.codePointAt(0)(character), () => 0);
    return code < 0x20 || code === 0x7f || code === 0x85 || code === 0x20_28 || code === 0x20_29;
  });

const scalars = (strings: FastCheck.Arbitrary<string>): FastCheck.Arbitrary<Codec.Scalar> =>
  FastCheck.oneof(
    strings,
    FastCheck.integer(),
    FastCheck.double({ noNaN: true, noDefaultInfinity: true }).map((value) => value || 0),
    FastCheck.boolean(),
  );

const SPECS: ReadonlyArray<Spec> = [
  {
    format: "properties",
    fixture: SERVER_PROPERTIES,
    oracles: [(text) => PropertiesFile.getProperties(text)],
    flat: true,
    keys: ["motd", "server-port", "level-seed", "rcon.password", "white-list", "level seed"],
    refused: [],
    strings: anyString,
    applies: () => true,
  },
  {
    format: "ini",
    fixture: GITEA_APP_INI,
    oracles: [flatIni],
    flat: true,
    keys: [
      "APP_NAME",
      "[server].HTTP_PORT",
      "[log].LEVEL",
      "[server].OFFLINE_MODE",
      "[mailer].ENABLED",
    ],
    refused: ["[server"],
    strings: FastCheck.oneof(iniString, anyString),
    applies: (value) =>
      typeof value !== "string" ||
      (!hasControl(value) &&
        !(/[;#]|^\s|\s$|^".*"$|^'.*'$/u.test(value) && Str.includes('"')(value))),
  },
  {
    format: "yaml",
    fixture: PAPER_WORLD_DEFAULTS,
    oracles: [
      (text) => Yaml.parse(text, { version: "1.1" }),
      (text) => Yaml.parse(text, { version: "1.2" }),
    ],
    flat: false,
    keys: [
      "_version",
      "anticheat.anti-xray.engine-mode",
      "anticheat.obfuscation.items.hide-durability",
      "chunks.delay-chunk-unloads-by",
      "collisions.max-entity-collisions",
      "misc.redstone-implementation",
      "anticheat.anti-xray.new-key",
      "chunks.entity-per-chunk-save-limit.trident",
      "brand.new.on",
      "2026-01-01",
    ],
    refused: ["anticheat.anti-xray.hidden-blocks", "chunks", "misc.shield-blocking-delay.deeper"],
    strings: anyString,
    applies: () => true,
  },
  {
    format: "json",
    fixture: FACTORIO_SETTINGS,
    oracles: [jsonc],
    flat: false,
    keys: [
      "name",
      "max_players",
      "visibility.public",
      "auto_pause",
      "visibility.steam",
      "limits.cpu.cores",
    ],
    refused: ["tags", "visibility", "name.inner"],
    strings: anyString,
    applies: () => true,
  },
];

/** Lines of `before` outside the shared head and tail: at most the one line an edit rewrites. */
const rewrittenLines = (before: string, after: string) => {
  const a = Str.split(before, "\n");
  const b = Str.split(after, "\n");
  let head = 0;
  while (head < a.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a.at(-1 - tail) === b.at(-1 - tail)) {
    tail += 1;
  }
  return a.length - head - tail;
};

const expectedOf = (spec: Spec, tree: unknown, key: string, value: Codec.Scalar) =>
  spec.flat ? setIn(tree, [key], Codec.scalarText(value)) : setIn(tree, Str.split(key, "."), value);

describe("storage/Patch property", () => {
  it.each(SPECS)(
    "$format: only the target leaf changes, as independent parsers read it",
    (spec) => {
      const baselines = Arr.map(spec.oracles, (oracle) => [oracle, oracle(spec.fixture)] as const);
      FastCheck.assert(
        FastCheck.property(
          FastCheck.constantFrom(...spec.keys),
          scalars(spec.strings),
          (key, value) => {
            const out = Patch.patch(spec.format, spec.fixture, [{ key, value }]);
            if (!spec.applies(value)) {
              assert.strictEqual(out.text, spec.fixture);
              assert.lengthOf(out.warnings, 1);
              return;
            }
            assert.deepStrictEqual(out.warnings, []);
            for (const [oracle, parsedFixture] of baselines) {
              const expected = expectedOf(spec, parsedFixture, key, value);
              assert.deepStrictEqual(plain(oracle(out.text)), plain(expected));
            }
            assert.isAtMost(rewrittenLines(spec.fixture, out.text), 1);
            assert.strictEqual(
              Result.getOrThrow(Patch.read(spec.format, out.text, key)),
              Codec.scalarText(value),
            );
          },
        ),
        { seed: 20_261_122, numRuns: 150 },
      );
    },
  );

  it.each(Arr.filter(SPECS, (spec) => spec.refused.length > 0))(
    "$format: a refused key leaves the file byte for byte",
    (spec) => {
      FastCheck.assert(
        FastCheck.property(
          FastCheck.constantFrom(...spec.refused),
          scalars(spec.strings),
          (key, value) => {
            const out = Patch.patch(spec.format, spec.fixture, [{ key, value }]);
            assert.strictEqual(out.text, spec.fixture);
            assert.lengthOf(out.warnings, 1);
          },
        ),
        { seed: 20_261_122, numRuns: 50 },
      );
    },
  );
});

describe("storage/Patch regressions", () => {
  it("properties: a trailing backslash at EOF does not swallow an inserted key", () => {
    const out = Patch.patch("properties", "a\\", [{ key: "b", value: "v" }]);
    assert.deepStrictEqual(PropertiesFile.getProperties(out.text), { a: "", b: "v" });
  });

  it("properties: a leading form feed survives Properties.load", () => {
    const out = Patch.patch("properties", "motd=x\n", [{ key: "motd", value: "\fx" }]);
    assert.strictEqual(out.text, "motd=\\fx\n");
    assert.deepStrictEqual(PropertiesFile.getProperties(out.text), { motd: "\fx" });
  });

  it("yaml: a key after a sequence at its parent's indent lands at the top level", () => {
    const out = Patch.patch("yaml", "a:\n- 1\n", [{ key: "b", value: "v" }]);
    assert.strictEqual(out.text, "a:\n- 1\nb: v\n");
    assert.deepStrictEqual(Yaml.parse(out.text), { a: [1], b: "v" });
  });

  it("yaml: a sequence of mappings is refused, not patched as a mapping", () => {
    const file = "list:\n  - a: 1\n";
    const out = Patch.patch("yaml", file, [
      { key: "list.b", value: 2 },
      { key: "list.a", value: 2 },
    ]);
    assert.strictEqual(out.text, file);
    assert.deepStrictEqual(out.warnings, [
      { key: "list.b", reason: "list is not a mapping" },
      { key: "list.a", reason: "list is not a mapping" },
    ]);
  });

  it("yaml: 0o17 and .inf stay strings, an infinite number stays a number", () => {
    const out = Patch.patch("yaml", "a: x\nb: x\nc: 1\n", [
      { key: "a", value: "0o17" },
      { key: "b", value: ".inf" },
      { key: "c", value: Number.POSITIVE_INFINITY },
    ]);
    assert.strictEqual(out.text, 'a: "0o17"\nb: ".inf"\nc: .inf\n');
    for (const version of ["1.1", "1.2"] as const) {
      assert.deepStrictEqual(Yaml.parse(out.text, { version }), {
        a: "0o17",
        b: ".inf",
        c: Infinity,
      });
    }
  });

  it("yaml: a date-like string is not a YAML 1.1 timestamp", () => {
    const out = Patch.patch("yaml", "since: x\n", [{ key: "since", value: "2026-01-01" }]);
    assert.strictEqual(out.text, 'since: "2026-01-01"\n');
    assert.deepStrictEqual(Yaml.parse(out.text, { version: "1.1" }), { since: "2026-01-01" });
  });

  it("yaml: several documents and alias bombs are refused untouched", () => {
    const documents = "a: 1\n---\na: 2\n";
    assert.deepStrictEqual(Patch.patch("yaml", documents, [{ key: "a", value: 3 }]), {
      text: documents,
      applied: [],
      warnings: [{ key: "a", reason: "the file holds several YAML documents" }],
    });
    const bomb = `a: &a [x, x, x, x, x, x, x, x, x, x]
b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]
c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]
d: 1
`;
    const out = Patch.patch("yaml", bomb, [{ key: "d", value: 2 }]);
    assert.strictEqual(out.text, bomb);
    assert.match(out.warnings[0]?.reason ?? "", /^the file does not parse: Excessive alias count/u);
  });

  it("properties: comment-looking continuation lines belong to the logical entry", () => {
    const file = "a=x\\\n#hi\\\nb=keep\n";
    const out = Patch.patch("properties", file, [{ key: "b", value: "new" }]);
    assert.deepStrictEqual(out.warnings, []);
    assert.deepStrictEqual(PropertiesFile.getProperties(out.text), {
      a: "x#hib=keep",
      b: "new",
    });
  });

  it("properties: patching a 4,000-key file stays linear", () => {
    const lines = Arr.map(Arr.range(1, 4000), (index) => `key_${index}=value_${index}`);
    const file = `${Arr.join(lines, "\n")}\n`;
    const out = Patch.patch("properties", file, [{ key: "key_2000", value: "updated" }]);
    assert.deepStrictEqual(out.warnings, []);
    assert.strictEqual(
      Result.getOrThrow(Patch.read("properties", out.text, "key_2000")),
      "updated",
    );
  });

  it("json: inserting into an empty object preserves interior JSONC comments", () => {
    const out = Patch.patch("json", "{/* keep */}", [{ key: "a", value: 2 }]);
    assert.deepStrictEqual(out.warnings, []);
    assert.isTrue(Str.includes("/* keep */")(out.text));
    assert.deepStrictEqual(jsonc(out.text), { a: 2 });
  });

  it("json: inserting next to a URL string does not confuse // with a comment", () => {
    const out = Patch.patch("json", '{"url":"https://example.com"}', [{ key: "new", value: 2 }]);
    assert.deepStrictEqual(out.warnings, []);
    assert.deepStrictEqual(jsonc(out.text), { url: "https://example.com", new: 2 });
  });

  it("json: inserting under duplicate keys targets the last object matching JSON.parse", () => {
    const out = Patch.patch("json", '{"a":{"x":1},"a":{}}', [{ key: "a.y", value: 2 }]);
    assert.deepStrictEqual(out.warnings, []);
    assert.deepStrictEqual(jsonc(out.text), { a: { y: 2 } });
  });

  it("json: inherited Object.prototype names can be inserted as keys", () => {
    for (const key of ["constructor.enabled", "toString.enabled"]) {
      const out = Patch.patch("json", "{}", [{ key, value: true }]);
      assert.deepStrictEqual(out.warnings, []);
      assert.strictEqual(Result.getOrThrow(Patch.read("json", out.text, key)), "true");
    }
  });

  it("json: inserting into a multi-line commented empty object preserves blank lines", () => {
    const file = "{\n  // first\n\n  // second\n}\n";
    const out = Patch.patch("json", file, [{ key: "a", value: 1 }]);
    assert.deepStrictEqual(out.warnings, []);
    assert.isTrue(Str.includes("// first\n\n  // second")(out.text));
    assert.deepStrictEqual(jsonc(out.text), { a: 1 });
  });

  it("yaml: cyclic anchors do not hang the guard", () => {
    const out = Patch.patch("yaml", "a: &a\n  b: *a\nx: 1\n", [{ key: "x", value: 2 }]);
    assert.deepStrictEqual(out.warnings, []);
    assert.strictEqual(out.text, "a: &a\n  b: *a\nx: 2\n");
  });

  it("ini: single-quoted values round-trip through ini, double-quoted values warn", () => {
    const single = Patch.patch("ini", "x=old\n", [{ key: "x", value: "'hello'" }]);
    assert.deepStrictEqual(single.warnings, []);
    assert.deepStrictEqual(flatIni(single.text), { x: "'hello'" });
    const doubled = Patch.patch("ini", "x=old\n", [{ key: "x", value: '"hello"' }]);
    assert.strictEqual(doubled.text, "x=old\n");
    assert.lengthOf(doubled.warnings, 1);
  });
});
