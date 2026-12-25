import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { Button } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { TextField } from "../ui/TextField.ts";
import { joinPath, newNameProblem } from "./filePaths.ts";
import { FileProblem } from "./fileProblem.ts";

const FileNameMessage = UiSchema.TaggedEnum({
  Opened: {},
  UpdatedName: { name: Schema.String },
  SubmittedName: {},
  ClickedClose: {},
});

const FileNameEvents = UiSchema.TaggedEnum({ Submitted: { name: Schema.String }, Closed: {} });

const problemWith = (name: string, props: { current: string; taken: ReadonlyArray<string> }) =>
  newNameProblem(
    name,
    props.taken.flatMap((each) => (each === props.current ? [] : [{ name: each }])),
  );

export const FileNameDialog = Html.component({
  name: "FileNameDialog",
  props: Schema.Struct({
    open: Schema.Boolean,
    title: Schema.String,
    /** Shown with the name, so it is clear where the item goes. */
    folder: Schema.String,
    placeholder: Schema.optionalKey(Schema.String),
    current: Schema.String,
    taken: Schema.Array(Schema.String),
    submitLabel: Schema.String,
    pending: Schema.Boolean,
    problem: Schema.NullOr(FileProblem),
  }),
  model: Schema.Struct({ name: Schema.String }),
  message: FileNameMessage,
  events: FileNameEvents,
}).make({
  init: ($) => ({ name: $.props.current }),
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? FileNameMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.set({ name: $.props.current }),
    UpdatedName: ($, { name }) => $.set({ name }),
    SubmittedName: ($) => {
      const name = $.model.name.trim();
      if ($.props.pending || problemWith(name, $.props) !== null) return $.model;
      return name === $.props.current
        ? $.emit(FileNameEvents.Closed())
        : $.emit(FileNameEvents.Submitted({ name }));
    },
    ClickedClose: ($) => $.emit(FileNameEvents.Closed()),
  },
  view: (h, { name }) => {
    const { props } = h;
    const problem = problemWith(name, props);
    const shown = name === "" ? null : problem;
    return Dialog(h, {
      open: props.open,
      title: props.title,
      dismissible: !props.pending,
      onClose: FileNameMessage.ClickedClose(),
      body: (dialog) => [
        h.form
          .class("grid gap-4")
          .id(h.id("form"))
          .on("submit", FileNameMessage.SubmittedName(), { preventDefault: true })
          .children(
            TextField(h, {
              key: "name",
              label: "Name",
              value: name,
              disabled: props.pending,
              onUpdate: (next) => FileNameMessage.UpdatedName({ name: next }),
              decorate: (input) =>
                dialog
                  .initialFocus(input)
                  .class("font-mono")
                  .attr("placeholder", props.placeholder)
                  .attr("aria-describedby", h.id("problem"))
                  .attr("aria-invalid", shown === null ? undefined : "true")
                  .attr("aria-errormessage", h.id("problem")),
            }),
            h.p
              .class(
                "-mt-2 text-xs wrap-anywhere",
                shown === null ? "font-mono text-muted-foreground" : "text-destructive-foreground",
              )
              .id(h.id("problem"))
              .attr("role", "status")
              .children(shown ?? joinPath(props.folder, name.trim())),
            props.problem === null ? null : ProblemBanner(h, { error: props.problem }),
          ),
      ],
      footer: (dialog) => [
        DialogCancel(h, dialog, { disabled: props.pending }),
        Button(h, {
          variant: "default",
          type: "submit",
          form: h.id("form"),
          loading: props.pending,
          disabled: problem !== null || name.trim() === props.current,
          children: [props.submitLabel],
        }),
      ],
    });
  },
});
