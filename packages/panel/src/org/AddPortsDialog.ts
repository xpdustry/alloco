import { type Access, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { FormDialog } from "../account/shared/FormDialog.ts";
import { ListOrganisations } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { PlainButton } from "../ui/Button.ts";
import { plural } from "../ui/format.ts";
import { FIELD_LABEL } from "../ui/FormField.ts";
import { notice } from "../ui/notices.ts";
import { NumberPicker } from "../ui/NumberPicker.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { AddPortRange } from "./orgCommands.ts";
import {
  clashOf,
  freeBlock,
  type Neighbour,
  obstaclesOf,
  POOL_START,
  roomFrom,
  sizeLimits,
} from "./portLayout.ts";
import {
  countOf,
  portOf,
  type PortSpan,
  rangeLabel,
  sizedSpan,
  sizeOf,
  sizeProblem,
} from "./portRanges.ts";

const AddPortsMessage = UiSchema.TaggedEnum({
  ClickedSuggestion: { start: Schema.Int },
  UpdatedStart: { value: Schema.String },
  UpdatedSize: { value: Schema.String },
  PressedBound: { up: Schema.Boolean },
  Submitted: {},
  Succeeded: {},
  Failed: { problem: Problem },
  ClickedClose: {},
});
const Message = AddPortsMessage;

const AddPortsEvents = UiSchema.TaggedEnum({ Closed: {} });

const Model = Schema.Struct({
  start: Schema.String,
  size: Schema.String,
  toldUp: Schema.NullOr(Schema.Boolean),
  saving: Schema.Boolean,
  problem: Schema.NullOr(Problem),
});

interface Taken {
  readonly own: ReadonlyArray<PortSpan>;
  readonly neighbours: ReadonlyArray<Neighbour>;
}

const takenOf = (orgId: Ids.OrgId, listed: ReadonlyArray<Access.Organisation>): Taken => ({
  own: listed.flatMap(({ id, portRanges }) => (id === orgId ? portRanges : [])),
  neighbours: listed.flatMap(({ id, name, portRanges }) =>
    id === orgId ? [] : portRanges.map((span) => ({ name, span })),
  ),
});

const problemIn = ({ start, size }: typeof Model.Type, { own, neighbours }: Taken) => {
  const typed = sizeProblem(start, size);
  if (typed !== null) return typed;
  const span = sizedSpan(start, size);
  if (span === null) return null;
  return clashOf(span, obstaclesOf(own, neighbours))?.overlap ?? null;
};

const firstFree = ({ own, neighbours }: Taken) => {
  const after = Math.max(POOL_START, ...own.map(({ toPort }) => toPort + 1));
  return freeBlock([...own, ...neighbours.map(({ span }) => span)], 1, after);
};

/** Assigns public ports to an organisation. Rendered only while it is open. */
export const AddPortsDialog = Html.component({
  name: "AddPortsDialog",
  props: Schema.Struct({ orgId: Ids.OrgId }),
  model: Model,
  message: Message,
  events: AddPortsEvents,
  queries: { organisations: { query: ListOrganisations, args: () => ({}) } },
}).make({
  init: () => ({ start: "", size: "1", toldUp: null, saving: false, problem: null }),
  update: {
    ClickedSuggestion: ($, { start }) =>
      $.evolve({ start: `${start}`, toldUp: null, problem: null }),
    UpdatedStart: ($, { value }) => $.evolve({ start: value, toldUp: null, problem: null }),
    UpdatedSize: ($, { value }) => $.evolve({ size: value, toldUp: null, problem: null }),
    PressedBound: ($, { up }) => $.evolve({ toldUp: up }),
    Submitted: ($) => {
      const range = sizedSpan($.model.start, $.model.size);
      const taken = takenOf(
        $.props.orgId,
        retainedQueryValue($.queries.organisations)?.organisations ?? [],
      );
      return range === null || problemIn($.model, taken) !== null || $.model.saving
        ? $.model
        : $.evolve({ saving: true, problem: null }).run(
            AddPortRange.make({ params: { orgId: $.props.orgId }, payload: range }).pipe(
              Command.match({
                onSuccess: () => Message.Succeeded(),
                onFailure: (error) => Message.Failed({ problem: problemOf(error) }),
              }),
            ),
          );
    },
    Succeeded: ($) =>
      $.evolve({ saving: false })
        .send(ToastProvider, notice("success", "Ports added"))
        .emit(AddPortsEvents.Closed()),
    Failed: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => $.emit(AddPortsEvents.Closed()),
  },
  view: (h, model) => {
    const { start, size, saving } = model;
    const taken = takenOf(
      h.props.orgId,
      retainedQueryValue(h.queries.organisations)?.organisations ?? [],
    );
    const { own, neighbours } = taken;
    const span = sizedSpan(start, size);
    const problem = problemIn(model, taken);
    const suggestion = firstFree(taken);
    const from = portOf(start);
    const room = from === null ? null : roomFrom(from, obstaclesOf(own, neighbours));
    const count = span === null ? null : sizeOf(span);
    const amount = countOf(size);
    const limits = sizeLimits(from, room, []);
    return FormDialog(h, {
      key: "add-ports",
      open: true,
      title: "Add public ports",
      description: "Only this organisation can publish the ports you assign here.",
      submitLabel: count === null || count === 1 ? "Add port" : `Add ${plural(count, "port")}`,
      saving,
      ready: span !== null && problem === null,
      problem: model.problem,
      on: {
        submit: Message.Submitted(),
        close: Message.ClickedClose(),
      },
      body: (dialog) => [
        h.div.class("grid gap-4 sm:grid-cols-[8rem_1fr]").children(
          h.div.class("flex min-w-0 flex-col gap-2").children(
            h.label.class(FIELD_LABEL).attr("for", h.id("start")).children("Start port"),
            NumberPicker(h, {
              key: "start",
              id: h.id("start"),
              label: "Start port",
              value: from,
              min: 1,
              max: 65_535,
              buttons: false,
              placeholder: suggestion === null ? "25565" : `${suggestion.fromPort}`,
              disabled: saving,
              onValue: (value) => Message.UpdatedStart({ value: value === null ? "" : `${value}` }),
              decorate: (input) => dialog.initialFocus(input),
            }),
            suggestion === null || suggestion.fromPort === from
              ? null
              : PlainButton(h)
                  .class(
                    "touch-target relative w-fit rounded-sm text-xs text-muted-foreground underline underline-offset-4 focus-ring hover:text-foreground pointer-coarse:min-h-11",
                  )
                  .on("click", Message.ClickedSuggestion({ start: suggestion.fromPort }))
                  .children(`Next free: ${suggestion.fromPort}`),
          ),
          h.div.class("flex min-w-0 flex-col gap-2").children(
            h.label.class(FIELD_LABEL).attr("for", h.id("size")).children("Number of ports"),
            NumberPicker(h, {
              key: "size",
              id: h.id("size"),
              label: "Number of ports",
              value: amount,
              min: 1,
              max:
                limits.max === undefined || amount === null
                  ? limits.max
                  : Math.max(limits.max, amount),
              disabled: saving,
              className: "w-36",
              describedBy: h.id("limits"),
              decreaseLabel: "Remove a port",
              increaseLabel: "Add a port",
              onValue: (value) => Message.UpdatedSize({ value: value === null ? "" : `${value}` }),
              onBound: (direction) => Message.PressedBound({ up: direction === 1 }),
            }),
            h.span
              .class("sr-only")
              .id(h.id("limits"))
              .children(limits.grow ?? ""),
            model.toldUp === null
              ? null
              : h.p
                  .class("text-xs text-muted-foreground")
                  .attr("role", "status")
                  .children(model.toldUp ? (limits.grow ?? "") : limits.shrink),
          ),
        ),
        h.p
          .class(problem === null ? "text-sm text-muted-foreground" : "text-sm text-destructive")
          .attrs({ "aria-live": "polite", role: problem === null ? undefined : "alert" })
          .children(
            problem ??
              (span === null
                ? null
                : [
                    span.fromPort === span.toPort ? "Adds port " : "Adds ports ",
                    h.span.class("font-mono text-foreground").children(rangeLabel(span)),
                  ]),
          ),
      ],
    });
  },
});
