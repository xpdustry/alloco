import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { FormDialog } from "../ui/makeFormDialog.ts";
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
    return FormDialog(h, {
      key: "file-name",
      open: props.open,
      title: props.title,
      submitLabel: props.submitLabel,
      saving: props.pending,
      ready: problem === null && name.trim() !== props.current,
      problem: props.problem,
      onSubmit: FileNameMessage.SubmittedName(),
      onClose: FileNameMessage.ClickedClose(),
      body: (dialog) => [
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
      ],
    });
  },
});
