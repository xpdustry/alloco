/**
 * Pure `{{NAME}}` template parser and renderer for managed files.
 * Secret values are only ever rendered via `renderForHost`; `preview` masks them first.
 */
import { TemplateSyntax } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import * as Builtins from "#catalog/BuiltinVariables.ts";
import { Invalid } from "#store/StoreErrors.ts";

const { TemplateError } = TemplateSyntax;
type TemplateError = TemplateSyntax.TemplateError;

/** Maximum UTF-8 byte size for both stored templates and rendered outputs. */
export const MAX_MANAGED_FILE_BYTES = 4 * 1024 * 1024;

export type TemplateValue =
  | { readonly kind: "value"; readonly value: string }
  | { readonly kind: "secret"; readonly value: Redacted.Redacted<string> };

/** Variable lookup layers in precedence order: unit, project, built-ins, then optional names. */
export interface TemplateContext {
  /** Inaccessible inherited names must not fall through to a built-in or optional value. */
  readonly hidden?: ReadonlySet<string> | undefined;
  readonly server: ReadonlyMap<string, TemplateValue>;
  readonly project: ReadonlyMap<string, TemplateValue>;
  readonly builtins: Builtins.Builtins;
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

const { parse } = TemplateSyntax;
export const { portBuiltin, namesOf, fillsValues } = TemplateSyntax;
export { parse };

const value = (text: string): TemplateValue => ({ kind: "value", value: text });

const supplied = (builtin: Builtins.Builtin): Result.Result<TemplateValue, TemplateError> =>
  builtin.value === null
    ? Result.fail(
        TemplateError.make({
          reason: "missing_builtin",
          variable: builtin.key,
          detail: `${builtin.key} has no value. ${builtin.unavailable ?? ""}`.trimEnd(),
        }),
      )
    : Result.succeed(value(builtin.value));

type BuiltinsByKey = ReadonlyMap<string, Builtins.Builtin>;

const unknownName = (name: string) =>
  Result.fail(
    TemplateError.make({
      reason: "unknown",
      variable: name,
      detail: `{{${name}}} is not a variable or built-in.`,
    }),
  );

const resolve = (
  context: TemplateContext,
  builtins: BuiltinsByKey,
  name: string,
): Result.Result<Resolved, TemplateError> => {
  const server = context.server.get(name);
  if (server !== undefined) return Result.succeed({ source: "server", value: server });
  if (context.hidden?.has(name) === true) return unknownName(name);
  const project = context.project.get(name);
  if (project !== undefined) return Result.succeed({ source: "project", value: project });
  const builtin = builtins.get(name);
  if (builtin !== undefined)
    return Result.map(supplied(builtin), (resolved) => ({ source: "builtin", value: resolved }));
  if (context.optional?.has(name) === true) {
    return Result.succeed({ source: "optional", value: value("") });
  }
  return unknownName(name);
};

const LINE_BREAK = /[\r\n]/u;

const ownLine = (tokens: ReadonlyArray<TemplateSyntax.Token>, index: number) => {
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
      const builtins: BuiltinsByKey = new Map(
        Arr.map(Builtins.entriesOf(context.builtins), (builtin) => [builtin.key, builtin] as const),
      );
      for (const [index, token] of tokens.entries()) {
        let piece: string;
        if (token._tag === "text") {
          piece = token.text;
        } else {
          const resolved = resolve(context, builtins, token.name);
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

/** What a preview shows for every secret, whatever its value or length. */
export const SECRET_MASK = "••••••••";

const masked = (values: ReadonlyMap<string, TemplateValue>): ReadonlyMap<string, TemplateValue> =>
  new Map(
    Arr.map([...values], ([name, filled]): readonly [string, TemplateValue] => [
      name,
      filled.kind === "secret" ? { kind: "secret", value: Redacted.make(SECRET_MASK) } : filled,
    ]),
  );

/**
 * Renders a template for a person to read. Secrets are masked before anything is rendered or
 * checked, so neither the output nor a refusal depends on a secret's value.
 */
export const preview = (
  text: string,
  context: TemplateContext,
  maxBytes = MAX_MANAGED_FILE_BYTES,
) =>
  Result.map(
    render(
      text,
      { ...context, server: masked(context.server), project: masked(context.project) },
      maxBytes,
    ),
    ({ out, containsSecret }) => ({ content: out, containsSecret }),
  );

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
            piece = `{{${token.name}}}`;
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
