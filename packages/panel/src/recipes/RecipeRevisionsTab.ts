import { Catalog, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, type Component, UiSchema } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetRecipeRevision, ListRecipeRevisions } from "../api/sharedQueries.ts";
import { FileTextEditor } from "../files/FileTextEditor.ts";
import { OpenPath } from "../navigation/Navigation.ts";
import { paths } from "../navigation/routes.ts";
import { PendingBlock } from "../projects/formFields.ts";
import { UpdateRecipe } from "../projects/projectsRecipesApi.ts";
import { Badge } from "../ui/Badge.ts";
import { Button, PlainButton } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { Pills } from "../ui/FormRows.ts";
import { Group } from "../ui/Group.ts";
import { Icon } from "../ui/Icons.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { RelativeTime } from "../ui/RelativeTime.ts";
import { countChanges, diffLines, finalNewlineChange } from "../ui/textLineDiff.ts";
import { RecipeDiffLines } from "./RecipeDiffView.ts";
import { FocusRow } from "./recipeFocus.ts";

const View = Schema.Literals(["yaml", "changes"]);
const CompareTo = Schema.Literals(["latest", "previous"]);

const RecipeRevisionsMessage = UiSchema.TaggedEnum({
  PickedRevision: { revisionId: Ids.RecipeRevisionId },
  ClosedRevision: {},
  PickedView: { view: View },
  PickedCompare: { to: CompareTo },
  ClickedMore: {},
  ClickedRevert: {},
  ClosedRevert: {},
  ConfirmedRevert: { yaml: Schema.String, number: Schema.Finite },
  Reverted: { recipe: Schema.toType(Catalog.Recipe), number: Schema.Finite },
  FailedRevert: { problem: Problem },
});
type Message = typeof RecipeRevisionsMessage.Type;

const RecipeRevisionsEvents = UiSchema.TaggedEnum({
  Reverted: { recipe: Schema.toType(Catalog.Recipe) },
});

const shortHash = (hash: string) => hash.replace(/^sha256:/u, "").slice(0, 12);

const Note = (h: Html.H<Message>, text: string) =>
  h.p.class("px-3 py-6 text-center text-sm text-muted-foreground").children(text);

const DiffView = (
  h: Html.H<Message>,
  before: Catalog.RecipeRevision,
  after: Catalog.RecipeRevision,
) => {
  const lines = diffLines(before.yaml, after.yaml);
  const { added, removed } = countChanges(lines);
  const newline = finalNewlineChange(before.yaml, after.yaml);
  return h.div
    .class("flex flex-col gap-2")
    .children(
      h.div
        .class("flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground")
        .children(
          h.span(`Revision #${before.number} to #${after.number}`),
          h.span.class("text-success tabular-nums").children(`+${added}`),
          h.span.class("text-destructive tabular-nums").children(`-${removed}`),
        ),
      newline === null
        ? null
        : h.p
            .class("text-xs text-muted-foreground")
            .children(
              newline === "added"
                ? `Revision #${after.number} adds a trailing newline.`
                : `Revision #${after.number} removes the trailing newline.`,
            ),
      added + removed === 0
        ? Note(
            h,
            newline === null
              ? "No line differences between these revisions."
              : "Only the trailing newline changed.",
          )
        : RecipeDiffLines(h, lines, { dual: true }),
    );
};

const RevisionsModel = Schema.Struct({
  /** Null until picked, which leaves the choice to what the revision has to show. */
  view: Schema.NullOr(View),
  to: Schema.NullOr(CompareTo),
  asking: Schema.Boolean,
  pending: Schema.Boolean,
  problem: Schema.NullOr(Problem),
});
type RevisionsModel = typeof RevisionsModel.Type;
type H = Html.H<Message>;

const RevisionRow = (h: H, revision: Catalog.RecipeRevisionSummary, isLatest: boolean) =>
  h.li.key(revision.id).children(
    PlainButton(h)
      .class(
        "flex w-full items-center gap-3 px-4 py-2.5 text-left text-sm focus-ring-inset transition-colors hover:bg-muted/50 focus-visible:bg-muted/60",
      )
      .attrs({ "data-row": revision.id })
      .on("click", RecipeRevisionsMessage.PickedRevision({ revisionId: revision.id }))
      .children(
        h.span.class("w-10 shrink-0 font-medium tabular-nums").children(`#${revision.number}`),
        h.span.class("min-w-0 flex-1").children(
          h.span.class("block truncate font-mono text-xs").children(shortHash(revision.hash)),
          h.span.class("block text-xs text-muted-foreground").children(
            RelativeTime(h, {
              key: `time:${revision.id}`,
              props: { at: revision.createdAt },
            }),
          ),
        ),
        isLatest ? Badge(h, { variant: "success" }).children("Latest") : null,
      ),
  );

const RevisionList = (
  h: H,
  id: string,
  latest: Catalog.RecipeRevision,
  read: AsyncResult.AsyncResult<Component.InfiniteData<typeof ListRecipeRevisions>, unknown>,
) => {
  const list = retainedQueryValue(read);
  return Group(h, {
    id,
    title: "Revisions",
    icon: "history",
    count: `${latest.number}`,
    children: [
      AsyncResult.isFailure(read)
        ? h.div
            .key("problem")
            .class("p-4")
            .children(ProblemBanner(h, { raised: false, error: read.cause }))
        : list === null
          ? PendingBlock(h, "Loading revisions")
          : null,
      h.ul
        .key("rows")
        .class("divide-y")
        .children(
          (list?.items ?? []).map((revision) =>
            RevisionRow(h, revision, revision.id === latest.id),
          ),
        ),
      list === null || list.more._tag === "End"
        ? null
        : h.div
            .key("more")
            .class("grid place-items-center border-t p-3")
            .children(
              Button(h, {
                size: "sm",
                variant: "ghost",
                loading: list.more._tag === "Loading",
                onPress: RecipeRevisionsMessage.ClickedMore(),
                children: ["Load older revisions"],
              }),
            ),
    ],
  });
};

const RevisionYaml = (h: H, revision: Catalog.RecipeRevision) =>
  h.div
    .key(`yaml:${revision.id}`)
    .class("flex h-96 min-h-0 flex-col overflow-hidden rounded-lg border editor-dense desk:h-128")
    .children(
      FileTextEditor(h, {
        key: "yaml",
        props: {
          text: revision.yaml,
          filename: "recipe.yaml",
          label: `YAML of revision #${revision.number}`,
          readOnly: true,
        },
        onEmit: {
          Edited: () => undefined,
          ChangedHistory: () => undefined,
          ChangedMatches: () => undefined,
          RequestedSave: () => undefined,
          RequestedFind: () => undefined,
        },
      }),
    );

const RevisionFacts = (h: H, summary: Catalog.RecipeRevisionSummary, isLatest: boolean) =>
  h.span
    .class("flex flex-wrap items-center gap-x-3")
    .children(
      isLatest ? Badge(h, { variant: "success", size: "sm" }).children("Latest") : null,
      h.span.class("font-mono").children(shortHash(summary.hash)),
      RelativeTime(h, { key: "time", props: { at: summary.createdAt } }),
    );

const ViewPicker = (
  h: H,
  {
    view,
    to,
    isLatest,
    hasPrevious,
  }: {
    readonly view: typeof View.Type;
    readonly to: typeof CompareTo.Type;
    readonly isLatest: boolean;
    readonly hasPrevious: boolean;
  },
) =>
  h.div.class("flex flex-wrap items-center gap-2").children(
    Pills(h, {
      key: "view",
      label: "Show",
      value: view,
      items: [
        { value: "yaml", label: "YAML" },
        { value: "changes", label: "Changes" },
      ],
      onPick: (value) =>
        RecipeRevisionsMessage.PickedView({
          view: value === "yaml" ? "yaml" : "changes",
        }),
    }),
    view === "changes"
      ? Pills(h, {
          key: "to",
          label: "Compare with",
          value: to,
          items: [
            { value: "latest", label: "Compare with latest", disabled: isLatest },
            {
              value: "previous",
              label: "Compare with previous",
              disabled: !hasPrevious,
            },
          ],
          onPick: (value) =>
            RecipeRevisionsMessage.PickedCompare({
              to: value === "latest" ? "latest" : "previous",
            }),
        })
      : null,
  );

const RevertDialog = (
  h: H,
  { asking, pending, problem }: RevisionsModel,
  {
    revision,
    latest,
    dirty,
  }: {
    readonly revision: Catalog.RecipeRevision;
    readonly latest: Catalog.RecipeRevision;
    readonly dirty: boolean;
  },
) =>
  ConfirmDialog(h, {
    key: "revert",
    props: {
      open: asking,
      title: `Revert to revision #${revision.number}?`,
      notes: [
        `This creates revision #${latest.number + 1} using the YAML from #${revision.number}. Earlier revisions stay in history, and existing servers remain on their current revision.`,
        ...(dirty ? ["Your unsaved changes will be discarded."] : []),
      ],
      confirmLabel: `Revert to #${revision.number}`,
      pending,
      problem,
    },
    onEmit: {
      Confirmed: () =>
        RecipeRevisionsMessage.ConfirmedRevert({
          yaml: revision.yaml,
          number: revision.number,
        }),
      Closed: () => RecipeRevisionsMessage.ClosedRevert(),
    },
  });

export const RecipeRevisionsTab = Html.component({
  name: "RecipeRevisionsTab",
  props: Schema.Struct({
    recipe: Schema.toType(Catalog.Recipe),
    revisionId: Schema.NullOr(Ids.RecipeRevisionId),
    mayWrite: Schema.Boolean,
    dirty: Schema.Boolean,
  }),
  model: RevisionsModel,
  message: RecipeRevisionsMessage,
  events: RecipeRevisionsEvents,
  queries: {
    revisions: {
      query: ListRecipeRevisions,
      args: ({ props }) => ({ recipeId: props.recipe.id }),
    },
    picked: {
      query: GetRecipeRevision,
      args: ({ props }) =>
        props.revisionId === null
          ? undefined
          : { params: { recipeId: props.recipe.id, revisionId: props.revisionId } },
      dropPrevious: true,
    },
    previous: {
      query: GetRecipeRevision,
      args: ({ props, queries }) => {
        const items = retainedQueryValue(queries.revisions)?.items ?? [];
        const at = items.findIndex(({ id }) => id === props.revisionId);
        const before = at === -1 ? undefined : items[at + 1];
        return before === undefined
          ? undefined
          : { params: { recipeId: props.recipe.id, revisionId: before.id } };
      },
      dropPrevious: true,
    },
  },
}).make({
  init: () => ({ view: null, to: null, asking: false, pending: false, problem: null }),
  update: {
    PickedRevision: ($, { revisionId }) =>
      $.evolve({ view: null, to: null })
        .run(
          OpenPath.make({ to: paths.revision($.props.recipe.id, revisionId), replace: true }).pipe(
            Command.asNoop,
          ),
        )
        .run(FocusRow.make({ path: ["close"] }).pipe(Command.asNoop)),
    ClosedRevision: ($) => {
      const { recipe, revisionId } = $.props;
      const closed = $.evolve({ asking: false }).run(
        OpenPath.make({ to: paths.recipe(recipe.id, "revisions"), replace: true }).pipe(
          Command.asNoop,
        ),
      );
      return revisionId === null
        ? closed
        : closed.run(FocusRow.make({ path: [revisionId] }).pipe(Command.asNoop));
    },
    PickedView: ($, { view }) => $.evolve({ view }),
    PickedCompare: ($, { to }) => $.evolve({ to }),
    ClickedMore: ($) => $.loadMore("revisions"),
    ClickedRevert: ($) => $.evolve({ asking: true, problem: null }),
    ClosedRevert: ($) => $.evolve({ asking: false, problem: null }),
    ConfirmedRevert: ($, { yaml, number }) =>
      $.model.pending
        ? $.model
        : $.evolve({ pending: true, problem: null }).run(
            UpdateRecipe.make({
              recipeId: $.props.recipe.id,
              title: $.props.recipe.name,
              update: { yaml, revision: $.props.recipe.revision },
            }).pipe(
              Command.match({
                onSuccess: (recipe) => RecipeRevisionsMessage.Reverted({ recipe, number }),
                onFailure: (error) =>
                  RecipeRevisionsMessage.FailedRevert({ problem: problemOf(error) }),
              }),
            ),
          ),
    Reverted: ($, { recipe, number }) =>
      $.evolve({ asking: false, pending: false })
        .send(ToastProvider, notice("success", `Reverted to revision #${number}`))
        .emit(RecipeRevisionsEvents.Reverted({ recipe }))
        .run(
          OpenPath.make({ to: paths.recipe(recipe.id, "revisions"), replace: true }).pipe(
            Command.asNoop,
          ),
        ),
    FailedRevert: ($, { problem }) => $.evolve({ pending: false, problem }),
  },
  subscriptions: ({ model, props }) =>
    props.revisionId !== null && !model.asking
      ? [
          HtmlSubscription.shortcuts([
            { key: "Escape", whileTyping: true, message: RecipeRevisionsMessage.ClosedRevision() },
          ]),
        ]
      : [],
  view: (h, model) => {
    const { recipe, revisionId, mayWrite, dirty } = h.props;
    const read = h.queries.revisions;
    const list = retainedQueryValue(read);
    const latest = recipe.latestRevision;
    if (revisionId === null) return RevisionList(h, h.id("revisions"), latest, read);

    const isLatest = revisionId === latest.id;
    const picked = h.queries.picked;
    const revision = isLatest ? latest : (retainedQueryValue(picked)?.revision ?? null);
    const summary = revision ?? list?.items.find(({ id }) => id === revisionId) ?? null;
    const same = !isLatest && summary?.hash === latest.hash;
    const view = model.view ?? (latest.number > 1 && !same ? "changes" : "yaml");
    const to = model.to ?? (isLatest ? "previous" : "latest");
    const hasPrevious = summary !== null && summary.number > 1;
    const previous = retainedQueryValue(h.queries.previous)?.revision ?? null;
    const content = () => {
      if (revision === null)
        return AsyncResult.isFailure(picked)
          ? ProblemBanner(h, { raised: false, error: picked.cause })
          : PendingBlock(h, "Loading revision");
      if (view === "yaml") return RevisionYaml(h, revision);
      if (to === "latest")
        return isLatest
          ? Note(h, "This is already the latest revision.")
          : DiffView(h, revision, latest);
      if (!hasPrevious)
        return Note(h, "This is the first revision, so there is no earlier revision to compare.");
      return previous === null
        ? PendingBlock(h, "Loading the previous revision")
        : DiffView(h, previous, revision);
    };
    return h.div.class("contents").children(
      Group(h, {
        id: h.id("revision"),
        title: summary === null ? "Revision" : `Revision #${summary.number}`,
        icon: "history",
        ...(summary === null ? {} : { about: [RevisionFacts(h, summary, isLatest)] }),
        actions: [
          mayWrite && !isLatest && !same && summary !== null
            ? Button(h, {
                disabled: revision === null,
                onPress: RecipeRevisionsMessage.ClickedRevert(),
                children: [Icon(h, "history"), `Revert to revision #${summary.number}`],
              })
            : null,
          h.span
            .key("close")
            .class("contents")
            .children(
              Button(h, {
                size: "icon",
                variant: "ghost",
                label: "Close revision",
                attrs: { "data-row": "close" },
                onPress: RecipeRevisionsMessage.ClosedRevision(),
                children: [Icon(h, "close")],
              }),
            ),
        ],
        children: [
          h.div
            .class("flex flex-col gap-3 p-3 @lg:p-4")
            .children(
              ViewPicker(h, { view, to, isLatest, hasPrevious }),
              same
                ? h.p
                    .class("text-xs text-muted-foreground")
                    .children("Identical to the latest revision.")
                : null,
              content(),
            ),
        ],
      }),
      revision === null ? null : RevertDialog(h, model, { revision, latest, dirty }),
    );
  },
});
