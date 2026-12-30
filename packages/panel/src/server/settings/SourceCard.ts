import { Catalog, Ids, type Sources } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Component, type Query, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";

import { Gate } from "../../api/accessGates.ts";
import { retainedQueryValue } from "../../api/retainedQueryValue.ts";
import { GetRecipe, GetRecipeRevision } from "../../api/sharedQueries.ts";
import { paths } from "../../navigation/routes.ts";
import { dockerfileLabel, shortCommit } from "../../projects/buildSourceView.ts";
import { Button } from "../../ui/Button.ts";
import { CopyValue } from "../../ui/CopyValue.ts";
import { GatedButton } from "../../ui/GatedButton.ts";
import { Group } from "../../ui/Group.ts";
import { GroupLink } from "../../ui/GroupLink.ts";
import { Icon } from "../../ui/Icons.ts";
import { Link } from "../../ui/Link.ts";
import { PlainValue } from "../../ui/PlainValue.ts";
import { groupRead } from "../../ui/ReadState.ts";
import { RelativeTime } from "../../ui/RelativeTime.ts";
import { hasContainer } from "../unitView.ts";
import { pinnedRevisionArgs } from "./unitRecipeApi.ts";
import { GetUnitSource, UnitSourceLive } from "./unitSourceApi.ts";
import { baseImageOf, releaseName, shortDigest, troubleOf } from "./unitSourceView.ts";

const ClickedLog = { buildId: Ids.BuildId };
const SourceCardMessage = UiSchema.TaggedEnum({ ClickedUndo: {}, ClickedLog });
const SourceCardEvents = UiSchema.TaggedEnum({ ClickedUndo: {}, ClickedLog });

export const recipeQueries = {
  recipe: {
    query: GetRecipe,
    args: ({ props: { unit } }: { readonly props: { readonly unit: Catalog.Unit } }) =>
      unit.recipeId === null ? undefined : { params: { recipeId: unit.recipeId } },
  },
  pinned: {
    query: GetRecipeRevision,
    args: ({ props }: { readonly props: { readonly unit: Catalog.Unit } }) =>
      pinnedRevisionArgs(props.unit),
  },
};

export const recipeIn = (
  unit: Catalog.Unit,
  queries: {
    readonly recipe: Query.Result<typeof GetRecipe>;
    readonly pinned: Query.Result<typeof GetRecipeRevision>;
  },
) => {
  if (unit.recipeId === null) return null;
  const recipe = retainedQueryValue(queries.recipe)?.recipe;
  const revision = retainedQueryValue(queries.pinned)?.revision.number;
  const newest = recipe?.latestRevision.number;
  return {
    to: paths.recipe(unit.recipeId),
    name: recipe?.name,
    revision,
    newer: newest !== undefined && revision !== undefined && newest > revision ? newest : null,
  };
};

type PinnedRecipe = NonNullable<ReturnType<typeof recipeIn>>;

const RecipeValue = <M>(h: Html.H<M>, { to, name, revision, newer }: PinnedRecipe) => [
  Link(h, to)
    .class(
      "touch-pad truncate rounded-sm underline-offset-4 focus-ring hover:underline pointer-coarse:min-w-11",
    )
    .children(name ?? "Open recipe"),
  revision === undefined
    ? null
    : h.span.class("shrink-0 text-muted-foreground tabular-nums").children(`#${revision}`),
  newer === null
    ? null
    : h.span
        .class("shrink-0 text-xs text-muted-foreground tabular-nums")
        .children(`#${newer} is out`),
];

const Fact = <M, const C extends View.Children<M>>(h: Html.H<M>, label: string, children: C) =>
  h.div
    .key(label)
    .class("flex min-w-0 items-center gap-3 text-sm")
    .children(
      h.dt.class("w-20 shrink-0 text-xs text-muted-foreground").children(label),
      h.dd
        .class(
          "unfold-ends flex min-h-6 min-w-0 flex-1 items-center gap-1.5 pointer-coarse:min-h-11",
        )
        .children(children),
    );

const Copied = <M>(h: Html.H<M>, what: string, text: string) =>
  PlainValue(h, { key: what, props: { text, what } });

const Version = <M>(
  h: Html.H<M>,
  { commit, imageDigest }: Pick<Sources.UnitRelease, "commit" | "imageDigest">,
) =>
  CopyValue(h, {
    key: "version",
    props:
      commit === null
        ? { text: imageDigest, shown: shortDigest(imageDigest), what: "Image digest" }
        : { text: commit, shown: shortCommit(commit), what: "Commit" },
  });

export const Facts = <M>(
  h: Html.H<M>,
  { source, current, running }: Sources.UnitSourceView,
  recipe: PinnedRecipe | null,
  unit: Catalog.Unit,
) =>
  h.dl
    .class("flex flex-col gap-1.5 px-4 py-3 pointer-coarse:gap-0")
    .children(
      recipe === null ? null : Fact(h, "Recipe", RecipeValue(h, recipe)),
      source?.kind === "git"
        ? Fact(h, "Repository", [
            Copied(h, "Repository and ref", `${source.repository}@${source.ref}`),
          ])
        : source?.kind === "dockerfile"
          ? Fact(h, "Dockerfile", [
              Copied(h, "Base image", baseImageOf(source.dockerfileContent) ?? "Its own"),
            ])
          : current === null
            ? null
            : Fact(h, "Image", [Copied(h, "Image", current.image)]),
      source?.kind === "git"
        ? Fact(h, "Dockerfile", [Copied(h, "Dockerfile path", dockerfileLabel(source))])
        : null,
      running === null ? null : Fact(h, "Runs now", [Version(h, running)]),
      current === null
        ? null
        : Fact(h, hasContainer(unit) && running === null ? "Runs now" : "Next start", [
            Version(h, current),
            h.span
              .class("shrink-0 text-xs text-muted-foreground")
              .children(
                "since ",
                RelativeTime(h, { key: "deployed", props: { at: current.deployedAt } }),
              ),
          ]),
    );

/** Why the last deploy is not on the server. */
const Trouble = (
  h: Html.H<typeof SourceCardMessage.Type>,
  view: Sources.UnitSourceView,
  name: string,
) => {
  const trouble = troubleOf(view, name);
  const buildId = view.deploy?.buildId ?? null;
  return trouble === null
    ? null
    : h.div
        .key("trouble")
        .class("flex items-start gap-3 border-t px-4 py-3 text-sm")
        .children(
          Icon(h, "error", "mt-0.5 size-4 shrink-0 text-destructive-foreground"),
          h.div
            .class("min-w-0 flex-1 wrap-anywhere")
            .children(
              h.p(trouble.text),
              h.p.class("text-xs text-muted-foreground").children(trouble.after),
            ),
          buildId === null
            ? null
            : Button(h, {
                size: "sm",
                opensDialog: true,
                onPress: SourceCardMessage.ClickedLog({ buildId }),
                children: ["Show log"],
              }),
        );
};

/** Tells where a server's image comes from, what it runs and what the last deploy left. */
export const SourceCard = Html.component({
  name: "SourceCard",
  props: Schema.Struct({
    unit: Catalog.Unit,
    orgId: Schema.NullOr(Ids.OrgId),
    deploys: Gate,
    undoing: Schema.Boolean,
  }),
  model: Schema.Struct({}),
  message: SourceCardMessage,
  events: SourceCardEvents,
  queries: {
    source: {
      query: GetUnitSource,
      args: ({ props: { unit } }) => ({ params: { unitId: unit.id } }),
    },
    ...recipeQueries,
  },
})
  .make({
    init: () => ({}),
    update: {
      ClickedUndo: ($) => $.set($.model).emit(SourceCardEvents.ClickedUndo()),
      ClickedLog: ($, { buildId }) => $.set($.model).emit(SourceCardEvents.ClickedLog({ buildId })),
    },
    view: (h) => {
      const { unit, orgId, deploys, undoing } = h.props;
      const { queries } = h;
      return Group(h, {
        id: h.id("source"),
        title: "Source",
        icon: "package",
        actions: [
          GroupLink(h, {
            to: paths.server(unit.id, "settings", orgId),
            label: "Edit in Settings",
            about: "to change the source",
          }),
        ],
        ...groupRead(h, {
          result: queries.source,
          what: "the source",
          children: ({ source: view }) => [
            Facts(h, view, recipeIn(unit, queries), unit),
            Trouble(h, view, unit.name),
            view.previous === null || view.deploy?.finishedAt === null || !deploys.allowed
              ? null
              : h.div
                  .key("undo")
                  .class(
                    "flex items-center justify-between gap-3 border-t px-4 py-2 text-xs text-muted-foreground",
                  )
                  .children(
                    h.p
                      .class("min-w-0 wrap-anywhere")
                      .children(`Previous: ${releaseName(view.previous)}`),
                    GatedButton(h, {
                      key: "undo",
                      props: {
                        label: "Undo",
                        icon: "undo",
                        size: "sm",
                        tip: "Puts this image back and restarts the server.",
                        gate: deploys,
                        loading: undoing,
                      },
                      onEmit: { Pressed: () => SourceCardMessage.ClickedUndo() },
                    }),
                  ),
          ],
        }),
      });
    },
  })
  .pipe(
    Component.provide(
      Layer.mergeAll(UnitSourceLive, GetRecipe.layerLive, GetRecipeRevision.layerLive),
    ),
  );
