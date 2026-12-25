import { Catalog, Ids } from "@alloco/contract";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { OperationDetail } from "../operations/OperationDetail.ts";
import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { Problem } from "../ui/problem.ts";
import { RedeployUnit } from "../unit-sections/unitDeployApi.ts";
import { UnitSectionsClient } from "../unit-sections/unitSectionsApi.ts";
import { shortDigest } from "./imageAction.ts";
import { isRunning } from "./unitView.ts";

const RedeployMessage = UiSchema.TaggedEnum({
  Opened: {},
  ClickedRedeploy: {},
  FoundCurrent: { imageDigest: Schema.String },
  Started: { operationId: Ids.OperationId },
  Failed: { problem: Problem },
  ClickedClose: {},
});

const RedeployEvents = UiSchema.TaggedEnum({ Closed: {} });

/** Asks the registry for an image again, then follows the restart or says that nothing changed. */
export const RedeployDialog = Html.component({
  name: "RedeployDialog",
  props: Schema.Struct({ open: Schema.Boolean, unit: Catalog.Unit }),
  model: Schema.Struct({
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    /** The digest that the registry still serves. */
    current: Schema.NullOr(Schema.String),
    operationId: Schema.NullOr(Ids.OperationId),
  }),
  message: RedeployMessage,
  events: RedeployEvents,
})
  .make({
    init: () => ({ pending: false, problem: null, current: null, operationId: null }),
    onPropsChange: (props, previous) =>
      props.open && !previous.open ? RedeployMessage.Opened() : undefined,
    update: {
      Opened: ($) => $.evolve({ problem: null, current: null, operationId: null }),
      ClickedRedeploy: ($) => {
        const { unit } = $.props;
        return $.model.pending
          ? $.model
          : $.evolve({ pending: true, problem: null }).run(
              RedeployUnit.make({
                unitId: unit.id,
                projectId: unit.projectId,
                name: unit.name,
                force: $.model.current !== null,
              }).pipe(
                Command.match({
                  onSuccess: ({ operationId, imageDigest }) =>
                    operationId === null
                      ? RedeployMessage.FoundCurrent({ imageDigest })
                      : RedeployMessage.Started({ operationId }),
                  onFailure: (problem) => RedeployMessage.Failed({ problem }),
                }),
              ),
            );
      },
      FoundCurrent: ($, { imageDigest }) => $.evolve({ pending: false, current: imageDigest }),
      Started: ($, { operationId }) => $.evolve({ pending: false, operationId }),
      Failed: ($, { problem }) => $.evolve({ pending: false, problem }),
      ClickedClose: ($) => $.emit(RedeployEvents.Closed()),
    },
    view: (h, { pending, problem, current, operationId }) => {
      const { unit } = h.props;
      const running = isRunning(unit);
      const mono = (text: string) => h.span.class("font-mono text-xs").children(text);
      const close = Button(h, { onPress: RedeployMessage.ClickedClose(), children: ["Close"] });
      const words =
        current !== null
          ? [
              h.p("The registry still names the pinned digest ", mono(shortDigest(current)), "."),
              running
                ? h.p
                    .class("text-muted-foreground")
                    .children(`Restart anyway pulls it again and restarts ${unit.name}.`)
                : null,
            ]
          : [
              h.p(
                "alloco asks the registry for ",
                mono(unit.config?.process?.image ?? "its image"),
                " again.",
              ),
              h.p
                .class("text-muted-foreground")
                .children(
                  running
                    ? `If its digest moved, ${unit.name} restarts on the new image.`
                    : `If its digest moved, ${unit.name} runs the new image at its next start.`,
                ),
            ];
      const title =
        operationId !== null
          ? `Redeploying ${unit.name}`
          : current === null
            ? `Redeploy ${unit.name}?`
            : `${unit.name} is up to date`;
      return Dialog(h, {
        open: h.props.open,
        title,
        dismissible: !pending,
        onClose: RedeployMessage.ClickedClose(),
        body: () => [
          operationId !== null
            ? OperationDetail(h, { key: operationId, props: { operationId } })
            : h.div
                .key("ask")
                .class("flex flex-col gap-3 text-sm")
                .attr("role", "status")
                .children(...words, problem === null ? null : ProblemBanner(h, { error: problem })),
        ],
        footer: (dialog) =>
          operationId !== null || (current !== null && !running)
            ? [close]
            : [
                DialogCancel(h, dialog, {
                  label: current === null ? "Cancel" : "Close",
                  disabled: pending,
                }),
                Button(h, {
                  variant: current === null ? "default" : "destructive",
                  loading: pending,
                  onPress: RedeployMessage.ClickedRedeploy(),
                  children: [current === null ? "Redeploy" : "Restart anyway"],
                }),
              ],
      });
    },
  })
  .pipe(Component.provide(RedeployUnit.layerLasting.pipe(Layer.provide(UnitSectionsClient.layer))));
