import { Catalog, Ids, RecipeFormat } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { EXIT, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Input from "./FileInput.ts";

const shareGroupsText = (groups: ReadonlyArray<Catalog.ShareGroup>) =>
  Arr.join(
    Arr.map(groups, (group) => `${group.name}=${group.gid}`),
    ", ",
  ) || "-";

const showRecipes = Render.answer(Catalog.RecipeList, (list) =>
  Render.table(
    ["RECIPE", "SLUG", "NAME", "REVISION", "UPDATED"],
    Arr.map(list.recipes, (recipe) => [
      recipe.id,
      recipe.slug,
      recipe.name,
      String(recipe.latestRevision.number),
      Render.when(recipe.latestRevision.createdAt),
    ]),
  ),
);

const recipeLines = (recipe: Catalog.Recipe) =>
  Render.fields([
    ["id", recipe.id],
    ["slug", recipe.slug],
    ["name", recipe.name],
    ["share groups", shareGroupsText(recipe.shareGroups)],
    [
      "latest",
      `revision ${recipe.latestRevision.number} (${recipe.latestRevision.id}, ${Render.when(recipe.latestRevision.createdAt)})`,
    ],
    ["revision", String(recipe.revision)],
  ]);

const showRecipe = Render.answer(Catalog.RecipeSnapshot, (snapshot) =>
  recipeLines(snapshot.recipe),
);
const showRecipeChanged = Render.answer(Catalog.Recipe, recipeLines);

const showYaml = Render.answer(Catalog.RecipeRevision, (revision) => [revision.yaml.trimEnd()]);

const showRevisions = Render.answer(Catalog.RecipeRevisionList, (list) => [
  ...Render.table(
    ["REVISION", "NUMBER", "HASH", "CREATED"],
    Arr.map(list.revisions, (revision) => [
      revision.id,
      String(revision.number),
      revision.hash,
      Render.when(revision.createdAt),
    ]),
  ),
  ...(list.nextBefore === null ? [] : [`(older: --before ${list.nextBefore})`]),
]);

const recipeId = Args.argument("recipe", Ids.RecipeId, "Recipe ID (rcp_...)");

const yamlFile = Input.fileArgument("recipe.yaml", "Path to the recipe YAML");

const shareGroups = Flag.String("share-group").pipe(
  Flag.withMetavar("NAME=GID"),
  Flag.withDescription("Group the recipe's units share volumes as (repeatable)"),
  Flag.atLeast(0),
  Flag.mapEffect((given) =>
    Args.parse(Schema.Array(Catalog.ShareGroup))(
      Arr.map(given, (pair) => {
        const at = pair.lastIndexOf("=");
        return { name: pair.slice(0, at), gid: Number(pair.slice(at + 1)) };
      }),
    ),
  ),
);

const recipeList = Command.make("list", { org: Args.orgFlag.pipe(Flag.optional) }, ({ org }) =>
  Calls.read(
    (api) => api.catalog.listRecipes({ query: Args.some("organisationId", org) }),
    showRecipes,
  ),
).pipe(
  Command.withDescription(
    "List the node's recipes, or with --org only those the organisation's new servers may run",
  ),
);

const recipeGet = Command.make("get", { recipe: recipeId }, ({ recipe }) =>
  Calls.read((api) => api.catalog.getRecipe({ params: { recipeId: recipe } }), showRecipe),
).pipe(Command.withDescription("Show a recipe's slug, share groups, and latest revision"));

const revisionOf = (
  api: Client.V1,
  recipe: Ids.RecipeId,
  at: Option.Option<Ids.RecipeRevisionId>,
) =>
  Option.match(at, {
    onNone: () =>
      Effect.map(
        api.catalog.getRecipe({ params: { recipeId: recipe } }),
        (read) => read.recipe.latestRevision,
      ),
    onSome: (revisionId) =>
      Effect.map(
        api.catalog.getRecipeRevision({ params: { recipeId: recipe, revisionId } }),
        (read) => read.revision,
      ),
  });

const recipeYaml = Command.make(
  "yaml",
  {
    recipe: recipeId,
    at: Args.argument(
      "revision",
      Ids.RecipeRevisionId,
      "Revision ID (rcv_...); default: latest",
    ).pipe(Argument.optional),
  },
  ({ recipe, at }) => Calls.read((api) => revisionOf(api, recipe, at), showYaml),
).pipe(Command.withDescription("Print a recipe revision's YAML, the latest unless one is named"));

const recipeRevisions = Command.make(
  "revisions",
  {
    recipe: recipeId,
    before: Args.flag("before", Ids.RecipeRevisionId, "Pagination cursor (rcv_...)").pipe(
      Flag.optional,
    ),
    limit: Args.limit,
  },
  ({ recipe, before, limit }) =>
    Calls.read(
      (api) =>
        api.catalog.listRecipeRevisions({
          params: { recipeId: recipe },
          query: { ...Args.some("before", before), ...Args.some("limit", limit) },
        }),
      showRevisions,
    ),
).pipe(Command.withDescription("List a recipe's revisions, newest first"));

const RecipeSlug = Catalog.RecipeCreate.fields.slug;

const recipeCreate = Command.make(
  "create",
  {
    slug: Args.flag("slug", RecipeSlug, "Lowercase slug, unique on the node"),
    name: Args.name("Recipe name"),
    shareGroups,
    yaml: yamlFile,
  },
  ({ slug, name, shareGroups: groups, yaml }) =>
    Effect.flatMap(Input.text(yaml), (text) =>
      Calls.send((api) =>
        api.catalog.createRecipe({
          payload: {
            slug,
            name,
            yaml: text,
            ...(groups.length === 0 ? {} : { shareGroups: groups }),
          },
        }),
      ),
    ).pipe(Effect.flatMap(showRecipeChanged)),
).pipe(Command.withDescription("Add a recipe from its YAML (node.recipes)"));

const recipeUpdate = Command.make(
  "update",
  {
    recipe: recipeId,
    yaml: yamlFile.pipe(Argument.optional),
    name: Args.name("New recipe name").pipe(Flag.optional),
    shareGroups,
    clearShareGroups: Flag.Boolean("clear-share-groups").pipe(
      Flag.withDescription("Remove every share group"),
      Flag.withDefault(false),
    ),
    revision: Args.revision,
  },
  ({ recipe, yaml, name, shareGroups: groups, clearShareGroups, revision }) =>
    Effect.gen(function* () {
      if (clearShareGroups && groups.length > 0) {
        return yield* usage("pass --share-group or --clear-share-groups, not both");
      }
      const replaced = clearShareGroups || groups.length > 0;
      if (Option.isNone(yaml) && Option.isNone(name) && !replaced) {
        return yield* usage("pass a YAML file, --name, or share groups to change");
      }
      const text = yield* Effect.transposeOption(Option.map(yaml, Input.text));
      const updated = yield* Calls.revise(
        revision,
        (api) =>
          Effect.map(
            api.catalog.getRecipe({ params: { recipeId: recipe } }),
            (read) => read.recipe.revision,
          ),
        (api, based) =>
          api.catalog.updateRecipe({
            params: { recipeId: recipe },
            payload: {
              ...Args.some("name", name),
              ...Args.some("yaml", text),
              ...(replaced ? { shareGroups: groups } : {}),
              revision: based,
            },
          }),
      );
      yield* showRecipeChanged(updated);
    }),
).pipe(
  Command.withDescription(
    "Rename a recipe, replace its share groups, or append a YAML revision (node.recipes)",
  ),
);

const showChecked = Render.answer(Catalog.RecipeChecked, (checked) =>
  checked.problems.length === 0
    ? ["ok"]
    : Arr.map(checked.problems, (problem) => RecipeFormat.issueText(problem)),
);

const recipeCheck = Command.make("check", { yaml: yamlFile }, ({ yaml }) =>
  Effect.gen(function* () {
    const text = yield* Input.text(yaml);
    const checked = yield* Calls.send((api) =>
      api.catalog.checkRecipe({ payload: { yaml: text } }),
    );
    yield* showChecked(checked);
    if (checked.problems.length > 0)
      return yield* stop(EXIT.invalid, "error: the node would refuse this recipe");
  }),
).pipe(
  Command.withDescription(
    "Check recipe YAML the way the node would, without saving it (node.recipes)",
  ),
);

const recipeDelete = Command.make("delete", { recipe: recipeId }, ({ recipe }) =>
  Calls.send((api) => api.catalog.deleteRecipe({ params: { recipeId: recipe } })).pipe(
    Effect.andThen(Render.done(`deleted ${recipe}`, { recipeId: recipe })),
  ),
).pipe(Command.withDescription("Delete a recipe (node.recipes)"));

export const recipe = <const Extras extends ReadonlyArray<Command.Command.Any>>(extras: Extras) =>
  Command.make("recipe").pipe(
    Command.withDescription("Manage the node's recipes"),
    Command.withSubcommands([
      recipeList,
      recipeGet,
      recipeYaml,
      recipeRevisions,
      recipeCheck,
      recipeCreate,
      recipeUpdate,
      recipeDelete,
      ...extras,
    ]),
  );
