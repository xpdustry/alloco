import type { Runtime } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Ini from "ini";
import * as JsoncParser from "jsonc-parser";
import * as PropertiesFile from "properties-file";
import * as Yaml from "yaml";

import * as Patch from "./KeyPatchEngine.ts";

const SERVER_PROPERTIES = `#Minecraft server properties
#Sun Nov 22 10:00:00 CET 2026
generator-settings={}
level-seed=
motd=A Minecraft Server
rcon.password=
server-port=25565
white-list=false
`;

const PAPER_WORLD_DEFAULTS = `_version: 31
anticheat:
  anti-xray:
    engine-mode: 1
    hidden-blocks:
    - copper_ore
    - deepslate_copper_ore
  obfuscation:
    items:
      hide-durability: false
chunks:
  delay-chunk-unloads-by: 10s
  entity-per-chunk-save-limit:
    arrow: -1
collisions:
  max-entity-collisions: 8 # per tick
misc:
  redstone-implementation: VANILLA
  shield-blocking-delay: 5
`;

const FACTORIO_SETTINGS = `{
  "name": "Name of the game",
  "tags": ["game", "tags"],

  "_comment_visibility": ["public: on the matching server",
                          "lan: on LAN"],
  "visibility":
  {
    "public": true,
    "lan": true
  },

  "max_players": 0,
  "auto_pause": true
}
`;

const GITEA_APP_INI = `APP_NAME = Gitea: Git with a cup of tea

[server]
DOMAIN = localhost
HTTP_PORT = 3000

[log]
MODE = console
LEVEL = info
`;

type Tree = Readonly<Record<string, unknown>>;

/** `ini` nests sections and reads `true`/`null` as values: flatten back to `[section].key` text. */
const flatIni = (text: string): Tree => {
  // `ini` alone unescapes what is in quotes.
  const literal = text.replaceAll(/"[^"\n]*"$/gmu, (quoted) => quoted.replaceAll("\\", "\\\\"));
  return Rec.fromEntries(
    Arr.flatMap(Rec.toEntries(Ini.parse(literal)), ([name, entry]) =>
      Predicate.isObject(entry)
        ? Arr.map(
            Rec.toEntries(entry),
            ([key, value]) => [`[${name}].${key}`, String(value)] as const,
          )
        : [[name, String(entry)] as const],
    ),
  );
};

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
  readonly format: Runtime.PatchFormat;
  readonly fixture: string;
  /** Independent readers, one per dialect a server may load the file with. */
  readonly oracles: ReadonlyArray<(text: string) => unknown>;
  readonly flat: boolean;
  /** Scalars the file sets and keys it lacks: each must take any value `applies` accepts. */
  readonly keys: ReadonlyArray<string>;
  readonly strings: Arbitrary.Arbitrary<string>;
  readonly applies: (value: Runtime.PatchScalar) => boolean;
}

/** Words YAML 1.1 or 1.2 reads as something else than text. */
const RESERVED = ["0o17", "0x1f", "1_000", "12:30", ".inf", "2026-01-01", "y", "off", "False", "~"];
/** Characters that quote, escape, comment or break a line in some format. */
const HAZARDS = " \\'\"#:-=[]{}*&!%@|>\t\n\r\f\u0085\u2028\u007F\u0007aé日😀";

const upTo = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }));
/** Any character of Unicode: past the surrogates, a code stands for the one 2048 after it. */
const anyCharacter = Arbitrary.map(Arbitrary.schema(upTo(0x10_f7_ff)), (code) =>
  String.fromCodePoint(code < 0xd8_00 ? code : code + 0x8_00),
);

const joined = <A extends string>(
  part: Schema.Schema<A | ReadonlyArray<string>>,
  maxLength: number,
) =>
  Arbitrary.array(Arbitrary.schema(part), { maxLength }).pipe(
    Arbitrary.map((parts) => parts.flat().join("")),
  );

const written = joined(
  Schema.Union([
    Schema.Literals(RESERVED),
    Schema.Array(Schema.Literals(Arr.fromIterable(HAZARDS))).check(Schema.isMaxLength(6)),
    Schema.String,
  ]),
  4,
);
const anyString = Arbitrary.all([
  written,
  Arbitrary.array(anyCharacter, { maxLength: 4 }),
  Arbitrary.schema(Schema.Boolean),
]).pipe(
  Arbitrary.map(([text, characters, isFirst]) =>
    isFirst ? characters.join("") + text : text + characters.join(""),
  ),
);

/** INI dialects agree on bare text and on quotes around it, not on escapes, quotes or controls. */
const iniString = joined(
  Schema.Union([
    Schema.Literals(["true", "null", "0o17", "2026-01-01", " ; x", " # y", "a=b", "[s]"]),
    Schema.Array(Schema.Literals(Arr.fromIterable("azAZ_09 .:;#=[]/é日😀-"))).check(
      Schema.isMaxLength(12),
    ),
  ]),
  3,
);

/** What INI cannot hold: C0 controls, DEL and Unicode line breaks. */
const hasControl = (text: string) =>
  Arr.some(Arr.fromIterable(text), (character) => {
    const code = Option.getOrElse(Str.codePointAt(0)(character), () => 0);
    return code < 0x20 || code === 0x7f || code === 0x85 || code === 0x20_28 || code === 0x20_29;
  });

const scalars = (strings: Arbitrary.Arbitrary<string>): Arbitrary.Arbitrary<Runtime.PatchScalar> =>
  Arbitrary.all({
    kind: Arbitrary.schema(Schema.Literals(["text", "integer", "double", "boolean"])),
    text: strings,
    integer: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ minimum: -(2 ** 31), maximum: 2 ** 31 - 1 })),
    ),
    double: Arbitrary.map(Arbitrary.schema(Schema.Finite), (value) => value || 0),
    boolean: Arbitrary.schema(Schema.Boolean),
  }).pipe(Arbitrary.map(({ kind, ...drawn }) => drawn[kind]));

const SPECS: ReadonlyArray<Spec> = [
  {
    format: "properties",
    fixture: SERVER_PROPERTIES,
    oracles: [(text) => PropertiesFile.getProperties(text)],
    flat: true,
    keys: ["motd", "server-port", "level-seed", "rcon.password", "white-list", "level seed"],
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
    strings: Arbitrary.all([iniString, anyString, Arbitrary.schema(Schema.Boolean)]).pipe(
      Arbitrary.map(([bare, any, isBare]) => (isBare ? bare : any)),
    ),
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

const expectedOf = (spec: Spec, tree: unknown, key: string, value: Runtime.PatchScalar) =>
  spec.flat ? setIn(tree, [key], String(value)) : setIn(tree, Str.split(key, "."), value);

describe("storage/KeyPatchEngine property", () => {
  for (const spec of SPECS) {
    const baselines = Arr.map(spec.oracles, (oracle) => [oracle, oracle(spec.fixture)] as const);
    it.prop(
      `${spec.format}: only the target leaf changes, as independent parsers read it`,
      { key: Schema.Literals(spec.keys), value: scalars(spec.strings) },
      ({ key, value }) => {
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
      },
      { arbitrary: { seed: 20_261_122, runs: 150, size: 12 } },
    );
  }
});
