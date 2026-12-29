import { Catalog, RecipeFormat } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import { EXIT, stop } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Input from "./FileInput.ts";

export const check = Calls.command(
  "check",
  "Check a recipe's YAML without saving it (- for stdin)",
  { yaml: Argument.String("yaml") },
  Effect.fn("Recipes.check")(function* ({ yaml }) {
    const api = yield* Client.connect;
    const text = yield* Input.text(yaml);
    const checked = yield* api.catalog.checkRecipe({ payload: { yaml: text } });
    const isFine = checked.problems.length === 0;
    yield* Calls.print(
      checked,
      isFine ? ["ok"] : Arr.map(checked.problems, RecipeFormat.issueText),
    );
    if (!isFine) return yield* stop(EXIT.invalid, "error: the node would refuse this recipe");
  }),
);

const isDraft = Schema.is(Catalog.RecipeDraft);

/** The YAML, ending with what to look at before saving it as comments. */
export const draftLines = (answer: unknown): ReadonlyArray<Render.Line> => {
  if (!isDraft(answer)) return Render.human(answer);
  const problems = Arr.map(answer.problems, RecipeFormat.issueText);
  return [
    Render.program(answer.yaml.trimEnd()),
    ...Arr.map(answer.leftOut, (line) => `# left out: ${line}`),
    ...Arr.map(answer.copied, (line) => `# copied as written, review it: ${line}`),
    ...Arr.map(problems, (line) => `# to fix before saving: ${line}`),
  ];
};
