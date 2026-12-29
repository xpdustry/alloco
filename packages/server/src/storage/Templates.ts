/** Fills `{{NAME}}` in managed files and key patches. */
import { type Ids, TemplateSyntax } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

import * as Builtins from "#catalog/BuiltinVariables.ts";
import * as Environment from "#catalog/Environment.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";
import { Invalid } from "#store/StoreErrors.ts";

const { TemplateError } = TemplateSyntax;
type TemplateError = TemplateSyntax.TemplateError;

export const { fillsValues, namesOf } = TemplateSyntax;

/** Of a template, and of what it renders to. */
export const MAX_MANAGED_FILE_BYTES = 4 * 1024 * 1024;

export type TemplateValue =
  | { readonly kind: "value"; readonly value: string }
  | { readonly kind: "secret"; readonly value: Redacted.Redacted<string> };

/** A name is looked up in the server's variables, the project's, the built-ins, then `optional`. */
export interface TemplateContext {
  /** Project names the reader may not know of: unknown, whatever comes after them. */
  readonly hidden?: ReadonlySet<string> | undefined;
  readonly server: ReadonlyMap<string, TemplateValue>;
  readonly project: ReadonlyMap<string, TemplateValue>;
  readonly builtins: Builtins.Builtins;
  /** Names the recipe declares but does not require: empty while unset. */
  readonly optional?: ReadonlySet<string> | undefined;
}

export interface TemplateInputs extends Pick<TemplateContext, "builtins" | "optional"> {
  /** Read from the database if omitted. */
  readonly environment?: Environment.Environment | undefined;
}

type Lookup = (name: string) => Result.Result<TemplateValue, TemplateError>;

const plain = (value: string): TemplateValue => ({ kind: "value", value });

const lookupIn = (context: TemplateContext): Lookup => {
  const builtins = new Map(
    Arr.map(Builtins.entriesOf(context.builtins), (builtin) => [builtin.key, builtin]),
  );
  return (name) => {
    const own = context.server.get(name);
    if (own !== undefined) return Result.succeed(own);
    if (context.hidden?.has(name) !== true) {
      const project = context.project.get(name);
      if (project !== undefined) return Result.succeed(project);
      const builtin = builtins.get(name);
      if (typeof builtin?.value === "string") return Result.succeed(plain(builtin.value));
      if (builtin !== undefined) {
        const detail = `${name} has no value. ${builtin.unavailable ?? ""}`.trimEnd();
        return Result.fail(
          TemplateError.make({ reason: "missing_builtin", variable: name, detail }),
        );
      }
      if (context.optional?.has(name) === true) return Result.succeed(plain(""));
    }
    const detail = `{{${name}}} is not a variable or built-in.`;
    return Result.fail(TemplateError.make({ reason: "unknown", variable: name, detail }));
  };
};

/** Whether the name at `index` has its line to itself, as a certificate or a key does. */
const isAlone = (tokens: ReadonlyArray<TemplateSyntax.Token>, index: number) => {
  const before = tokens[index - 1];
  const after = tokens[index + 1];
  return (
    (before === undefined || (before._tag === "text" && before.text.endsWith("\n"))) &&
    (after === undefined || (after._tag === "text" && /^\r?\n/u.test(after.text)))
  );
};

const checkSize = (bytes: number, maxBytes: number) =>
  bytes > maxBytes
    ? Result.fail(
        Invalid.make({
          code: "managed_file_too_large",
          detail: `This managed file is ${bytes} bytes. The limit is ${maxBytes} UTF-8 bytes.`,
        }),
      )
    : Result.void;

const render = (template: string, lookup: Lookup, maxBytes: number) =>
  Result.gen(function* () {
    const tokens = yield* TemplateSyntax.parse(template);
    let content = "";
    let bytes = 0;
    let containsSecret = false;
    for (const [index, token] of tokens.entries()) {
      let text: string;
      if (token._tag === "text") {
        text = token.text;
      } else {
        const { name } = token;
        const found = yield* lookup(name);
        text = found.kind === "secret" ? Redacted.value(found.value) : found.value;
        containsSecret ||= found.kind === "secret";
        const refuse = (detail: string) =>
          Result.fail(TemplateError.make({ reason: "value", variable: name, detail }));
        if (text.includes("\0")) {
          yield* refuse(`{{${name}}}'s value contains a NUL character.`);
        }
        // `motd={{MOTD}}` must not let a value add settings of its own.
        if (/[\r\n]/u.test(text) && !isAlone(tokens, index)) {
          yield* refuse(
            `{{${name}}}'s value spans lines: only a {{${name}}} on a line of its own may take one.`,
          );
        }
      }
      bytes += Buffer.byteLength(text);
      yield* checkSize(bytes, maxBytes);
      content += text;
    }
    return { content, containsSecret };
  });

export const checkTemplate = (template: string) =>
  Result.andThen(
    checkSize(Buffer.byteLength(template), MAX_MANAGED_FILE_BYTES),
    TemplateSyntax.parse(template),
  );

export const renderForHost = (
  template: string,
  context: TemplateContext,
  maxBytes = MAX_MANAGED_FILE_BYTES,
) =>
  Result.map(render(template, lookupIn(context), maxBytes), ({ content, containsSecret }) => ({
    content: Redacted.make(content),
    containsSecret,
  }));

export const SECRET_MASK = "••••••••";

/** Renders for a person. Secrets are masked first, so not even a refusal depends on their value. */
export const preview = (
  template: string,
  context: TemplateContext,
  maxBytes = MAX_MANAGED_FILE_BYTES,
) => {
  const lookup = lookupIn(context);
  const masked: Lookup = (name) =>
    Result.map(lookup(name), (found) =>
      found.kind === "secret" ? { kind: "secret", value: Redacted.make(SECRET_MASK) } : found,
    );
  return render(template, masked, maxBytes);
};

const REDACTED = "<REDACTED_BY_ALLOCO>";

export const REDACTED_FALLBACK = `# Secret removed by Alloco (${REDACTED})\n`;

/** What replaces a rendered secret file nothing manages anymore: the same file without its secrets. */
export const redact = (template: string, variables: ReadonlyArray<Environment.Entry>) => {
  const values = new Map(Arr.map(variables, ({ key, value }) => [key, value]));
  const lookup: Lookup = (name) => {
    const found = values.get(name);
    if (found === undefined) return Result.succeed(plain(`{{${name}}}`));
    return Result.succeed(plain(found.kind === "secret" ? REDACTED : found.value));
  };
  return Result.match(render(template, lookup, MAX_MANAGED_FILE_BYTES), {
    onFailure: () => REDACTED_FALLBACK,
    onSuccess: ({ content }) => content,
  });
};

/** The unit's values. Without `reveal` no secret is decrypted: each is empty. */
export const load = Effect.fn("Templates.load")(function* (
  unit: Ids.UnitId,
  inputs: TemplateInputs,
  reveal: boolean,
) {
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;
  const environment = inputs.environment ?? (yield* readDb.read(Environment.read(unit)));
  const valuesOf = Effect.fnUntraced(function* (entries: ReadonlyArray<Environment.Entry>) {
    const values = new Map<string, TemplateValue>();
    for (const { key, value } of entries) {
      if (value.kind === "value") values.set(key, value);
      else {
        const secret = reveal ? yield* secrets.decryptVersion(value.version) : Redacted.make("");
        values.set(key, { kind: "secret", value: secret });
      }
    }
    return values;
  });
  const context: TemplateContext = {
    server: yield* valuesOf(environment.own),
    project: yield* valuesOf(environment.project),
    builtins: inputs.builtins,
    optional: inputs.optional,
  };
  return context;
});
