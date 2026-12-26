import { Catalog } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { expecting, withReceipts } from "../api/Receipts.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, GetRecipe } from "../api/sharedQueries.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { paths, RecipeOrigin } from "../navigation/routes.ts";
import { accessGate, checksOf } from "../projects/decisionGates.ts";
import { PendingBlock } from "../projects/formFields.ts";
import { CreateRecipe, DraftUnitRecipe } from "../projects/projectsRecipesApi.ts";
import { PlainButton } from "../ui/Button.ts";
import { Callout, ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { Fold } from "../ui/Fold.ts";
import { plural } from "../ui/format.ts";
import { Icon } from "../ui/Icons.ts";
import { Link } from "../ui/Link.ts";
import { notice } from "../ui/notices.ts";
import { Page } from "../ui/Page.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { Viewport } from "../ui/Viewport.ts";
import { RecipeEditor } from "./RecipeEditor.ts";
import { CopiedNotice } from "./RecipeReview.ts";
import { copyYamlOf } from "./recipeRules.ts";
import { draftOf, textAt } from "./recipeText.ts";

/** A server keeps its kind for good, so a new recipe says its kind from the start. */
const EMPTY_RECIPE = `slug: ""
name: ""
kind: game
runtime:
  image: ""
  user: { uid: 1000, gid: 1000 }
`;

const RecipeEditorMessage = UiSchema.TaggedEnum({
  Moved: { name: Schema.String },
  Submitted: { recipe: Schema.toType(Catalog.RecipeCreate) },
  Created: { recipe: Schema.toType(Catalog.Recipe) },
  Failed: { problem: Problem },
  ToggledLeftOut: { open: Schema.Boolean },
  ClickedRetry: {},
});

const groupsText = (groups: ReadonlyArray<Catalog.ShareGroup>) =>
  groups.map(({ name, gid }) => `${name}:${gid}`).join(", ");

type H = Html.H<typeof RecipeEditorMessage.Type>;

const MayNotCreate = (h: H, reason: string | null) =>
  EmptyState(h, {
    icon: "file",
    title: "You cannot make recipes",
    ...(reason === null ? {} : { description: reason }),
    action: [
      Link(h, paths.recipes, "up")
        .class("rounded-sm underline underline-offset-2 focus-ring")
        .children("Go to recipes"),
    ],
  });

const Unread = (h: H, reads: ReadonlyArray<AsyncResult.AsyncResult<unknown, unknown>>) => {
  const failure = reads.find(AsyncResult.isFailure);
  return failure === undefined
    ? PendingBlock(h, "Loading the recipe draft")
    : ProblemBanner(h, {
        error: failure.cause,
        retry: {
          onPress: RecipeEditorMessage.ClickedRetry(),
          pending: failure.waiting,
          untracked: true,
        },
      });
};

const CopyNote = (h: H, { name, latestRevision, shareGroups }: Catalog.Recipe) => {
  const groups =
    shareGroups.length === 0 ? "" : ` Its share groups come along: ${groupsText(shareGroups)}.`;
  return h.p
    .key("copy")
    .class("text-sm wrap-anywhere text-muted-foreground")
    .children(
      `A copy of ${name}, revision ${latestRevision.number}. Give it a new name and ID.${groups}`,
    );
};

const LeftOut = (h: H, items: ReadonlyArray<string>, open: boolean) =>
  Fold(h, {
    key: "left-out",
    open,
    onToggle: (next) => RecipeEditorMessage.ToggledLeftOut({ open: next }),
    root: h.div.class("flex flex-col"),
    head: (trigger) => [
      trigger(
        PlainButton(h).class(
          "flex min-h-9 items-center gap-1.5 self-start rounded-sm text-left focus-ring pointer-coarse:min-h-11",
        ),
      ).children(
        Icon(
          h,
          "chevronRight",
          cn(
            "size-4 shrink-0 duration-200 ease-panel motion-safe:transition-transform",
            open && "rotate-90",
          ),
        ),
        `${plural(items.length, "item")} left out`,
      ),
    ],
    children: [
      h.ul
        .class("list-inside list-disc pt-1 text-xs wrap-anywhere text-muted-foreground")
        .children(items.map((item) => h.li.key(item).children(item))),
    ],
  });

const DraftNotes = (
  h: H,
  { leftOut, copied }: Pick<Catalog.RecipeDraft, "leftOut" | "copied">,
  open: boolean,
) =>
  h.div
    .key("draft")
    .class("flex flex-col gap-3")
    .children(
      Callout(h, {
        tone: "info",
        title: "Anyone who can use the recipe can read its YAML",
        children: [leftOut.length === 0 ? null : LeftOut(h, leftOut, open)],
      }),
      copied.length === 0 ? null : CopiedNotice(h, copied),
    );

const RecipeEditorScreenNoDeps = Html.component({
  name: "RecipeEditorScreen",
  props: Schema.Struct({ origin: RecipeOrigin }),
  model: Schema.Struct({
    /** Null until the draft is edited. */
    name: Schema.NullOr(Schema.String),
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    leftOutOpen: Schema.Boolean,
  }),
  message: RecipeEditorMessage,
  reads: { viewport: Viewport },
  queries: {
    source: {
      query: GetRecipe,
      args: ({ props }) =>
        props.origin._tag === "Copy" ? { params: { recipeId: props.origin.recipeId } } : undefined,
    },
    drafted: {
      query: DraftUnitRecipe,
      args: ({ props }) =>
        props.origin._tag === "Server" ? { params: { unitId: props.origin.unitId } } : undefined,
    },
    access: {
      query: CheckAccess,
      args: () => checksOf([{ action: "recipe.write", targets: {} }]),
    },
  },
}).make({
  init: () => ({ name: null, saving: false, problem: null, leftOutOpen: false }),
  update: {
    Moved: ($, { name }) => $.evolve({ name, problem: null }),
    Submitted: ($, { recipe }) =>
      $.model.saving
        ? $.model
        : $.evolve({ saving: true, problem: null }).run(
            CreateRecipe.make({ payload: recipe }).pipe(
              Command.match({
                onSuccess: (created) => RecipeEditorMessage.Created({ recipe: created }),
                onFailure: (error) => RecipeEditorMessage.Failed({ problem: problemOf(error) }),
              }),
            ),
          ),
    Created: ($, { recipe }) =>
      $.evolve({ saving: false })
        .send(ToastProvider, notice("success", `${recipe.name} created`))
        .run(OpenPath.make({ to: paths.recipe(recipe.id), replace: true }).pipe(Command.asNoop)),
    Failed: ($, { problem }) => $.evolve({ saving: false, problem }),
    ToggledLeftOut: ($, { open }) => $.evolve({ leftOutOpen: open }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  subscriptions: ({ model }) => expecting([model.saving], () => model.saving),
  view: (h, model) => {
    const { origin } = h.props;
    const { source, drafted, access } = h.queries;
    const write = accessGate(access, 0);
    const recipe = retainedQueryValue(source)?.recipe ?? null;
    const draft = retainedQueryValue(drafted);
    const copy = recipe === null ? null : copyYamlOf(recipe);
    const start = {
      Blank: EMPTY_RECIPE,
      Copy: copy?.text ?? null,
      Server: draft?.yaml ?? null,
    }[origin._tag];
    const shareGroups = recipe?.shareGroups ?? [];
    const denied = access._tag !== "Initial" && !write.allowed;
    const name = model.name ?? (start === null ? "" : textAt(draftOf(start).root, ["name"]).trim());
    const content = () => {
      if (denied) return MayNotCreate(h, write.reason);
      if (start === null || access._tag === "Initial") return Unread(h, [source, drafted]);
      return h.div
        .key("ready")
        .class("flex min-w-0 flex-col gap-4 phone:grow desk:gap-7")
        .children(
          recipe === null ? null : CopyNote(h, recipe),
          copy === null || copy.problem === null
            ? null
            : h.p
                .key("copy-problem")
                .attr("role", "alert")
                .class("text-sm text-destructive-foreground")
                .children(copy.problem),
          draft === null ? null : DraftNotes(h, draft, model.leftOutOpen),
          RecipeEditor(h, {
            key: "editor",
            props: {
              label: "Recipe YAML",
              saved: "",
              base: null,
              start,
              seed: draft?.problems ?? null,
              readOnly: false,
              shown: true,
              saving: model.saving,
              problem: model.problem,
              description:
                "Organisations can create servers from this recipe if their policy allows it.",
              copied: draft?.copied ?? [],
              note:
                recipe === null || shareGroups.length === 0
                  ? null
                  : `It also takes ${recipe.name}'s share groups: ${groupsText(shareGroups)}.`,
            },
            onEmit: {
              Moved: ({ name: typed }) => RecipeEditorMessage.Moved({ name: typed }),
              Submitted: ({ yaml, slug, name: named }) =>
                RecipeEditorMessage.Submitted({
                  recipe: {
                    yaml,
                    slug,
                    name: named ?? "",
                    ...(recipe === null ? {} : { shareGroups }),
                  },
                }),
            },
          }),
        );
    };
    return Page(h, {
      shell: h.reads.viewport.shell,
      title: denied || name === "" ? "New recipe" : name,
      eyebrow: [
        Link(h, paths.recipes)
          .class("rounded-sm focus-ring hover:text-foreground")
          .children("Recipes"),
      ],
      phoneMeta: ["Recipes"],
      up: { to: paths.recipes, label: "Recipes" },
      children: [content()],
    });
  },
});

export const RecipeEditorScreen = RecipeEditorScreenNoDeps.pipe(withReceipts);
