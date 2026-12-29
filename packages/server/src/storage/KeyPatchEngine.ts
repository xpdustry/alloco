/** Sets scalar keys in properties, INI, YAML and JSON files, leaving every other line as it is. */
import type { Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import * as JsoncParser from "jsonc-parser";
import * as Yaml from "yaml";

type Edited = Result.Result<string, string>;
type Edit = (text: string, key: string, value: Runtime.PatchScalar) => Edited;

const eolOf = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n");

const pathOf = (key: string) => Arr.filter(key.split("."), Str.isNonEmpty);

/** `edited`, once `key` has `value` in what a reader makes of it: `parsed`. */
const readBack = (edited: string, parsed: unknown, key: string, value: unknown): Edited => {
  const found = pathOf(key).reduce<unknown>(
    (at, part) => (Predicate.isObject(at) ? Reflect.get(at, part) : undefined),
    parsed,
  );
  return found === value
    ? Result.succeed(edited)
    : Result.fail(`${key} cannot be set without breaking the file`);
};

/** The text up to `at`, closed by a line break if it has lines. */
const linesUpTo = (text: string, at: number) => {
  const before = text.slice(0, at);
  return before === "" || before.endsWith("\n") ? before : `${before}${eolOf(text)}`;
};

const unicodeEscape = (character: string) =>
  `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;

/** One logical entry: a backslash joins the next line, and escapes a separator in the key. */
const PROPERTY =
  /^[ \t\f]*(?<key>(?:\\(?:\r\n|[^])|[^\\\s=:#!])(?:\\(?:\r\n|[^])|[^\\\s=:])*)(?<separator>[ \t\f]*[=:]?[ \t\f]*)(?<value>(?:\\(?:\r\n|[^])|[^\\\r\n])*)/gmu;

const PROPERTY_ESCAPE = /\\(?:u(?<code>[0-9a-f]{4})|(?:\r?\n)[ \t\f]*|(?<character>[^]))/giu;
const LETTERS: Readonly<Record<string, string>> = { t: "\t", n: "\n", r: "\r", f: "\f" };

const unescapeProperty = (text: string) =>
  text.replaceAll(PROPERTY_ESCAPE, (_, code?: string, character = "") =>
    code === undefined
      ? (LETTERS[character] ?? character)
      : String.fromCharCode(Number.parseInt(code, 16)),
  );

const escapeProperty = (text: string) =>
  text
    .replaceAll("\\", "\\\\")
    .replaceAll("\n", "\\n")
    .replaceAll(/\p{Cc}/gu, unicodeEscape);

const properties: Edit = (text, key, value) => {
  const encoded = escapeProperty(String(value)).replace(/^ /u, "\\ ");
  const entry = Arr.fromIterable(text.matchAll(PROPERTY)).findLast(
    ({ groups }) => unescapeProperty(groups?.["key"] ?? "") === key,
  );
  if (entry === undefined) {
    // A last line that ends in a backslash would take the new one as its own.
    const continued = /\\\r?\n?$/u.test(text) ? eolOf(text) : "";
    const name = escapeProperty(key).replaceAll(/[ =:#!]/gu, "\\$&");
    return Result.succeed(
      `${linesUpTo(text, text.length)}${continued}${name}=${encoded}${eolOf(text)}`,
    );
  }
  const old = entry.groups?.["value"] ?? "";
  const end = entry.index + entry[0].length;
  const separator = entry.groups?.["separator"] === "" ? "=" : "";
  return Result.succeed(
    `${text.slice(0, end - old.length)}${separator}${encoded}${text.slice(end)}`,
  );
};

const INI_KEY = /^\[(?<section>.*?)\]\.(?<name>.+)$|^(?<global>[^[].*)$/u;
const INI_HEADER = /^\s*\[(?<name>[^\]]*)\]\s*(?:[;#].*)?$/u;
const INI_ENTRY =
  /^(?<lead>\s*(?<name>[^\s=:;#[][^=:]*?)(?<separator>\s*[=:]\s*))(?:(?<quote>").*?"(?=\s*(?:[;#]|$))|.*?(?=\s+;|\s*$))/u;
/** What a reader would cut short or strip from a bare value. */
const INI_NEEDS_QUOTES = /[;#]|^\s|\s$|^".*"$|^'.*'$/u;

const encodeIni = (value: Runtime.PatchScalar, wasQuoted: boolean): Edited => {
  const text = String(value);
  if (/[\p{Cc}\u2028\u2029]/u.test(text)) {
    return Result.fail("INI values cannot contain line breaks or control characters");
  }
  if (!wasQuoted && !INI_NEEDS_QUOTES.test(text)) return Result.succeed(text);
  return text.includes('"')
    ? Result.fail("INI values needing quotes cannot contain double quotes")
    : Result.succeed(`"${text}"`);
};

const ini: Edit = (text, key, value) => {
  const wanted = INI_KEY.exec(key)?.groups;
  if (wanted === undefined) return Result.fail(`${key} is not [section].key`);
  const section = wanted["section"];
  const name = wanted["name"] ?? wanted["global"];
  const lines = text.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  let current: string | undefined;
  let separator: string | undefined;
  let entry: number | undefined;
  let last = section === undefined ? -1 : undefined;
  for (const [index, line] of lines.entries()) {
    const header = INI_HEADER.exec(line)?.groups;
    if (header !== undefined) current = header["name"]?.trim();
    const groups = INI_ENTRY.exec(line)?.groups;
    separator ??= groups?.["separator"];
    if (current !== section) continue;
    if (line.trim() !== "") last = index;
    if (groups?.["name"] === name) entry = index;
  }
  const old = entry === undefined ? undefined : INI_ENTRY.exec(lines[entry] ?? "");
  return Result.map(encodeIni(value, old?.groups?.["quote"] !== undefined), (encoded) => {
    if (entry !== undefined && old !== null && old !== undefined) {
      lines[entry] = `${old.groups?.["lead"] ?? ""}${encoded}${old.input.slice(old[0].length)}`;
    } else {
      const added = `${name}${separator ?? "="}${encoded}`;
      if (last !== undefined) lines.splice(last + 1, 0, added);
      else lines.push(...(lines.length === 0 ? [] : [""]), `[${section}]`, added);
    }
    return `${lines.join(eolOf(text))}${eolOf(text)}`;
  });
};

const doubleQuoted = (text: string) =>
  Yaml.stringify(text, { defaultStringType: "QUOTE_DOUBLE", doubleQuotedAsJSON: true })
    .trimEnd()
    .replaceAll(/[\u007F-\u009F\u2028\u2029]/gu, unicodeEscape);

/** Whether the text reads back as itself bare. Bukkit and Paper read YAML 1.1, most others 1.2. */
const isPlainYaml = (text: string) =>
  /^[\w./](?:[\w ./-]*[\w./-])?$/u.test(text) &&
  Arr.every(["1.1", "1.2"] as const, (version) => Yaml.parse(text, { version }) === text);

const encodeYaml = (value: Runtime.PatchScalar, style: Yaml.Scalar.Type | undefined) => {
  if (typeof value !== "string") return String(value);
  if (style === "QUOTE_SINGLE" && !/[\p{Cc}\u2028\u2029]/u.test(value)) {
    return `'${value.replaceAll("'", "''")}'`;
  }
  return style === "PLAIN" && isPlainYaml(value) ? value : doubleQuoted(value);
};

const insertYaml = (
  text: string,
  end: number,
  path: ReadonlyArray<string>,
  value: Runtime.PatchScalar,
  { indent, step }: { readonly indent: number; readonly step: number },
) => {
  const newline = text.indexOf("\n", end);
  const at = text[end - 1] === "\n" ? end : newline === -1 ? text.length : newline + 1;
  const lines = Arr.map(path, (part, depth) => {
    const name = `${" ".repeat(indent + depth * step)}${encodeYaml(part, "PLAIN")}:`;
    return depth === path.length - 1 ? `${name} ${encodeYaml(value, "PLAIN")}` : name;
  });
  const eol = eolOf(text);
  return Result.succeed(`${linesUpTo(text, at)}${lines.join(eol)}${eol}${text.slice(at)}`);
};

const replaceYaml = (
  text: string,
  key: string,
  node: unknown,
  value: Runtime.PatchScalar,
): Edited => {
  if (!Yaml.isScalar(node) || node.range == null || node.type?.startsWith("BLOCK") === true) {
    return Result.fail(`${key} is not a scalar`);
  }
  if (node.anchor !== undefined) return Result.fail(`${key} is an anchor other keys may use`);
  const [start, end] = node.range;
  const encoded = encodeYaml(value, node.value === null ? "PLAIN" : node.type);
  const lead = text[start - 1] === ":" ? " " : "";
  const trail = text[end] === "#" ? " " : "";
  return Result.succeed(`${text.slice(0, start)}${lead}${encoded}${trail}${text.slice(end)}`);
};

const isNothing = (node: unknown) =>
  node === null ||
  node === undefined ||
  (Yaml.isScalar(node) && node.value === null && node.source === "");

const endOf = (node: unknown) => (Yaml.isNode(node) ? node.range?.[1] : undefined);

const editYaml: Edit = (text, key, value) => {
  const [document, another] = Yaml.parseAllDocuments(text);
  if (another !== undefined) return Result.fail("the file has several YAML documents");
  const error = document?.errors[0];
  if (error !== undefined) {
    return Result.fail(`the file is not valid YAML: ${error.message.split("\n")[0]}`);
  }
  const path = pathOf(key);
  let node: unknown = document?.contents;
  let end = text.length;
  let layout = { indent: 0, step: 2 };
  for (const [depth, part] of path.entries()) {
    const rest = path.slice(depth);
    if (isNothing(node)) return insertYaml(text, end, rest, value, layout);
    const parent = path.slice(0, depth).join(".") || "the document";
    if (!Yaml.isMap(node)) return Result.fail(`${parent} is not a mapping`);
    if (node.flow === true) return Result.fail(`${parent} is a flow mapping`);
    if (node.anchor !== undefined) {
      return Result.fail(`${parent} is an anchor other keys may use`);
    }
    const start = node.range?.[0] ?? 0;
    const indent = start - (text.lastIndexOf("\n", start - 1) + 1);
    layout = { indent, step: indent > layout.indent - layout.step ? layout.step : 2 };
    const found = node.items.findLast(
      (pair) => Yaml.isScalar(pair.key) && String(pair.key.value) === part,
    );
    if (found === undefined) {
      const last = node.items.at(-1);
      const after = endOf(last?.value) ?? endOf(last?.key) ?? text.length;
      return insertYaml(text, after, rest, value, layout);
    }
    end = endOf(found.key) ?? text.length;
    layout = { indent: indent + 2, step: 2 };
    node = found.value;
  }
  return replaceYaml(text, key, node, value);
};

const yaml: Edit = (text, key, value) =>
  Result.flatMap(editYaml(text, key, value), (edited) => {
    const document = Yaml.parseDocument(edited);
    const parsed = Result.try({
      try: (): unknown => (document.errors.length === 0 ? document.toJS() : null),
      catch: (cause) =>
        `the file cannot be read: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
    });
    return Result.flatMap(parsed, (tree) => readBack(edited, tree, key, value));
  });

const editJson: Edit = (text, key, value) => {
  const errors: Array<JsoncParser.ParseError> = [];
  const root = JsoncParser.parseTree(text, errors, { allowTrailingComma: true });
  const [error] = errors;
  if (root === undefined || error !== undefined) {
    const reason = error === undefined ? "" : `: ${JsoncParser.printParseErrorCode(error.error)}`;
    return Result.fail(`the file is not valid JSON${reason}`);
  }
  const path = pathOf(key);
  for (const depth of path.keys()) {
    const parent = path.slice(0, depth);
    const type = JsoncParser.findNodeAtLocation(root, parent)?.type ?? "object";
    if (type !== "object") {
      return Result.fail(`${key}: ${parent.join(".") || "the document"} is not an object`);
    }
  }
  const type = JsoncParser.findNodeAtLocation(root, path)?.type;
  if (type === "object" || type === "array") return Result.fail(`${key} is not a scalar`);
  const indent = /^(?<indent>[ \t]+)["/]/mu.exec(text)?.groups?.["indent"] ?? "  ";
  const edits = JsoncParser.modify(text, path, value, {});
  const edited = JsoncParser.applyEdits(text, edits);
  const [added] = edits;
  if (type !== undefined || added === undefined) return Result.succeed(edited);
  // The braces of an object that was empty get lines of their own too.
  const closes = edited[added.offset + added.content.length] === "}" ? 1 : 0;
  const range = { offset: added.offset - 1, length: added.content.length + 1 + closes };
  const layout = JsoncParser.format(edited, range, {
    insertSpaces: !indent.startsWith("\t"),
    tabSize: indent.startsWith("\t") ? 4 : indent.length,
    eol: eolOf(text),
  });
  return Result.succeed(JsoncParser.applyEdits(edited, layout));
};

const json: Edit = (text, key, value) =>
  Result.flatMap(editJson(text, key, value), (edited) =>
    readBack(edited, JsoncParser.parse(edited, [], { allowTrailingComma: true }), key, value),
  );

const EDITS: Readonly<Record<Runtime.PatchFormat, Edit>> = { properties, ini, yaml, json };

export const patch = (
  format: Runtime.PatchFormat,
  text: string,
  entries: ReadonlyArray<Runtime.KeyPatchEntry>,
) => {
  let current = text;
  const applied: Array<string> = [];
  const warnings: Array<{ readonly key: string; readonly reason: string }> = [];
  for (const { key, value } of entries) {
    const next = EDITS[format](current, key, value);
    if (Result.isFailure(next)) {
      warnings.push({ key, reason: next.failure });
    } else {
      current = next.success;
      applied.push(key);
    }
  }
  return { text: current, applied, warnings };
};
