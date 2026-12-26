import { RecipeFormat, RecipeLimits, TemplateSyntax } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";
import * as Yaml from "yaml";

import { RecipeInvalid } from "./RecipeFormatErrors.ts";

export interface ParsedRecipe {
  readonly recipe: RecipeFormat.Recipe;
  /** `sha256:<hex>` of the decoded recipe's canonical JSON. */
  readonly hash: string;
}

export const MAX_RECIPE_BYTES = RecipeLimits.MAX_BYTES;
/** Aliases a saved revision may use; a new one may use none (`parseNew`). */
const MAX_ALIASES = 100;
/** YAML tokens a new recipe may hold: the panel checks a form edit against the same limit. */
export const MAX_TOKENS = RecipeLimits.MAX_TOKENS;
/** Problems reported at most, the last saying how many more there are. */
export const MAX_PROBLEMS = 100;

const whole = (message: string): RecipeFormat.Issue => ({ path: [], message });

const capped = (issues: ReadonlyArray<RecipeFormat.Issue>) =>
  issues.length <= MAX_PROBLEMS
    ? issues
    : [
        ...issues.slice(0, MAX_PROBLEMS - 1),
        whole(`and ${issues.length - MAX_PROBLEMS + 1} more problems`),
      ];

const invalid = (all: ReadonlyArray<RecipeFormat.Issue>) => {
  const issues = capped(all);
  return RecipeInvalid.make({ issues: Arr.map(issues, RecipeFormat.issueText), at: issues });
};

/** Where a node sits: its key or index, under its parent's place. */
interface Place {
  readonly parent: Place | undefined;
  readonly key: string | number;
}

const pathOf = (place: Place | undefined): ReadonlyArray<string | number> => {
  const path: Array<string | number> = [];
  for (let at = place; at !== undefined; at = at.parent) path.push(at.key);
  return path.reverse();
};

interface Pending {
  readonly node: unknown;
  readonly place: Place | undefined;
}

const repeated = (
  pair: Yaml.Pair,
  key: unknown,
  place: Place | undefined,
  lines: Yaml.LineCounter,
): RecipeFormat.Issue => {
  const offset = Yaml.isNode(pair.key) ? (pair.key.range?.[0] ?? 0) : 0;
  const { line } = lines.linePos(offset);
  return {
    path: pathOf(place),
    message: `Map keys must be unique: ${String(key)} is repeated at line ${line}`,
  };
};

/** The nodes under `node` to walk next, noting in `found` each key its map repeats. */
const childrenOf = (
  { node, place }: Pending,
  lines: Yaml.LineCounter,
  found: Array<RecipeFormat.Issue>,
): ReadonlyArray<Pending> => {
  if (Yaml.isSeq(node)) {
    return node.items.map((item, index) => ({ node: item, place: { parent: place, key: index } }));
  }
  if (!Yaml.isMap(node)) return [];
  const seen = new Set<unknown>();
  return node.items.map((pair) => {
    const key = Yaml.isScalar(pair.key) ? pair.key.value : pair.key;
    if (seen.has(key)) found.push(repeated(pair, key, place, lines));
    seen.add(key);
    return { node: pair.value, place: { parent: place, key: String(key) } };
  });
};

/**
 * Keys set twice in one map, found in one pass with a set per map. The `yaml` library's own
 * check compares every pair of keys, which a document at the size limit turns into seconds.
 */
const duplicateKeys = (
  document: Yaml.Document,
  lines: Yaml.LineCounter,
): ReadonlyArray<RecipeFormat.Issue> => {
  const found: Array<RecipeFormat.Issue> = [];
  const pending: Array<Pending> = [{ node: document.contents, place: undefined }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const child of childrenOf(next, lines, found)) pending.push(child);
  }
  return found;
};

/** Whether `text` holds more than `MAX_TOKENS` tokens, lexing no further than that. */
const tooLong = (text: string) => {
  const tokens = new Yaml.Lexer().lex(text);
  for (let count = 0; !(tokens.next().done ?? false); count++) {
    if (count >= MAX_TOKENS) return true;
  }
  return false;
};

const yamlOf = (text: string, aliases: number): Result.Result<unknown, RecipeInvalid> => {
  // Escaping literal braces during migration can expand a previously valid saved revision.
  const limit = aliases === 0 ? MAX_RECIPE_BYTES : MAX_RECIPE_BYTES * 2;
  if (new TextEncoder().encode(text).length > limit) {
    return Result.fail(invalid([whole(`larger than ${limit} bytes`)]));
  }
  const lines = new Yaml.LineCounter();
  const document = Yaml.parseDocument(text, {
    uniqueKeys: false,
    prettyErrors: true,
    lineCounter: lines,
  });
  if (document.errors.length > 0) {
    return Result.fail(
      invalid(Arr.map(document.errors, (error) => whole(`yaml: ${error.message}`))),
    );
  }
  const twice = duplicateKeys(document, lines);
  if (twice.length > 0) return Result.fail(invalid(twice));
  return Result.try({
    try: (): unknown => document.toJS({ maxAliasCount: aliases }),
    catch: (error) =>
      invalid([
        whole(
          aliases === 0
            ? "yaml: aliases (*name) are not supported: write the value out where it is used"
            : `yaml: ${error instanceof Error ? error.message : "unreadable"}`,
        ),
      ]),
  });
};

const hashOf = (recipe: RecipeFormat.Recipe) => `sha256:${Crypto.sha256Hex(canonicalJson(recipe))}`;

const decoded = (raw: unknown): Result.Result<ParsedRecipe, RecipeInvalid> =>
  Result.mapBoth(RecipeFormat.validate(raw), {
    onFailure: invalid,
    onSuccess: (recipe) => ({ recipe, hash: hashOf(recipe) }),
  });

/** Reads a saved revision: every one an earlier version took still parses. */
export const parse = (text: string): Result.Result<ParsedRecipe, RecipeInvalid> =>
  Result.flatMap(yamlOf(text, MAX_ALIASES), (raw) => decoded(RecipeFormat.withoutRetired(raw)));

/**
 * Reads a recipe about to be saved, refusing what would be slow to check: too many tokens, or an
 * alias, which repeats a long value for the price of one token.
 */
export const parseNew = (text: string): Result.Result<ParsedRecipe, RecipeInvalid> =>
  tooLong(text)
    ? Result.fail(
        invalid([whole(`more than ${MAX_TOKENS} YAML tokens: shorten its lists or maps`)]),
      )
    : Result.flatMap(Result.flatMap(yamlOf(text, 0), decoded), (parsed) => {
        const issues: Array<RecipeFormat.Issue> = [];
        for (const [index, file] of parsed.recipe.managedFiles.entries()) {
          const checked = TemplateSyntax.parse(file.content);
          if (Result.isFailure(checked)) {
            issues.push({
              path: ["managedFiles", index, "content"],
              message: checked.failure.detail,
            });
          }
        }
        return issues.length > 0 ? Result.fail(invalid(issues)) : Result.succeed(parsed);
      });

/** What saving `text` as a recipe would be refused for, each problem at its path. */
export const problemsOf = (text: string): ReadonlyArray<RecipeFormat.Issue> => {
  const parsed = parseNew(text);
  if (Result.isSuccess(parsed)) return [];
  const { at, issues } = parsed.failure;
  return at ?? Arr.map(issues, (message) => whole(message));
};
