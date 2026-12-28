import { Catalog, Ids, RecipeFormat } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import type * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { EXIT, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Res from "./CliResource.ts";
import * as Input from "./FileInput.ts";

const shareGroupsText = (groups: ReadonlyArray<Catalog.ShareGroup>) =>
  Arr.join(
    Arr.map(groups, (g) => `${g.name}=${g.gid}`),
    ", ",
  ) || "-";

const recipes = Render.presenter({
  item: Catalog.Recipe,
  list: Catalog.RecipeList,
  snapshot: { schema: Catalog.RecipeSnapshot, get: (s) => s.recipe },
  items: (l) => l.recipes,
  headers: ["RECIPE", "SLUG", "NAME", "REVISION", "UPDATED"],
  row: (r) => [
    r.id,
    r.slug,
    r.name,
    String(r.latestRevision.number),
    Render.when(r.latestRevision.createdAt),
  ],
  fields: (r) => [
    ["id", r.id],
    ["slug", r.slug],
    ["name", r.name],
    ["share groups", shareGroupsText(r.shareGroups)],
    [
      "latest",
      `revision ${r.latestRevision.number} (${r.latestRevision.id}, ${Render.when(r.latestRevision.createdAt)})`,
    ],
    ["revision", String(r.revision)],
  ],
});

const showYaml = Render.answer(Catalog.RecipeRevision, (r) => [r.yaml.trimEnd()]);

const showRevisions = Render.tableAnswer(
  Catalog.RecipeRevisionList,
  ["REVISION", "NUMBER", "HASH", "CREATED"],
  (l) => l.revisions,
  (r) => [r.id, String(r.number), r.hash, Render.when(r.createdAt)],
  { footer: (l) => (l.nextBefore === null ? [] : [`(older: --before ${l.nextBefore})`]) },
);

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

const revisionOf = (
  api: Client.V1,
  recipe: Ids.RecipeId,
  at: Option.Option<Ids.RecipeRevisionId>,
) =>
  Option.match(at, {
    onNone: () =>
      Effect.map(
        api.catalog.getRecipe({ params: { recipeId: recipe } }),
        (r) => r.recipe.latestRevision,
      ),
    onSome: (revisionId) =>
      Effect.map(
        api.catalog.getRecipeRevision({ params: { recipeId: recipe, revisionId } }),
        (r) => r.revision,
      ),
  });

const showChecked = Render.answer(Catalog.RecipeChecked, (c) =>
  c.problems.length === 0 ? ["ok"] : Arr.map(c.problems, RecipeFormat.issueText),
);

export const recipe = <const Extras extends ReadonlyArray<Command.Command.Any>>(extras: Extras) =>
  Res.group("recipe", "Manage the node's recipes", [
    Res.readCmd(
      "list",
      "List the node's recipes, or with --org only those the organisation's new servers may run",
      { org: Args.orgFlag.pipe(Flag.optional) },
      (api, { org }) => api.catalog.listRecipes({ query: Args.some("organisationId", org) }),
      recipes.list,
    ),
    Res.readCmd(
      "get",
      "Show a recipe's slug, share groups, and latest revision",
      { recipe: recipeId },
      (api, { recipe }) => api.catalog.getRecipe({ params: { recipeId: recipe } }),
      recipes.snapshot,
    ),
    Res.readCmd(
      "yaml",
      "Print a recipe revision's YAML, the latest unless one is named",
      {
        recipe: recipeId,
        at: Args.argument(
          "revision",
          Ids.RecipeRevisionId,
          "Revision ID (rcv_...); default: latest",
        ).pipe(Argument.optional),
      },
      (api, { recipe, at }) => revisionOf(api, recipe, at),
      showYaml,
    ),
    Res.readCmd(
      "revisions",
      "List a recipe's revisions, newest first",
      {
        recipe: recipeId,
        before: Args.optFlag("before", Ids.RecipeRevisionId, "Pagination cursor (rcv_...)"),
        limit: Args.limit,
      },
      (api, { recipe, before, limit }) =>
        api.catalog.listRecipeRevisions({
          params: { recipeId: recipe },
          query: Args.pickSome({ before, limit }),
        }),
      showRevisions,
    ),
    Command.make("check", { yaml: yamlFile }, ({ yaml }) =>
      Effect.gen(function* () {
        const text = yield* Input.text(yaml);
        const checked = yield* Calls.send((api) =>
          api.catalog.checkRecipe({ payload: { yaml: text } }),
        );
        yield* showChecked(checked);
        if (checked.problems.length > 0) {
          return yield* stop(EXIT.invalid, "error: the node would refuse this recipe");
        }
      }),
    ).pipe(
      Command.withDescription(
        "Check recipe YAML the way the node would, without saving it (node.recipes)",
      ),
    ),
    Command.make(
      "create",
      {
        slug: Args.flag(
          "slug",
          Catalog.RecipeCreate.fields.slug,
          "Lowercase slug, unique on the node",
        ),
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
        ).pipe(Effect.flatMap(recipes.one)),
    ).pipe(Command.withDescription("Add a recipe from its YAML (node.recipes)")),
    Command.make(
      "update",
      {
        recipe: recipeId,
        yaml: yamlFile.pipe(Argument.optional),
        name: Args.name("New recipe name").pipe(Flag.optional),
        shareGroups,
        clearShareGroups: Args.boolFlag("clear-share-groups", "Remove every share group"),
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
                (r) => r.recipe.revision,
              ),
            (api, based) =>
              api.catalog.updateRecipe({
                params: { recipeId: recipe },
                payload: {
                  ...Args.pickSome({ name, yaml: text }),
                  ...(replaced ? { shareGroups: groups } : {}),
                  revision: based,
                },
              }),
          );
          yield* recipes.one(updated);
        }),
    ).pipe(
      Command.withDescription(
        "Rename a recipe, replace its share groups, or append a YAML revision (node.recipes)",
      ),
    ),
    Res.deleteCmd(
      "delete",
      "Delete a recipe (node.recipes)",
      { recipe: recipeId },
      (api, { recipe }) => api.catalog.deleteRecipe({ params: { recipeId: recipe } }),
      ({ recipe }) => [`deleted ${recipe}`, { recipeId: recipe }],
    ),
    ...extras,
  ]);
