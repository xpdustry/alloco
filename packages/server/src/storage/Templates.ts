/**
 * Pure `{{NAME}}` template parser and renderer for managed files.
 * Secret values are only ever rendered via `renderForHost`.
 */
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import { Invalid } from "#store/Errors.ts";

import { TemplateError } from "./Errors.ts";

/** Maximum UTF-8 byte size for both stored templates and rendered outputs. */
export const MAX_MANAGED_FILE_BYTES = 4 * 1024 * 1024;

export type Token =
  | { readonly _tag: "text"; readonly text: string }
  | { readonly _tag: "name"; readonly name: string };

export type TemplateValue =
  | { readonly kind: "value"; readonly value: string }
  | { readonly kind: "secret"; readonly value: Redacted.Redacted<string> };

export interface Builtins {
  readonly server: string;
  readonly project: string;
  /** Primary domain, or `null` if unclaimed (causes `ALLOCO_DOMAIN` to fail). */
  readonly domain: string | null;
  /** `https://<domain>`, or `null` when unclaimed or wildcard. */
  readonly url: string | null;
  /** Published ports keyed by recipe name (upper-cased with `-` as `_`) for `ALLOCO_PORT_<NAME>`. */
  readonly ports: Readonly<Record<string, number>>;
  /** Declared ports the server keeps private, keyed as `ports`, each as `name (8888/tcp)`. */
  readonly unpublished?: Readonly<Record<string, string>>;
}

/** Variable lookup layers in precedence order: unit, project, built-ins, then optional names. */
export interface TemplateContext {
  readonly server: ReadonlyMap<string, TemplateValue>;
  readonly project: ReadonlyMap<string, TemplateValue>;
  readonly builtins: Builtins;
  /**
   * Variables the server's recipe declares without requiring them or giving them a value. One left
   * unset fills in empty; any other name without a value is still refused, so a typo stays an error.
   */
  readonly optional?: ReadonlySet<string> | undefined;
}

type Source = "server" | "project" | "builtin" | "optional";

interface Resolved {
  readonly source: Source;
  readonly value: TemplateValue;
}

const OPEN = "{{";
const CLOSE = "}}";
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const PORT_PREFIX = "ALLOCO_PORT_";

/** How `Builtins.ports` keys the recipe port `name`: upper-cased, with `-` as `_`. */
export const portKey = (name: string) => Str.replaceAll("-", "_")(Str.toUpperCase(name));

/** The built-in holding the host port of the recipe port `name`. */
export const portBuiltin = (name: string) => `${PORT_PREFIX}${portKey(name)}`;

const syntax = (variable: string, detail: string) =>
  TemplateError.make({ reason: "syntax", variable, detail });

/** Parses `{{NAME}}` placeholders and `{{{{` literal escapes; rejects any other brace syntax. */
export const parse = (text: string): Result.Result<ReadonlyArray<Token>, TemplateError> => {
  const tokens: Array<Token> = [];
  let literal = "";
  let offset = 0;
  while (offset < text.length) {
    const open = Option.getOrUndefined(Str.indexOf(OPEN)(Str.slice(offset)(text)));
    if (open === undefined) {
      literal += Str.slice(offset)(text);
      break;
    }
    const at = offset + open;
    literal += Str.slice(offset, at)(text);
    if (Str.startsWith(`${OPEN}${OPEN}`)(Str.slice(at)(text))) {
      literal += OPEN;
      offset = at + OPEN.length * 2;
      continue;
    }
    const close = Option.getOrUndefined(Str.indexOf(CLOSE)(Str.slice(at + OPEN.length)(text)));
    if (close === undefined)
      return Result.fail(syntax("", "A {{ is never closed; write {{{{ for a literal {{."));
    const inner = Str.slice(at + OPEN.length, at + OPEN.length + close)(text);
    const name = Str.trim(inner);
    if (!NAME.test(name)) {
      return Result.fail(
        syntax(name, `{{${inner}}} is not supported: only {{NAME}} is filled in.`),
      );
    }
    if (literal !== "") tokens.push({ _tag: "text", text: literal });
    literal = "";
    tokens.push({ _tag: "name", name });
    offset = at + OPEN.length + close + CLOSE.length;
  }
  if (literal !== "") tokens.push({ _tag: "text", text: literal });
  return Result.succeed(tokens);
};

export const namesOf = (text: string): Result.Result<ReadonlyArray<string>, TemplateError> =>
  Result.map(parse(text), (tokens) =>
    Arr.dedupe(Arr.flatMap(tokens, (token) => (token._tag === "name" ? [token.name] : []))),
  );

const value = (text: string): TemplateValue => ({ kind: "value", value: text });

const builtin = (
  builtins: Builtins,
  name: string,
): Result.Result<TemplateValue, TemplateError> | undefined => {
  const missing = (what: string) =>
    Result.fail(
      TemplateError.make({
        reason: "missing_builtin",
        variable: name,
        detail: `${name} has no value. The server has no ${what} yet.`,
      }),
    );
  if (name === "ALLOCO_SERVER") return Result.succeed(value(builtins.server));
  if (name === "ALLOCO_PROJECT") return Result.succeed(value(builtins.project));
  if (name === "ALLOCO_DOMAIN") {
    return builtins.domain === null ? missing("domain") : Result.succeed(value(builtins.domain));
  }
  if (name === "ALLOCO_URL") {
    return builtins.url === null
      ? missing("exact primary hostname")
      : Result.succeed(value(builtins.url));
  }
  if (!Str.startsWith(PORT_PREFIX)(name)) return undefined;
  const key = Str.slice(PORT_PREFIX.length)(name);
  const port = builtins.ports[key];
  if (port !== undefined) return Result.succeed(value(String(port)));
  const unpublished = builtins.unpublished?.[key];
  return unpublished === undefined
    ? undefined
    : Result.fail(
        TemplateError.make({
          reason: "missing_builtin",
          variable: name,
          detail: `${name} has no value: the server's port ${unpublished} is not published. Publish it.`,
        }),
      );
};

const resolve = (
  context: TemplateContext,
  name: string,
): Result.Result<Resolved, TemplateError> => {
  const server = context.server.get(name);
  if (server !== undefined) return Result.succeed({ source: "server", value: server });
  const project = context.project.get(name);
  if (project !== undefined) return Result.succeed({ source: "project", value: project });
  const found = builtin(context.builtins, name);
  if (found !== undefined)
    return Result.map(found, (resolved) => ({ source: "builtin", value: resolved }));
  if (context.optional?.has(name) === true) {
    return Result.succeed({ source: "optional", value: value("") });
  }
  return Result.fail(
    TemplateError.make({
      reason: "unknown",
      variable: name,
      detail: `{{${name}}} is not a variable or built-in.`,
    }),
  );
};

const LINE_BREAK = /[\r\n]/u;

const ownLine = (tokens: ReadonlyArray<Token>, index: number) => {
  const before = tokens[index - 1];
  const after = tokens[index + 1];
  const opens = before === undefined || (before._tag === "text" && before.text.endsWith("\n"));
  const closes = after === undefined || (after._tag === "text" && /^\r?\n/u.test(after.text));
  return opens && closes;
};

/**
 * Rejects NUL bytes and inline line breaks (e.g. `motd={{MOTD}}` injecting extra config lines).
 * Multi-line values are allowed only when the placeholder occupies its own line (such as certs/keys).
 */
const unsafe = (name: string, filled: TemplateValue, multiline: boolean) => {
  const text = filled.kind === "secret" ? Redacted.value(filled.value) : filled.value;
  const refuse = (detail: string) =>
    Result.fail(TemplateError.make({ reason: "value", variable: name, detail }));
  if (Str.includes("\0")(text)) return refuse(`{{${name}}}'s value holds a NUL character.`);
  if (!multiline && LINE_BREAK.test(text)) {
    return refuse(
      `{{${name}}}'s value spans lines: only a {{${name}}} on a line of its own may take one.`,
    );
  }
  return undefined;
};

/** Returns UTF-8 byte length without encoding (lone surrogates count as 3 bytes for U+FFFD). */
export const utf8Length = (text: string) => Buffer.byteLength(text, "utf8");

const render = (text: string, context: TemplateContext, maxBytes: number) =>
  Result.flatMap(
    parse(text),
    (tokens): Result.Result<{ out: string; containsSecret: boolean }, TemplateError | Invalid> => {
      let out = "";
      let bytes = 0;
      let containsSecret = false;
      for (const [index, token] of tokens.entries()) {
        let piece: string;
        if (token._tag === "text") {
          piece = token.text;
        } else {
          const resolved = resolve(context, token.name);
          if (Result.isFailure(resolved)) return Result.fail(resolved.failure);
          const filled = resolved.success.value;
          const refused = unsafe(token.name, filled, ownLine(tokens, index));
          if (refused !== undefined) return refused;
          containsSecret ||= filled.kind === "secret";
          piece = filled.kind === "secret" ? Redacted.value(filled.value) : filled.value;
        }
        bytes += utf8Length(piece);
        if (bytes > maxBytes)
          return Result.fail(
            Invalid.make({
              code: "managed_file_too_large",
              detail: `This managed file is ${bytes} bytes. The limit is ${maxBytes} UTF-8 bytes.`,
            }),
          );
        out += piece;
      }
      return Result.succeed({ out, containsSecret });
    },
  );

/** Renders a template for host storage; secret-bearing outputs must be written `0400` to the unit UID. */
export const renderForHost = (
  text: string,
  context: TemplateContext,
  maxBytes = MAX_MANAGED_FILE_BYTES,
) =>
  Result.map(render(text, context, maxBytes), ({ out, containsSecret }) => ({
    content: Redacted.make(out),
    containsSecret,
  }));

const REDACTED = "<REDACTED_BY_ALLOCO>";

export const REDACTED_FALLBACK = `# Secret removed by Alloco (${REDACTED})\n`;

/**
 * Renders replacement text for a dropped secret-bearing managed file: substitutes `REDACTED` for
 * `secrets`, fills `plain` variables, and leaves other names intact. Falls back to a single
 * comment line if parsing, line-break validation, or size limits fail.
 */
export const redact = (
  text: string,
  plain: ReadonlyMap<string, string>,
  secrets: ReadonlySet<string>,
): string =>
  Result.match(parse(text), {
    onFailure: () => REDACTED_FALLBACK,
    onSuccess: (tokens) => {
      let out = "";
      let bytes = 0;
      for (const [index, token] of tokens.entries()) {
        let piece: string;
        if (token._tag === "text") {
          piece = token.text;
        } else if (secrets.has(token.name)) {
          piece = REDACTED;
        } else {
          const filled = plain.get(token.name);
          if (filled === undefined) {
            piece = `${OPEN}${token.name}${CLOSE}`;
          } else {
            if (unsafe(token.name, value(filled), ownLine(tokens, index)) !== undefined) {
              return REDACTED_FALLBACK;
            }
            piece = filled;
          }
        }
        bytes += utf8Length(piece);
        if (bytes > MAX_MANAGED_FILE_BYTES) return REDACTED_FALLBACK;
        out += piece;
      }
      return out;
    },
  });
