import { RecipeFormat, RecipeLimits, TemplateSyntax } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Yaml from "yaml";

const { MAX_BYTES, MAX_TOKENS } = RecipeLimits;

/** Aliases a saved revision may use; a new one may use none, as one repeats a long value cheaply. */
const MAX_SAVED_ALIASES = 100;

export class RecipeInvalid extends Schema.TaggedError<RecipeInvalid>()("RecipeInvalid", {
  issues: Schema.Array(
    Schema.Struct({
      path: Schema.Array(Schema.Union([Schema.String, Schema.Int])),
      message: Schema.String,
    }),
  ),
}) {
  override get message() {
    const lines = Arr.map(this.issues, (issue) => `  - ${RecipeFormat.issueText(issue)}`);
    return `invalid recipe:\n${Arr.join(lines, "\n")}`;
  }
}

type Parsed<A> = Result.Result<A, RecipeInvalid>;

const invalid = (issues: ReadonlyArray<RecipeFormat.Issue>) => RecipeInvalid.make({ issues });

/** A problem of the document as a whole. */
const unreadable = (message: string) => invalid([{ path: [], message }]);

/** Whether `text` holds more than `MAX_TOKENS` tokens, lexing no further than that. */
const hasTooManyTokens = (text: string) => {
  const tokens = new Yaml.Lexer().lex(text);
  for (let count = 0; !(tokens.next().done ?? false); count++) {
    if (count >= MAX_TOKENS) return true;
  }
  return false;
};

const yamlOf = (text: string, maxAliasCount: number): Parsed<unknown> => {
  const document = Yaml.parseDocument(text);
  if (document.errors.length > 0) {
    const issues = Arr.map(document.errors, ({ message }) => ({
      path: [],
      message: `yaml: ${message}`,
    }));
    return Result.fail(invalid(issues));
  }
  return Result.try({
    try: (): unknown => document.toJS({ maxAliasCount }),
    catch: () => unreadable("yaml: too many aliases (*name): write the value out where it is used"),
  });
};

const decoded = (raw: unknown) => Result.mapError(RecipeFormat.validate(raw), invalid);

/** Reads a saved revision: every one an earlier version took still parses. */
export const parse = (text: string): Parsed<RecipeFormat.Recipe> =>
  Result.flatMap(yamlOf(text, MAX_SAVED_ALIASES), (raw) =>
    decoded(RecipeFormat.withoutRetired(raw)),
  );

const checkTemplates = (recipe: RecipeFormat.Recipe): Parsed<RecipeFormat.Recipe> => {
  const issues = Arr.flatMap(recipe.managedFiles, ({ content }, index) =>
    Result.match(TemplateSyntax.parse(content), {
      onFailure: ({ detail }) => [{ path: ["managedFiles", index, "content"], message: detail }],
      onSuccess: () => [],
    }),
  );
  return issues.length > 0 ? Result.fail(invalid(issues)) : Result.succeed(recipe);
};

/** Reads a recipe about to be saved, refusing one that would be slow to check. */
export const parseNew = (text: string): Parsed<RecipeFormat.Recipe> => {
  if (new TextEncoder().encode(text).length > MAX_BYTES) {
    return Result.fail(unreadable(`larger than ${MAX_BYTES} bytes`));
  }
  if (hasTooManyTokens(text)) {
    return Result.fail(
      unreadable(`more than ${MAX_TOKENS} YAML tokens: shorten its lists or maps`),
    );
  }
  return yamlOf(text, 0).pipe(Result.flatMap(decoded), Result.flatMap(checkTemplates));
};
