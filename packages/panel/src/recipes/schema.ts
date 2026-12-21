/**
 * The recipe format as the node publishes it (`pnpm gen:api` writes `recipe.schema.json` from the
 * contract). The form takes its limits, help and defaults from here, and a hint about the value a
 * field holds. The node's answer to `POST /v1/recipe-checks` is the authority on the recipe.
 */
import document from "@alloco/contract/recipe.schema.json" with { type: "json" };

import { getIn, isList, isObj, type Json, type Path } from "./draft.ts";

interface Schema {
  readonly $ref?: string;
  readonly type?: string;
  readonly enum?: ReadonlyArray<string>;
  readonly pattern?: string;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly properties?: { readonly [key: string]: Schema };
  readonly patternProperties?: { readonly [key: string]: Schema };
  readonly additionalProperties?: boolean;
  readonly required?: ReadonlyArray<string>;
  readonly items?: Schema;
  readonly anyOf?: ReadonlyArray<Schema>;
  readonly title?: string;
  readonly description?: string;
  readonly default?: unknown;
  readonly deprecated?: boolean;
}

const ROOT: Schema & { readonly $defs: { readonly [key: string]: Schema } } = document;

const resolve = (schema: Schema): Schema => {
  const name = schema.$ref?.replace("#/$defs/", "");
  const target = name === undefined ? undefined : ROOT.$defs[name];
  return target === undefined ? schema : resolve(target);
};

const regexes = new Map<string, RegExp | null>();
const regexOf = (pattern: string) => {
  if (!regexes.has(pattern)) {
    try {
      regexes.set(pattern, new RegExp(pattern, "u"));
    } catch {
      regexes.set(pattern, null);
    }
  }
  return regexes.get(pattern) ?? null;
};

const matches = (pattern: string, text: string) => regexOf(pattern)?.test(text) ?? true;

// ---------------------------------------------------------------------------------------------
// A hint about one field's own value, in plain words. The node checks the whole recipe.

export interface Problem {
  readonly path: Path;
  readonly message: string;
}

/** Patterns the format repeats, named by what they ask for. */
const PATTERN_WORDS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /^\^\[a-z0-9\]\[a-z0-9-\]/u,
    "Use lowercase letters, digits and dashes, starting with a letter or digit.",
  ],
  [
    /^\^\[a-z\]\[a-z0-9 -\]/u,
    "Use lowercase letters, digits, spaces and dashes, starting with a letter.",
  ],
  [/^\^\\\/\(\?:/u, "Use a full path that starts with /, such as /data."],
  [/^\^\\\/\[/u, "Start it with /."],
  [/^\^\[A-Za-z0-9-\]\+\\\//u, "Use owner/name, such as Anuken/Mindustry."],
  [/^\^\[A-Z_\]\[A-Z0-9_\]/u, "Use capitals, digits and underscores, such as MAX_PLAYERS."],
  [
    /^\^\[A-Za-z_\]\[A-Za-z0-9_\]/u,
    "Use letters, digits and underscores, not starting with a digit.",
  ],
];

const patternWords = (pattern: string) =>
  PATTERN_WORDS.find(([shape]) => shape.test(pattern))?.[1] ?? "This is not in the expected form.";

const number = (value: number) => value.toLocaleString("en");

const rangeWords = (schema: Schema) => {
  const { minimum: min, maximum: max } = schema;
  if (min !== undefined && max !== undefined)
    return `Use a whole number from ${number(min)} to ${number(max)}.`;
  if (min !== undefined) return `Use a whole number of at least ${number(min)}.`;
  return `Use a whole number up to ${number(max ?? 0)}.`;
};

const TYPE_WORDS: { readonly [type: string]: string } = {
  string: "Use text here. In the YAML, quote it.",
  integer: "Use a whole number.",
  number: "Use a number.",
  boolean: "Use yes or no.",
  object: "This needs fields of its own.",
  array: "This needs a list.",
};

const isType = (value: Json, type: string) => {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "number":
      return typeof value === "number";
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return isObj(value);
    case "array":
      return isList(value);
    default:
      return true;
  }
};

/** All branches of a union, unions inside it included. */
const branchesOf = (schema: Schema): ReadonlyArray<Schema> => {
  const resolved = resolve(schema);
  return resolved.anyOf === undefined ? [resolved] : resolved.anyOf.flatMap(branchesOf);
};

/**
 * The branch a value means: one of its type whose fixed values it has (a ready check's `type`),
 * then the one that knows most of its keys (a step's `shell`).
 */
const branchOf = (value: Json, schema: Schema) => {
  const branches = branchesOf(schema);
  const keys = isObj(value) ? Object.keys(value) : [];
  const fixedFits = (branch: Schema) =>
    Object.entries(branch.properties ?? {}).every(([key, inner]) => {
      const fixed = resolve(inner).enum;
      if (fixed?.length !== 1 || !isObj(value)) return true;
      return key in value ? value[key] === fixed[0] : !(branch.required ?? []).includes(key);
    });
  const known = (branch: Schema) =>
    keys.filter((key) => branch.properties?.[key] !== undefined).length;
  const fitting = branches.filter(
    (branch) => (branch.type === undefined || isType(value, branch.type)) && fixedFits(branch),
  );
  const pool = fitting.length > 0 ? fitting : branches;
  return pool.reduce((best, each) => (known(each) > known(best) ? each : best));
};

const textHint = (value: string, schema: Schema) => {
  if (schema.minLength !== undefined && value.length < schema.minLength)
    return value === "" ? "Fill this in." : `Use at least ${schema.minLength} characters.`;
  if (schema.maxLength !== undefined && value.length > schema.maxLength)
    return `Keep it to ${number(schema.maxLength)} characters.`;
  if (schema.pattern !== undefined && !matches(schema.pattern, value))
    return value === "" ? "Fill this in." : patternWords(schema.pattern);
  return null;
};

const numberHint = (value: number, schema: Schema) =>
  (schema.minimum !== undefined && value < schema.minimum) ||
  (schema.maximum !== undefined && value > schema.maximum)
    ? rangeWords(schema)
    : null;

/** What is wrong with a single value for its schema: its type, choices, length, pattern or range. */
const hintOf = (value: Json, schema: Schema): string | null => {
  if (schema.type !== undefined && !isType(value, schema.type))
    return TYPE_WORDS[schema.type] ?? "This is not in the expected form.";
  if (schema.enum !== undefined && !(typeof value === "string" && schema.enum.includes(value)))
    return `Choose one of ${schema.enum.join(", ")}.`;
  if (typeof value === "string") return textHint(value, schema);
  return typeof value === "number" ? numberHint(value, schema) : null;
};

// ---------------------------------------------------------------------------------------------
// What the form shows about a field.

/** The schema of the value at `path`, picking a union's branch by the value there. */
const schemaAt = (root: Json, path: Path): Schema | undefined => {
  let schema: Schema | undefined = resolve(ROOT);
  for (const [index, part] of path.entries()) {
    if (schema === undefined) return undefined;
    if (schema.anyOf !== undefined)
      schema = branchOf(getIn(root, path.slice(0, index)) ?? {}, schema);
    const next: Schema | undefined =
      typeof part === "number"
        ? schema.items
        : (schema.properties?.[part] ??
          Object.entries(schema.patternProperties ?? {}).find(([pattern]) =>
            matches(pattern, part),
          )?.[1]);
    schema = next === undefined ? undefined : resolve(next);
  }
  if (schema?.anyOf !== undefined) return branchOf(getIn(root, path) ?? {}, schema);
  return schema;
};

/** A hint for the value a field holds, shown at the field while the node has its say. */
export const hintAt = (root: Json, path: Path): string | null => {
  const value = getIn(root, path);
  const schema = schemaAt(root, path);
  return value === undefined || value === null || schema === undefined
    ? null
    : hintOf(value, schema);
};

/** Help text for a field: the format's own words, without its code marks. */
export const helpAt = (root: Json, path: Path): string | undefined =>
  schemaAt(root, path)?.description?.replaceAll("`", "");

export const defaultAt = (root: Json, path: Path): string | number | boolean | undefined => {
  const value = schemaAt(root, path)?.default;
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? value
    : undefined;
};

export interface Bounds {
  readonly min: number | undefined;
  readonly max: number | undefined;
}

export const boundsAt = (root: Json, path: Path): Bounds => {
  const schema = schemaAt(root, path);
  return { min: schema?.minimum, max: schema?.maximum };
};

export const choicesAt = (root: Json, path: Path): ReadonlyArray<string> =>
  schemaAt(root, path)?.enum ?? [];

/** The format knows this key: kept parts it does not know are flagged. */
export const isKnown = (root: Json, path: Path) => schemaAt(root, path) !== undefined;
