// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous SHA-256 of recipe YAML, matching the original revision hashes.
import * as NodeCrypto from "node:crypto";

import { Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Yaml from "yaml";

const OPEN = "{{";
const CLOSE = "}}";
/** How a template wrote a literal `{{` until now. */
const QUADRUPLE = "{{{{";
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** How many backslashes end at `at` in `text`, none before `from`. */
const slashesBefore = (text: string, from: number, at: number) => {
  let start = at;
  while (start > from && text[start - 1] === "\\") start--;
  return at - start;
};

/**
 * Rewrites `text` so that today's grammar writes what the old one did. Every `{{` it wrote out is
 * now `\{{`, and backslashes before any `{{`, plain text until now, are doubled. From syntax the
 * old grammar refused on, `text` stays as it was, and stays refused.
 */
const rewritten = (text: string, templated: boolean) => {
  let out = "";
  let from = 0;
  for (let at = text.indexOf(OPEN); at !== -1; at = text.indexOf(OPEN, from)) {
    out += text.slice(from, at) + "\\".repeat(slashesBefore(text, from, at));
    if (!templated || text.startsWith(QUADRUPLE, at)) {
      out += `\\${OPEN}`;
      from = at + (templated ? QUADRUPLE : OPEN).length;
      continue;
    }
    const close = text.indexOf(CLOSE, at + OPEN.length);
    if (close === -1 || !NAME.test(text.slice(at + OPEN.length, close).trim())) {
      return out + text.slice(at);
    }
    out += text.slice(at, close + CLOSE.length);
    from = close + CLOSE.length;
  }
  return out + text.slice(from);
};

const FileRows = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    templated: Schema.Literals([0, 1]),
    content: Schema.String,
  }),
);

const Entries = Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Unknown }));
const PatchRows = Schema.Array(
  Schema.Struct({
    unit_id: Schema.String,
    target: Schema.String,
    entries_json: Schema.fromJsonString(Entries),
  }),
);
const encodeEntries = Schema.encodeEffect(Schema.fromJsonString(Entries));

const RevisionRows = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    recipe_id: Schema.String,
    number: Schema.Int,
    yaml: Schema.String,
    hash: Schema.String,
    /** Whether it is the latest of a recipe still there. */
    head: Schema.Literals([0, 1]),
    builtin_hash: Schema.NullOr(Schema.String),
  }),
);

type Fields = Readonly<Record<string, unknown>>;

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const mapItems = (list: unknown, item: (fields: Fields) => Fields): unknown =>
  Array.isArray(list) ? list.map((each: unknown) => (isFields(each) ? item(each) : each)) : list;

/** A key's value has always been a template when it is text, in recipes and on servers alike. */
const entryNow = (entry: Fields): Fields =>
  typeof entry["value"] === "string" ? { ...entry, value: rewritten(entry["value"], true) } : entry;

const fileNow = ({ templated, ...file }: Fields): Fields =>
  typeof file["content"] === "string"
    ? { ...file, content: rewritten(file["content"], templated === true) }
    : file;

const recipeNow = (recipe: Fields): Fields => ({
  ...recipe,
  ...("managedFiles" in recipe ? { managedFiles: mapItems(recipe["managedFiles"], fileNow) } : {}),
  ...("keyPatches" in recipe
    ? {
        keyPatches: mapItems(recipe["keyPatches"], (patch) =>
          "entries" in patch ? { ...patch, entries: mapItems(patch["entries"], entryNow) } : patch,
        ),
      }
    : {}),
});

const MAX_ALIASES = 100;

const read = (text: string) => {
  const document = Yaml.parseDocument(text, { uniqueKeys: false });
  return document.errors.length > 0
    ? Result.fail(undefined)
    : Result.try({
        try: (): unknown => document.toJS({ maxAliasCount: MAX_ALIASES }),
        catch: () => undefined,
      }).pipe(Result.map((value) => ({ document, value })));
};

interface Splice {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

/** Where `node` is written: from its first character up to its value's end. */
const rangeOf = (node: unknown) =>
  Yaml.isScalar(node) ? Option.fromNullishOr(node.range) : Option.none<Yaml.Range>();

/** Replaces the text `node` is written as, in the style it has. */
const textSplice = (source: string, node: unknown, templated: boolean): ReadonlyArray<Splice> => {
  const range = Option.getOrUndefined(rangeOf(node));
  if (range === undefined || !Yaml.isScalar(node) || typeof node.value !== "string") return [];
  const value = rewritten(node.value, templated);
  if (value === node.value) return [];
  const [from, to] = range;
  // Only double quotes give a backslash a meaning of their own.
  const text =
    node.type === Yaml.Scalar.QUOTE_DOUBLE
      ? Yaml.stringify(value, { defaultStringType: "QUOTE_DOUBLE", lineWidth: 0 }).trimEnd()
      : rewritten(source.slice(from, to), templated);
  return [{ from, to, text }];
};

/** Takes the `templated` key out of `file`, with the line it has to itself. */
const flagSplice = (source: string, file: Yaml.YAMLMap): ReadonlyArray<Splice> => {
  const index = file.items.findIndex(({ key }) => Yaml.isScalar(key) && key.value === "templated");
  const pair = file.items[index];
  const key = Option.getOrUndefined(rangeOf(pair?.key));
  const value = Option.getOrUndefined(rangeOf(pair?.value));
  if (key === undefined || value === undefined) return [];
  const [from] = key;
  const [, to] = value;
  const flow = file.flow === true;
  const next = Option.getOrUndefined(rangeOf(file.items[index + 1]?.key));
  // First in its list item, or in a flow map: what follows takes its place.
  if (next !== undefined && (index === 0 || flow)) return [{ from, to: next[0], text: "" }];
  if (flow) return [{ from: source.lastIndexOf(",", from), to, text: "" }];
  const end = source.indexOf("\n", to);
  const line = source.lastIndexOf("\n", from) + 1;
  return [{ from: line, to: end === -1 ? source.length : end + 1, text: "" }];
};

const itemsOf = (node: unknown, key: string): ReadonlyArray<Yaml.YAMLMap> => {
  const list = Yaml.isMap(node) ? node.get(key, true) : undefined;
  return Yaml.isSeq(list) ? list.items.filter((item) => Yaml.isMap(item)) : [];
};

const splicesOf = (source: string, recipe: unknown): ReadonlyArray<Splice> => [
  ...itemsOf(recipe, "managedFiles").flatMap((file) => [
    ...textSplice(source, file.get("content", true), file.get("templated") === true),
    ...flagSplice(source, file),
  ]),
  ...itemsOf(recipe, "keyPatches")
    .flatMap((patch) => itemsOf(patch, "entries"))
    .flatMap((entry) => textSplice(source, entry.get("value", true), true)),
];

/**
 * A recipe's YAML under today's grammar, its comments and layout kept: only the parts that change
 * are. Where that does not read back as it should (an alias sharing text, say), the whole document
 * is written anew, without its comments. YAML that cannot be read names no recipe and stays.
 */
const yamlNow = (source: string): string => {
  const found = read(source);
  if (Result.isFailure(found) || !isFields(found.success.value)) return source;
  const wanted = recipeNow(found.success.value);
  if (Equal.equals(wanted, found.success.value)) return source;
  let spliced = source;
  const splices = splicesOf(source, found.success.document.contents);
  for (const { from, to, text } of splices.toSorted((a, b) => b.from - a.from)) {
    spliced = spliced.slice(0, from) + text + spliced.slice(to);
  }
  const back = read(spliced);
  return Result.isSuccess(back) && Equal.equals(back.success.value, wanted)
    ? spliced
    : Yaml.stringify(wanted, { aliasDuplicateObjects: false, lineWidth: 0 });
};

const files = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ids = yield* sql`
    SELECT id, templated, content FROM managed_file
    WHERE kind = 'text' AND instr(content, ${OPEN}) > 0
  `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(FileRows)), Effect.orDie);
  for (const file of ids) {
    const content = rewritten(file.content, file.templated === 1);
    if (content === file.content) continue;
    // The revision moves on, so an editor still holding the old text is refused.
    yield* sql`
      UPDATE managed_file SET content = ${content}, revision = revision + 1 WHERE id = ${file.id}
    `;
  }
  yield* sql`ALTER TABLE managed_file DROP COLUMN templated`;
});

const patches = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT unit_id, target, entries_json FROM key_patch WHERE instr(entries_json, ${OPEN}) > 0
  `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(PatchRows)), Effect.orDie);
  for (const patch of rows) {
    const entries = patch.entries_json.map(({ key, value }) => ({
      key,
      value: typeof value === "string" ? rewritten(value, true) : value,
    }));
    if (Equal.equals(entries, patch.entries_json)) continue;
    const json = yield* Effect.orDie(encodeEntries(entries));
    yield* sql`
      UPDATE key_patch SET entries_json = ${json}, revision = revision + 1
      WHERE unit_id = ${patch.unit_id} AND target = ${patch.target}
    `;
  }
});

const hashOf = (yaml: string) => `sha256:${NodeCrypto.hash("sha256", yaml)}`;

const EDITED = "# Edited on this node: alloco leaves this recipe as it is.\n";

/** `yaml` with a last line that keeps it from being any YAML alloco ships. */
const setApart = (yaml: string) => `${yaml}${yaml.endsWith("\n") ? "" : "\n"}${EDITED}`;

/**
 * A saved revision stays as it was written, and servers stay on theirs. One that reads otherwise
 * under today's format has its rewritten YAML in `recipe_revision_rewrite`, which is what to read
 * in its place. Where that is a recipe's latest, it is also appended as the next revision, and the
 * recipe's own revision moves on, so an editor still holding the old text is refused.
 */
const recipes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE recipe_revision_rewrite (
      revision_id TEXT PRIMARY KEY REFERENCES recipe_revision (id),
      yaml TEXT NOT NULL,
      hash TEXT NOT NULL
    ) STRICT
  `;
  yield* sql.unsafe(
    `CREATE TRIGGER recipe_revision_rewrite_immutable BEFORE UPDATE ON recipe_revision_rewrite
     BEGIN SELECT RAISE (ABORT, 'recipe_revision_rewrite rows are immutable'); END`,
  );
  const now = yield* Clock.currentTimeMillis;
  const revisions = yield* sql`
    SELECT v.id, v.recipe_id, v.number, v.yaml, v.hash, r.builtin_hash,
      r.deleted_at IS NULL AND v.number = (
        SELECT max(number) FROM recipe_revision WHERE recipe_id = r.id
      ) AS head
    FROM recipe_revision v JOIN recipe r ON r.id = v.recipe_id ORDER BY v.recipe_id, v.number
  `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(RevisionRows)), Effect.orDie);
  for (const revision of revisions) {
    const found = yamlNow(revision.yaml);
    if (found === revision.yaml) continue;
    // A built-in nobody edited stays one: its recorded hash follows its YAML. An edited one must
    // not become one, should the rewrite take out all that set it apart from the shipped YAML.
    const unedited = revision.hash === revision.builtin_hash;
    const yaml = !unedited && hashOf(found) === revision.builtin_hash ? setApart(found) : found;
    const hash = hashOf(yaml);
    yield* sql`
      INSERT INTO recipe_revision_rewrite (revision_id, yaml, hash)
      VALUES (${revision.id}, ${yaml}, ${hash})
    `;
    if (revision.head === 0) continue;
    // Migrations run before the ID counter opens: these rows get long IDs.
    const id = Ids.RecipeRevisionId.make(`rcv_${yield* Ids.unprefixed()}`);
    yield* sql`
      INSERT INTO recipe_revision (id, recipe_id, number, yaml, hash, created_at)
      VALUES (${id}, ${revision.recipe_id}, ${revision.number + 1}, ${yaml}, ${hash}, ${now})
    `;
    yield* sql`
      UPDATE recipe SET builtin_hash = ${unedited ? hash : revision.builtin_hash},
        revision = revision + 1, updated_at = ${now}
      WHERE id = ${revision.recipe_id}
    `;
  }
});

/**
 * Every managed file is a template, and `\{{` is how one writes a literal `{{`. Stored text is
 * rewritten so each file and key still comes out as it did: files that were literal, templates
 * that wrote `{{{{`, and the recipes they came from.
 */
export const migration = Effect.gen(function* () {
  yield* files;
  yield* patches;
  yield* recipes;
});
