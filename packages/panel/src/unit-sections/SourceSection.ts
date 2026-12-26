import { Catalog, Ids, type Sources } from "@alloco/contract";
import * as Layer from "effect/Layer";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { bothOf, gateOf } from "../account/shared/accessGates.ts";
import { ReadState } from "../account/shared/ReadState.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { GetBuild, ProjectsRecipesClient } from "../projects/projectsRecipesApi.ts";
import { isRunning } from "../server/unitView.ts";
import { Button } from "../ui/Button.ts";
import { Group } from "../ui/Group.ts";
import { Facts, recipeIn, recipeQueries } from "./SourceCard.ts";
import { SourceForm } from "./SourceForm.ts";
import { UnitDeployLive } from "./unitDeployLive.ts";
import { pinnedRevisionArgs } from "./unitRecipeApi.ts";
import { UnitRecipeRevisionDialog } from "./UnitRecipeRevisionDialog.ts";
import { GetUnitSource, UnitSourceLive } from "./unitSourceApi.ts";

const SourceSectionMessage = UiSchema.TaggedEnum({
  ToggledSwitch: { open: Schema.Boolean },
  ClickedRetry: {},
});

const checksOf = ({ id: unit, projectId: project }: Pick<Catalog.Unit, "id" | "projectId">) =>
  ({
    deploy: { action: "power.update", targets: { unit } },
    update: { action: "unit.update", targets: { unit } },
    custom: { action: "unit.custom", targets: { project } },
    config: { action: "config.write", targets: { scope: `unit:${unit}` } },
  }) as const;

/** Where a server's image comes from, to change it or to move to another revision of its recipe. */
export const SourceSection = Html.component({
  name: "SourceSection",
  props: Schema.Struct({ unit: Catalog.Unit, orgId: Schema.NullOr(Ids.OrgId) }),
  model: Schema.Struct({ switching: Schema.Boolean }),
  message: SourceSectionMessage,
  queries: {
    source: {
      query: GetUnitSource,
      args: ({ props: { unit } }) => ({ params: { unitId: unit.id } }),
    },
    rights: {
      query: CheckAccess,
      args: ({ props: { unit } }) => ({ checks: Object.values(checksOf(unit)) }),
    },
    build: {
      query: GetBuild,
      args: ({ queries }) => {
        const buildId = retainedQueryValue(queries.source)?.source.current?.buildId ?? null;
        return buildId === null ? undefined : { params: { buildId } };
      },
    },
    ...recipeQueries,
  },
})
  .make({
    init: () => ({ switching: false }),
    update: {
      ToggledSwitch: ($, { open }) => $.evolve({ switching: open }),
      ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
    },
    view: (h, { switching }) => {
      const { unit, orgId } = h.props;
      const { queries } = h;
      const checks = checksOf(unit);
      const gate = (check: keyof typeof checks) => gateOf(queries.rights, checks[check]);
      const mayDeploy = bothOf(gate("deploy"), gate("update"));
      const recipe = recipeIn(unit, queries);
      const newer = recipe?.newer ?? null;
      const isRecipe = pinnedRevisionArgs(unit) !== undefined;
      const maySwitch = isRecipe && bothOf(mayDeploy, gate("config")).allowed;
      const mayEdit = !isRecipe && bothOf(mayDeploy, gate("custom")).allowed;
      const build = retainedQueryValue(queries.build)?.build ?? null;

      const Body = (view: Sources.UnitSourceView) => {
        const { source, current } = view;
        const buildId = current?.buildId ?? null;
        // The fields start from the build's arguments, so they wait for it.
        const isReading =
          buildId !== null && build === null && !AsyncResult.isFailure(queries.build);
        if (!mayEdit || orgId === null || source === null || isReading)
          return Facts(h, view, recipe, unit);
        const args = buildId === null ? {} : (build?.args ?? null);
        return SourceForm(h, {
          key: "form",
          props: { unit, orgId, source, args, deploy: view.deploy },
        });
      };

      return Group(h, {
        id: h.id("source"),
        title: "Source",
        icon: "package",
        actions: [
          maySwitch
            ? Button(h, {
                variant: newer === null ? "ghost" : "outline",
                className: newer === null ? "text-muted-foreground" : "",
                opensDialog: true,
                onPress: SourceSectionMessage.ToggledSwitch({ open: true }),
                children: [newer === null ? "Switch revision" : `Update to #${newer}`],
              })
            : null,
        ],
        children: [
          ...ReadState(h, {
            result: queries.source,
            what: "the source",
            className: "p-4",
            onRetry: SourceSectionMessage.ClickedRetry(),
            children: ({ source: view }) => [Body(view)],
          }),
          isRecipe
            ? UnitRecipeRevisionDialog(h, {
                key: "revision",
                props: { open: switching, unit, mayRestart: isRunning(unit) },
                onEmit: { Closed: () => SourceSectionMessage.ToggledSwitch({ open: false }) },
              })
            : null,
        ],
      });
    },
  })
  .pipe(
    Component.provide(
      Layer.mergeAll(
        UnitDeployLive,
        UnitSourceLive,
        GetBuild.layerLive.pipe(Layer.provide(ProjectsRecipesClient.layer)),
      ),
    ),
  );
