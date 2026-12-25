import { RecipeFormat, RecipeVariables } from "@alloco/contract";
import { Yaml } from "effect/encoding";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const RecipeVariable = Schema.Struct({
  key: Schema.String,
  description: Schema.String,
  type: Schema.Literals(RecipeVariables.TYPES),
  required: Schema.Boolean,
  secret: Schema.Boolean,
  generated: Schema.Boolean,
  defaultValue: Schema.NullOr(Schema.String),
  min: Schema.optionalKey(Schema.Finite),
  max: Schema.optionalKey(Schema.Finite),
  options: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type RecipeVariable = typeof RecipeVariable.Type;

const decodeRecipe = Schema.decodeUnknownResult(RecipeFormat.Recipe);

export const recipeIn = (yaml: string): RecipeFormat.Recipe | null =>
  Yaml.parse(yaml).pipe(Result.flatMap(decodeRecipe), Result.getOrNull);

export const recipeVariables = (recipe: RecipeFormat.Recipe): ReadonlyArray<RecipeVariable> =>
  Object.entries(recipe.variables).map(([key, variable]) => ({
    key,
    description: variable.description ?? "",
    type: variable.type,
    required: variable.required,
    secret: variable.secret,
    generated: variable.generate !== undefined,
    defaultValue: variable.default ?? null,
    ...(variable.min === undefined ? {} : { min: variable.min }),
    ...(variable.max === undefined ? {} : { max: variable.max }),
    ...(variable.options === undefined ? {} : { options: variable.options }),
  }));

export const fixedNames = (recipe: RecipeFormat.Recipe) => Object.keys(recipe.runtime.env ?? {});

const boundsWords = ({ min, max }: RecipeVariable) => {
  if (min !== undefined && max !== undefined) return `, ${min} to ${max}`;
  if (min !== undefined) return `, at least ${min}`;
  return max === undefined ? "" : `, at most ${max}`;
};

const TYPE_WORDS: Readonly<Record<RecipeVariables.Type, string>> = {
  string: "Recipe text",
  boolean: "Recipe true or false",
  integer: "Recipe whole number",
  choice: "Recipe choice",
};

export const recipeHint = (variable: RecipeVariable) => {
  const type = variable.generated
    ? "Recipe secret"
    : `${TYPE_WORDS[variable.type]}${boundsWords(variable)}`;
  return variable.description === "" ? `${type}.` : `${type}. ${variable.description}`;
};
