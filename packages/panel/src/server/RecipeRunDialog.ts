import { Catalog, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ListVolumes } from "../api/sharedQueries.ts";
import { OperationDetail } from "../operations/OperationDetail.ts";
import { BulletList } from "../ui/BulletList.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { Spinner } from "../ui/Icons.ts";
import { Problem } from "../ui/problem.ts";
import { recipeRunWords } from "./consequences.ts";
import { RECIPE_RUNS, RecipeVerb, RunRecipe } from "./runRecipe.ts";

const RecipeRunMessage = UiSchema.TaggedEnum({
  Opened: {},
  ClickedRun: {},
  Started: { operationId: Ids.OperationId },
  Failed: { problem: Problem },
  ClickedRetry: {},
  ClickedClose: {},
});

const RecipeRunEvents = UiSchema.TaggedEnum({ Closed: {} });

/** Says what running a recipe's steps does to a server, runs them and follows them. */
export const RecipeRunDialog = Html.component({
  name: "RecipeRunDialog",
  props: Schema.Struct({ open: Schema.Boolean, unit: Catalog.Unit, verb: RecipeVerb }),
  model: Schema.Struct({
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    operationId: Schema.NullOr(Ids.OperationId),
    /** Goes on reading what it shows while it closes. */
    asked: Schema.Boolean,
  }),
  message: RecipeRunMessage,
  events: RecipeRunEvents,
  queries: {
    volumes: {
      query: ListVolumes,
      args: ({ props, model }) =>
        model.asked ? { params: { projectId: props.unit.projectId } } : undefined,
    },
  },
})
  .make({
    init: ($) => ({
      pending: false,
      problem: null,
      operationId: null,
      asked: $.props.open,
    }),
    onPropsChange: (props, previous) =>
      props.open && !previous.open ? RecipeRunMessage.Opened() : undefined,
    update: {
      Opened: ($) => $.evolve({ problem: null, operationId: null, asked: true }),
      ClickedRun: ($) => {
        const { unit, verb } = $.props;
        return $.model.pending
          ? $.model
          : $.evolve({ pending: true, problem: null }).run(
              RunRecipe.make({
                unitId: unit.id,
                projectId: unit.projectId,
                name: unit.name,
                verb,
              }).pipe(
                Command.match({
                  onSuccess: ({ operationId }) => RecipeRunMessage.Started({ operationId }),
                  onFailure: (problem) => RecipeRunMessage.Failed({ problem }),
                }),
              ),
            );
      },
      Started: ($, { operationId }) => $.evolve({ pending: false, operationId }),
      Failed: ($, { problem }) => $.evolve({ pending: false, problem }),
      ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
      ClickedClose: ($) => $.emit(RecipeRunEvents.Closed()),
    },
    view: (h, { pending, problem, operationId }) => {
      const { unit, verb } = h.props;
      const { volumes: read } = h.queries;
      const volumes = retainedQueryValue(read)?.volumes ?? null;
      const { label, started } = RECIPE_RUNS[verb];
      return Dialog(h, {
        open: h.props.open,
        title: operationId === null ? `${label} ${unit.name}?` : `${started} ${unit.name}`,
        dismissible: !pending,
        onClose: RecipeRunMessage.ClickedClose(),
        body: () => [
          operationId !== null
            ? OperationDetail(h, { key: operationId, props: { operationId } })
            : h.div
                .key("ask")
                .class("flex flex-col gap-4")
                .children(
                  volumes !== null
                    ? BulletList(h, recipeRunWords(verb, unit, volumes))
                    : AsyncResult.isFailure(read)
                      ? ProblemBanner(h, {
                          error: read.cause,
                          title: "Could not load the volumes",
                          retry: {
                            onPress: RecipeRunMessage.ClickedRetry(),
                            pending: read.waiting,
                          },
                        })
                      : Spinner(h, "mx-auto text-muted-foreground"),
                  problem === null ? null : ProblemBanner(h, { error: problem }),
                ),
        ],
        footer: (dialog) =>
          operationId !== null
            ? [Button(h, { onPress: RecipeRunMessage.ClickedClose(), children: ["Close"] })]
            : [
                DialogCancel(h, dialog, { disabled: pending }),
                Button(h, {
                  variant: "destructive",
                  disabled: volumes === null,
                  loading: pending,
                  onPress: RecipeRunMessage.ClickedRun(),
                  children: [label],
                }),
              ],
      });
    },
  })
  .pipe(Component.provide([RunRecipe.layerLasting, ListVolumes.layerLive]));
