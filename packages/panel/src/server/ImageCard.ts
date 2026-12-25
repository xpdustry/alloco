import { Builds, Catalog, Ids } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import type { Gate } from "../account/shared/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, GetRecipe, GetRecipeRevision } from "../api/sharedQueries.ts";
import { paths } from "../navigation/routes.ts";
import { rebuildOf } from "../projects/buildSourceView.ts";
import { ProjectsRecipesClient, StartBuild } from "../projects/projectsRecipesApi.ts";
import { Button } from "../ui/Button.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Group } from "../ui/Group.ts";
import { GroupLink } from "../ui/GroupLink.ts";
import { Link } from "../ui/Link.ts";
import { failureNotice, linkedNotice } from "../ui/notices.ts";
import { Problem } from "../ui/problem.ts";
import { GetUnitBuild } from "../unit-sections/unitDeployApi.ts";
import { UnitDeployLive } from "../unit-sections/unitDeployLive.ts";
import { pinnedRevisionArgs } from "../unit-sections/unitRecipeApi.ts";
import { UnitRecipeRevisionDialog } from "../unit-sections/UnitRecipeRevisionDialog.ts";
import {
  gateOfRight,
  onProject,
  onUnit,
  onUnitScope,
  rightsOf,
} from "../unit-sections/unitRights.ts";
import { shortDigest } from "./imageAction.ts";
import { isRunning } from "./unitView.ts";

const ImageCardMessage = UiSchema.TaggedEnum({
  ToggledSwitch: { open: Schema.Boolean },
  ClickedRebuild: { build: Schema.toType(Builds.Build) },
  SucceededRebuild: {},
  FailedRebuild: { problem: Problem },
});
type H = Html.H<typeof ImageCardMessage.Type>;

const RIGHTS = [
  "unit.update",
  "power.update",
  "config.write",
  "build.list",
  "build.create",
] as const;

const Row = <const C extends View.Children<typeof ImageCardMessage.Type>>(
  h: H,
  label: string,
  children: C,
) =>
  h.div
    .key(label)
    .class(
      "flex min-w-0 flex-col gap-0.5 @max-sm/image:flex-row @max-sm/image:items-center @max-sm/image:gap-1.5",
    )
    .children(
      h.dt
        .class("text-xs text-muted-foreground @max-sm/image:w-20 @max-sm/image:shrink-0")
        .children(label),
      h.dd
        .class(
          "flex min-h-6 min-w-0 items-center gap-1 text-sm @max-sm/image:unfold-ends pointer-coarse:min-h-11",
        )
        .children(children),
    );

const argsCount = (args: Builds.Build["args"]) => {
  const all = Object.values(args);
  const secret = all.filter((arg) => arg.secret).length;
  return secret === 0 ? `${all.length}` : `${all.length} (${secret} secret)`;
};

const BuildRows = (h: H, build: Builds.Build) => [
  Row(h, "Source", [
    CopyValue(h, {
      key: "source",
      props: {
        text: `${build.repository}@${build.ref}`,
        what: "Repository and ref",
        long: "unfold",
      },
    }),
  ]),
  build.commit === null
    ? null
    : Row(h, "Commit", [
        CopyValue(h, {
          key: "commit",
          props: { text: build.commit, shown: build.commit.slice(0, 7), what: "Commit" },
        }),
      ]),
  Object.keys(build.args).length === 0
    ? null
    : Row(h, "Arguments", [h.span.class("tabular-nums").children(argsCount(build.args))]),
];

const RebuildButton = (
  h: H,
  build: Builds.Build,
  state: { readonly gate: Gate; readonly loading: boolean },
) =>
  GatedButton(h, {
    key: "rebuild",
    props: {
      ...state,
      label: "Rebuild",
      icon: "refresh",
      tip:
        Object.keys(build.args).length === 0
          ? "Rebuilds from the same ref."
          : "Rebuilds from the same ref and build arguments, including secrets.",
    },
    onEmit: { Pressed: () => ImageCardMessage.ClickedRebuild({ build }) },
  });

/** What a server runs: its pinned image or build, and the recipe it comes from. */
export const ImageCard = Html.component({
  name: "ImageCard",
  props: Schema.Struct({ unit: Catalog.Unit, orgId: Schema.NullOr(Ids.OrgId) }),
  model: Schema.Struct({ switching: Schema.Boolean, rebuilding: Schema.Boolean }),
  message: ImageCardMessage,
  queries: {
    rights: {
      query: CheckAccess,
      args: ({ props: { unit } }) => ({
        checks: [
          ...onUnit(unit.id, ["unit.update", "power.update"]),
          ...onUnitScope(unit.id, ["config.write"]),
          ...onProject(unit.projectId, ["build.list", "build.create"]),
        ],
      }),
    },
    build: {
      query: GetUnitBuild,
      args: ({ props: { unit }, queries }) => {
        const buildId = unit.config?.process?.buildId ?? null;
        return buildId === null || !rightsOf(queries.rights, RIGHTS)("build.list").allowed
          ? undefined
          : { params: { buildId } };
      },
    },
    recipe: {
      query: GetRecipe,
      args: ({ props: { unit } }) =>
        unit.recipeId === null ? undefined : { params: { recipeId: unit.recipeId } },
    },
    pinned: {
      query: GetRecipeRevision,
      args: ({ props }) => pinnedRevisionArgs(props.unit),
    },
  },
})
  .make({
    init: () => ({ switching: false, rebuilding: false }),
    update: {
      ToggledSwitch: ($, { open }) => $.evolve({ switching: open }),
      ClickedRebuild: ($, { build }) =>
        $.model.rebuilding
          ? $.model
          : $.evolve({ rebuilding: true }).run(
              StartBuild.make({
                projectId: $.props.unit.projectId,
                build: Redacted.make(rebuildOf(build)),
              }).pipe(
                Command.match({
                  onSuccess: () => ImageCardMessage.SucceededRebuild(),
                  onFailure: (problem) => ImageCardMessage.FailedRebuild({ problem }),
                }),
              ),
            ),
      SucceededRebuild: ($) =>
        $.evolve({ rebuilding: false }).send(
          ToastProvider,
          linkedNotice("Rebuild started", {
            label: "View builds",
            path: paths.project($.props.unit.projectId, "builds", $.props.orgId),
          }),
        ),
      FailedRebuild: ($, { problem }) =>
        $.evolve({ rebuilding: false }).send(
          ToastProvider,
          failureNotice("Could not start the build", problem),
        ),
    },
    view: (h, { switching, rebuilding }) => {
      const { unit, orgId } = h.props;
      const { queries } = h;
      const process = unit.config?.process ?? null;
      if (process === null) return h.div.attr("hidden", "");
      const right = rightsOf(queries.rights, RIGHTS);
      const readsBuild = right("build.list").allowed;
      const build = readsBuild ? retainedQueryValue(queries.build)?.build : undefined;
      const recipe = retainedQueryValue(queries.recipe)?.recipe;
      const pinned = retainedQueryValue(queries.pinned)?.revision.number;
      const newest = recipe?.latestRevision.number;
      const isPinned = pinnedRevisionArgs(unit) !== undefined;
      const maySwitch =
        right("unit.update").allowed &&
        right("config.write").allowed &&
        right("power.update").allowed;
      return Group(h, {
        id: h.id("image"),
        title:
          unit.config?.pendingRestartReasons.includes("image") === true ? "Next image" : "Image",
        icon: "package",
        actions: [
          unit.recipeId !== null
            ? isPinned && maySwitch
              ? Button(h, {
                  variant: "ghost",
                  className: "text-xs text-muted-foreground",
                  opensDialog: true,
                  onPress: ImageCardMessage.ToggledSwitch({ open: true }),
                  children: ["Switch revision"],
                })
              : null
            : build === undefined
              ? GroupLink(h, {
                  to: paths.server(unit.id, "settings", orgId),
                  label: "Change image",
                  about: "in Settings",
                })
              : RebuildButton(h, build, {
                  gate: gateOfRight(right("build.create")),
                  loading: rebuilding,
                }),
        ],
        children: [
          h.div.class("@container/image px-4 py-3").children(
            h.dl.class("grid gap-x-3 gap-y-1 @sm/image:grid-cols-2 @sm/image:gap-y-2").children(
              ...(build === undefined
                ? [
                    Row(h, "Source", [
                      CopyValue(h, {
                        key: "image",
                        props: { text: process.image, what: "Image", long: "unfold" },
                      }),
                    ]),
                  ]
                : BuildRows(h, build)),
              Row(h, "Pinned digest", [
                CopyValue(h, {
                  key: "digest",
                  props: {
                    text: process.imageDigest,
                    shown: shortDigest(process.imageDigest),
                    what: "Image digest",
                  },
                }),
              ]),
              unit.recipeId === null
                ? null
                : Row(h, "Recipe", [
                    Link(h, paths.recipe(unit.recipeId))
                      .class(
                        "touch-pad truncate rounded-sm underline-offset-4 focus-ring hover:underline pointer-coarse:min-w-11",
                      )
                      .children(recipe?.name ?? "Open recipe"),
                    pinned === undefined
                      ? null
                      : h.span
                          .class(
                            "flex shrink-0 items-baseline gap-2 text-muted-foreground tabular-nums",
                          )
                          .children(
                            h.span(`#${pinned}`),
                            newest !== undefined && newest > pinned
                              ? h.span.class("text-xs").children(`#${newest} is out`)
                              : null,
                          ),
                  ]),
              process.buildId === null
                ? null
                : Row(h, "Build", [
                    Link(h, paths.project(unit.projectId, "builds", orgId))
                      .class(
                        "min-w-0 truncate rounded-sm font-mono text-xs underline-offset-4 focus-ring hover:underline",
                      )
                      .children(process.buildId),
                  ]),
            ),
          ),
          isPinned
            ? UnitRecipeRevisionDialog(h, {
                key: "revision",
                props: { open: switching, unit, mayRestart: isRunning(unit) },
                onEmit: { Closed: () => ImageCardMessage.ToggledSwitch({ open: false }) },
              })
            : null,
        ],
      });
    },
  })
  .pipe(
    Component.provide(
      Layer.merge(
        UnitDeployLive,
        StartBuild.layerLasting.pipe(Layer.provide(ProjectsRecipesClient.layer)),
      ),
    ),
  );
