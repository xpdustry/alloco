import { type Access, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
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
import { LimitReason } from "./PortLanes.ts";
import { addDraft, type Neighbour, obstaclesOf, roomFrom, sizeLimits } from "./portLayout.ts";
import { countOf, numberOf, portOf, type PortSpan, rangeLabel, sizeOf } from "./portRanges.ts";

const StartPort = Html.ref("AddPortsStart", "input");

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
  start: Schema.NullOr(Schema.String),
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

const draftIn = ({ start, size }: typeof Model.Type, { own, neighbours }: Taken) =>
  addDraft(start, size, own, neighbours);

/** Assigns public ports to an organisation. Rendered only while it is open. */
export const AddPortsDialog = Html.component({
  name: "AddPortsDialog",
  props: Schema.Struct({ orgId: Ids.OrgId }),
  model: Model,
  message: Message,
  events: AddPortsEvents,
  queries: { organisations: { query: ListOrganisations, args: () => ({}) } },
}).make({
  init: () => ({ start: null, size: "1", toldUp: null, saving: false, problem: null }),
  update: {
    ClickedSuggestion: ($, { start }) =>
      $.evolve({ start: `${start}`, toldUp: null, problem: null }).run(
        HtmlCommand.Focus.make({ ref: StartPort }).pipe(Command.asNoop),
      ),
    UpdatedStart: ($, { value }) => $.evolve({ start: value, toldUp: null, problem: null }),
    UpdatedSize: ($, { value }) => $.evolve({ size: value, toldUp: null, problem: null }),
    PressedBound: ($, { up }) => $.evolve({ toldUp: up }),
    Submitted: ($) => {
      const { span: range, problem } = draftIn(
        $.model,
        takenOf($.props.orgId, retainedQueryValue($.queries.organisations)?.organisations ?? []),
      );
      return range === null || problem !== null || $.model.saving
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
    const { size, saving } = model;
    const taken = takenOf(
      h.props.orgId,
      retainedQueryValue(h.queries.organisations)?.organisations ?? [],
    );
    const { own, neighbours } = taken;
    const { start, span, problem, next: suggestion } = draftIn(model, taken);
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
              value: numberOf(start),
              min: 1,
              max: 65_535,
              buttons: false,
              placeholder: suggestion === null ? "25565" : `${suggestion.fromPort}`,
              disabled: saving,
              onValue: (value) => Message.UpdatedStart({ value: value === null ? "" : `${value}` }),
              decorate: (input) => dialog.initialFocus(input).ref(StartPort),
            }),
            suggestion === null
              ? null
              : PlainButton(h)
                  .class(
                    suggestion.fromPort === from && "invisible",
                    "touch-target relative w-fit rounded-sm text-xs text-muted-foreground underline underline-offset-4 focus-ring hover:text-foreground pointer-coarse:min-h-11",
                  )
                  .on("click", Message.ClickedSuggestion({ start: suggestion.fromPort }))
                  .children(`Next free: ${suggestion.fromPort}`),
          ),
          h.div.class("flex min-w-0 flex-col gap-2").children(
            h.label.class(FIELD_LABEL).attr("for", h.id("size")).children("Number of ports"),
            h.div.children(
              NumberPicker(h, {
                key: "size",
                id: h.id("size"),
                label: "Number of ports",
                value: numberOf(size),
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
                onValue: (value) =>
                  Message.UpdatedSize({ value: value === null ? "" : `${value}` }),
                onBound: (direction) => Message.PressedBound({ up: direction === 1 }),
              }),
              LimitReason(
                h,
                model.toldUp === null ? null : model.toldUp ? limits.grow : limits.shrink,
              ),
            ),
            h.span
              .class("sr-only")
              .id(h.id("limits"))
              .children(limits.grow ?? ""),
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
