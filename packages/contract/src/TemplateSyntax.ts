/** Managed files and key patches share this syntax, including in recipes. */
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

export class TemplateError extends Schema.TaggedError<TemplateError>()("TemplateError", {
  reason: Schema.Literals(["syntax", "unknown", "missing_builtin", "secret", "value"]),
  variable: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

export type Token =
  | { readonly _tag: "text"; readonly text: string }
  | { readonly _tag: "name"; readonly name: string };

const OPEN = "{{";
const CLOSE = "}}";
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
export const PORT_PREFIX = "ALLOCO_PORT_";

/** How `Builtins.ports` keys the recipe port `name`: upper-cased, with `-` as `_`. */
export const portKey = (name: string) => Str.replaceAll("-", "_")(Str.toUpperCase(name));

/** The built-in holding the host port of the recipe port `name`. */
export const portBuiltin = (name: string) => `${PORT_PREFIX}${portKey(name)}`;

const syntax = (variable: string, detail: string) =>
  TemplateError.make({ reason: "syntax", variable, detail });

/** Parses `{{NAME}}` placeholders and backslash escapes; rejects any other brace syntax. */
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
    // Only runs immediately before an opener have meaning. Each pair emits one
    // backslash and a remaining single backslash quotes the opener.
    let start = at;
    while (start > offset && text[start - 1] === "\\") start--;
    const slashes = at - start;
    literal += Str.slice(offset, start + Math.floor(slashes / 2))(text);
    if (slashes % 2 === 1) {
      literal += OPEN;
      offset = at + OPEN.length;
      continue;
    }
    const close = Option.getOrUndefined(Str.indexOf(CLOSE)(Str.slice(at + OPEN.length)(text)));
    if (close === undefined)
      return Result.fail(syntax("", "A {{ is never closed; write \\{{ for a literal {{."));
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

/** Whether the template `content` fills any name in. Unparseable templates count as yes. */
export const fillsValues = (content: string) =>
  content.includes(OPEN) &&
  Result.match(namesOf(content), {
    onFailure: () => true,
    onSuccess: (names) => names.length > 0,
  });
