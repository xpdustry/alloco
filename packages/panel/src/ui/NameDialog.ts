import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { Button } from "./Button.ts";
import { ProblemBanner } from "./Callout.ts";
import { Dialog, DialogCancel } from "./Dialog.ts";
import { Problem } from "./problem.ts";
import { TextField } from "./TextField.ts";

const NameDialogMessage = UiSchema.TaggedEnum({
  Opened: {},
  UpdatedName: { name: Schema.String },
  SubmittedName: {},
  ClickedClose: {},
});

const NameDialogEvents = UiSchema.TaggedEnum({
  Submitted: { name: Schema.String },
  Closed: {},
});

const isReady = (draft: string, current: string) =>
  Str.isNonEmpty(draft.trim()) && draft.trim() !== current;

export const NameDialog = Html.component({
  name: "NameDialog",
  props: Schema.Struct({
    open: Schema.Boolean,
    title: Schema.String,
    current: Schema.String,
    submitLabel: Schema.String,
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  model: Schema.Struct({ draft: Schema.String }),
  message: NameDialogMessage,
  events: NameDialogEvents,
}).make({
  init: ($) => ({ draft: $.props.current }),
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? NameDialogMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.evolve({ draft: $.props.current }),
    UpdatedName: ($, { name }) => $.evolve({ draft: name }),
    SubmittedName: ($) =>
      !$.props.pending && isReady($.model.draft, $.props.current)
        ? $.emit(NameDialogEvents.Submitted({ name: $.model.draft.trim() }))
        : $.model,
    ClickedClose: ($) => $.emit(NameDialogEvents.Closed()),
  },
  view: (h, model) =>
    Dialog(h, {
      open: h.props.open,
      title: h.props.title,
      dismissible: !h.props.pending,
      closeLabel: "Cancel",
      onClose: NameDialogMessage.ClickedClose(),
      body: (dialog) => [
        h.form
          .class("grid gap-4")
          .id(h.id("form"))
          .on("submit", NameDialogMessage.SubmittedName(), { preventDefault: true })
          .children(
            TextField(h, {
              key: "name",
              label: "Name",
              value: model.draft,
              disabled: h.props.pending,
              onUpdate: (name) => NameDialogMessage.UpdatedName({ name }),
              decorate: (input) => dialog.initialFocus(input),
            }),
            h.props.problem === null ? null : ProblemBanner(h, { error: h.props.problem }),
          ),
      ],
      footer: (dialog) => [
        DialogCancel(h, dialog, { disabled: h.props.pending }),
        Button(h, {
          variant: "default",
          type: "submit",
          form: h.id("form"),
          loading: h.props.pending,
          disabled: !isReady(model.draft, h.props.current),
          children: [h.props.submitLabel],
        }),
      ],
    }),
});
