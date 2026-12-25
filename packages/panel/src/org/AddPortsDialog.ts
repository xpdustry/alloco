import { Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { FormDialog } from "../account/shared/FormDialog.ts";
import { FormField } from "../ui/FormField.ts";
import { Pills } from "../ui/FormRows.ts";
import { notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { AddPortRange } from "./orgCommands.ts";
import { rangeProblem, typedRange } from "./portRanges.ts";

const AddPortsMessage = UiSchema.TaggedEnum({
  PickedAllocation: { range: Schema.Boolean },
  UpdatedPort: { end: Schema.Literals(["from", "to"]), value: Schema.String },
  Submitted: {},
  Succeeded: {},
  Failed: { problem: Problem },
  ClickedClose: {},
});
const Message = AddPortsMessage;

const AddPortsEvents = UiSchema.TaggedEnum({ Closed: {} });

const Model = Schema.Struct({
  range: Schema.Boolean,
  from: Schema.String,
  to: Schema.String,
  saving: Schema.Boolean,
  problem: Schema.NullOr(Problem),
});

const typedIn = ({ range, from, to }: typeof Model.Type) =>
  range && Str.isEmpty(to.trim()) ? null : typedRange(from, range ? to : "");

/** Assigns public ports to an organisation. Rendered only while it is open. */
export const AddPortsDialog = Html.component({
  name: "AddPortsDialog",
  props: Schema.Struct({ orgId: Ids.OrgId }),
  model: Model,
  message: Message,
  events: AddPortsEvents,
}).make({
  init: () => ({ range: false, from: "", to: "", saving: false, problem: null }),
  update: {
    PickedAllocation: ($, { range }) => $.evolve({ range }),
    UpdatedPort: ($, { end, value }) => $.evolve({ [end]: value, problem: null }),
    Submitted: ($) => {
      const range = typedIn($.model);
      return range === null || $.model.saving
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
    const { range, from, to, saving } = model;
    return FormDialog(h, {
      key: "add-ports",
      open: true,
      title: "Add public ports",
      description: "Only this organisation can publish the ports you assign here.",
      submitLabel: range ? "Add range" : "Add port",
      saving,
      ready: typedIn(model) !== null,
      problem: model.problem,
      on: {
        submit: Message.Submitted(),
        close: Message.ClickedClose(),
      },
      body: (dialog) => [
        Pills(h, {
          key: "allocation",
          label: "Allocation",
          value: range ? "range" : "single",
          items: [
            { value: "single", label: "Single port" },
            { value: "range", label: "Range" },
          ],
          disabled: saving,
          onPick: (value) => Message.PickedAllocation({ range: value === "range" }),
        }),
        h.div.class(range ? "grid gap-4 sm:grid-cols-2" : "").children(
          FormField(h, {
            key: "from",
            label: range ? "Start port" : "Port",
            value: from,
            placeholder: "25565",
            inputMode: "numeric",
            error: rangeProblem(from, range ? to : ""),
            disabled: saving,
            onUpdate: (value) => Message.UpdatedPort({ end: "from", value }),
            decorate: (input) => dialog.initialFocus(input),
          }),
          range
            ? FormField(h, {
                key: "to",
                label: "End port",
                value: to,
                placeholder: "25580",
                inputMode: "numeric",
                disabled: saving,
                onUpdate: (value) => Message.UpdatedPort({ end: "to", value }),
              })
            : null,
        ),
      ],
    });
  },
});
