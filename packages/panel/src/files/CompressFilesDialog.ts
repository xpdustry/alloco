import { Archives, Files } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { Button } from "../ui/Button.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { plural } from "../ui/format.ts";
import { SelectField } from "../ui/SelectField.ts";
import { TextField } from "../ui/TextField.ts";
import {
  type ArchiveFormat,
  checkArchiveName,
  DEFAULT_FORMAT,
  replaceLabel,
  submitLabel,
} from "./archiveNaming.ts";
import { joinPath, nameOf } from "./filePaths.ts";

const Format = Schema.Literals(Archives.SUFFIXES);

const formatOf = (value: string): ArchiveFormat =>
  Archives.SUFFIXES.find((format) => format === value) ?? DEFAULT_FORMAT;

const CompressMessage = UiSchema.TaggedEnum({
  Opened: {},
  UpdatedName: { name: Schema.String },
  PickedFormat: { format: Format },
  ToggledReplace: {},
  Submitted: {},
  ClickedClose: {},
});

const CompressEvents = UiSchema.TaggedEnum({
  Submitted: { archive: Schema.String, replace: Schema.Boolean },
  Closed: {},
});

const CompressProps = Schema.Struct({
  open: Schema.Boolean,
  names: Schema.Array(Schema.String),
  listing: Files.FileListing,
});

const startOf = ({ names, listing }: typeof CompressProps.Type) => ({
  name: (names.length === 1 ? names[0] : nameOf(listing.path)) || "archive",
  format: DEFAULT_FORMAT,
  replace: false,
});

const checkOf = (
  { names, listing }: typeof CompressProps.Type,
  model: { readonly name: string; readonly format: ArchiveFormat; readonly replace: boolean },
) => {
  const { problem, replaces } = checkArchiveName(model.name.trim(), model.format, names, listing);
  const archive = `${model.name.trim()}${model.format}`;
  return {
    archive,
    problem,
    replaces,
    ready: problem === null && (replaces === null || model.replace),
  };
};

export const CompressFilesDialog = Html.component({
  name: "CompressFilesDialog",
  props: CompressProps,
  model: Schema.Struct({ name: Schema.String, format: Format, replace: Schema.Boolean }),
  message: CompressMessage,
  events: CompressEvents,
}).make({
  init: ($) => startOf($.props),
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? CompressMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.set(startOf($.props)),
    UpdatedName: ($, { name }) => $.evolve({ name, replace: false }),
    PickedFormat: ($, { format }) => $.evolve({ format, replace: false }),
    ToggledReplace: ($) => $.evolve({ replace: (replace) => !replace }),
    Submitted: ($) => {
      const { archive, ready, replaces } = checkOf($.props, $.model);
      return ready
        ? $.emit(
            CompressEvents.Submitted({
              archive: joinPath($.props.listing.path, archive),
              replace: replaces !== null,
            }),
          )
        : $.model;
    },
    ClickedClose: ($) => $.emit(CompressEvents.Closed()),
  },
  view: (h, model) => {
    const { open, names, listing } = h.props;
    const { archive, problem, replaces, ready } = checkOf(h.props, model);
    return Dialog(h, {
      open,
      title: `Compress ${names.length === 1 ? names[0] : plural(names.length, "item")}`,
      description:
        "Creates one archive in this folder. The server keeps running, and you can cancel any time.",
      onClose: CompressMessage.ClickedClose(),
      body: (dialog) => [
        h.form
          .class("grid gap-4")
          .id(h.id("form"))
          .on("submit", CompressMessage.Submitted(), { preventDefault: true })
          .children(
            h.div.class("flex items-end gap-2").children(
              TextField(h, {
                key: "name",
                label: "Archive name",
                value: model.name,
                className: "min-w-0 flex-1",
                onUpdate: (name) => CompressMessage.UpdatedName({ name }),
                decorate: (input) =>
                  dialog
                    .initialFocus(input)
                    .attr("aria-invalid", problem === null ? undefined : "true"),
              }),
              SelectField(h, {
                key: "format",
                props: {
                  label: "Archive format",
                  value: model.format,
                  options: Archives.SUFFIXES.map((format) => ({ value: format, label: format })),
                  className: "w-28 shrink-0",
                },
                onEmit: {
                  Picked: ({ value }) => CompressMessage.PickedFormat({ format: formatOf(value) }),
                },
              }),
            ),
            h.p
              .class(
                "-mt-2 text-xs wrap-anywhere",
                problem === null
                  ? "font-mono text-muted-foreground"
                  : "text-destructive-foreground",
              )
              .attr("role", "status")
              .children(problem ?? joinPath(listing.path, archive)),
            replaces === null
              ? null
              : h.label
                  .key("replace")
                  .class("flex min-h-11 items-center gap-2.5 text-sm wrap-anywhere")
                  .children(
                    h.input
                      .class("size-4 shrink-0 accent-primary focus-ring")
                      .attr("type", "checkbox")
                      .checked(model.replace)
                      .on("change", CompressMessage.ToggledReplace()),
                    replaceLabel(replaces, archive),
                  ),
          ),
      ],
      footer: (dialog) => [
        DialogCancel(h, dialog),
        Button(h, {
          variant: "default",
          type: "submit",
          form: h.id("form"),
          disabled: !ready,
          children: [submitLabel(replaces)],
        }),
      ],
    });
  },
});
