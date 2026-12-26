import { Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Component, Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { expecting, Receipts } from "../api/Receipts.ts";
import { Button } from "../ui/Button.ts";
import { InlineCallout, ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { notice } from "../ui/notices.ts";
import { SelectField } from "../ui/SelectField.ts";
import { FIELD_LABEL, INPUT, TextField } from "../ui/TextField.ts";
import { SetKeyPatch } from "./fileCommands.ts";
import { FileProblem, fileProblemOf } from "./fileProblem.ts";
import { parsePatchEntries, patchFormatOf, printPatchEntries } from "./keyPatchEntries.ts";

const FORMATS = Runtime.PatchFormat.literals;

const Draft = Schema.Struct({
  target: Schema.String,
  format: Runtime.PatchFormat,
  text: Schema.String,
  revision: Schema.NullOr(Runtime.KeyPatch.fields.revision),
});

const KeyPatchMessage = UiSchema.TaggedEnum({
  Opened: {},
  UpdatedTarget: { target: Schema.String },
  ClickedReload: {},
  UpdatedText: { text: Schema.String },
  PickedFormat: { format: Runtime.PatchFormat },
  ClickedSave: {},
  Succeeded: { done: Schema.String },
  Failed: { problem: FileProblem },
  ClickedClose: {},
});

const KeyPatchEvents = UiSchema.TaggedEnum({ Closed: {} });

const isComplete = ({ target, text }: typeof Draft.Type) =>
  target.startsWith("/") && parsePatchEntries(text).length > 0;

const draftOf = (patch: Runtime.KeyPatch | null, target: string) =>
  patch === null
    ? { target, format: patchFormatOf(target), text: "", revision: null }
    : {
        target: patch.target,
        format: patch.format,
        text: printPatchEntries(patch.entries),
        revision: patch.revision,
      };

const KeyPatchDialogNoDeps = Html.component({
  name: "KeyPatchDialog",
  props: Schema.Struct({
    open: Schema.Boolean,
    unitId: Ids.UnitId,
    /** `null` adds keys to a file that does not have any yet. */
    patch: Schema.NullOr(Runtime.KeyPatch),
    target: Schema.String,
    fixed: Schema.Boolean,
  }),
  model: Schema.Struct({
    draft: Draft,
    pending: Schema.Boolean,
    problem: Schema.NullOr(FileProblem),
  }),
  message: KeyPatchMessage,
  events: KeyPatchEvents,
}).make({
  init: ({ props }) => ({
    draft: draftOf(props.patch, props.target),
    pending: false,
    problem: null,
  }),
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? KeyPatchMessage.Opened() : undefined,
  update: {
    Opened: ($) =>
      $.set({ draft: draftOf($.props.patch, $.props.target), pending: false, problem: null }),
    UpdatedTarget: ($, { target }) => $.evolve({ draft: (draft) => ({ ...draft, target }) }),
    ClickedReload: ($) =>
      $.evolve({ draft: draftOf($.props.patch, $.props.target), problem: null }),
    UpdatedText: ($, { text }) => $.evolve({ draft: (draft) => ({ ...draft, text }) }),
    PickedFormat: ($, { format }) => $.evolve({ draft: (draft) => ({ ...draft, format }) }),
    ClickedSave: ($) => {
      const { draft, pending } = $.model;
      const entries = parsePatchEntries(draft.text);
      if (pending || !isComplete(draft)) return $.model;
      return $.evolve({ pending: true, problem: null }).run(
        SetKeyPatch.make({
          unitId: $.props.unitId,
          target: draft.target,
          format: draft.format,
          entries,
          revision: draft.revision,
        }).pipe(
          Command.match({
            onSuccess: () => KeyPatchMessage.Succeeded({ done: "Managed keys saved" }),
            onFailure: (error) => KeyPatchMessage.Failed({ problem: fileProblemOf(error) }),
          }),
        ),
      );
    },
    Succeeded: ($, { done }) =>
      $.evolve({ pending: false })
        .send(ToastProvider, notice("success", done))
        .emit(KeyPatchEvents.Closed()),
    Failed: ($, { problem }) => $.evolve({ pending: false, problem }),
    ClickedClose: ($) => $.emit(KeyPatchEvents.Closed()),
  },
  subscriptions: ({ model }) => expecting([model.pending], () => model.pending),
  view: (h, { draft, pending, problem }) => {
    const { open, patch, fixed } = h.props;
    const moved = patch !== null && patch.revision !== draft.revision;
    return Dialog(h, {
      open,
      title: patch === null ? "Add managed keys" : "Edit managed keys",
      description: "Applied on each start. Secret variables cannot be used here.",
      dismissible: !pending,
      onClose: KeyPatchMessage.ClickedClose(),
      body: (dialog) => [
        h.form
          .key("form")
          .class("grid gap-4 sm:grid-cols-3")
          .id(h.id("form"))
          .on("submit", KeyPatchMessage.ClickedSave(), { preventDefault: true })
          .children(
            moved
              ? h.div
                  .key("moved")
                  .class("sm:col-span-3")
                  .children(
                    InlineCallout(h, {
                      tone: "warning",
                      text: "This changed while you were editing. Reload to discard your edits and start again.",
                      actions: [
                        Button(h, {
                          variant: "ghost",
                          size: "sm",
                          onPress: KeyPatchMessage.ClickedReload(),
                          children: ["Reload"],
                        }),
                      ],
                    }),
                  )
              : null,
            TextField(h, {
              key: "target",
              label: "File path",
              className: "sm:col-span-2",
              value: draft.target,
              disabled: fixed || patch !== null || pending,
              onUpdate: (target) => KeyPatchMessage.UpdatedTarget({ target }),
              decorate: (input) =>
                (fixed || patch !== null ? input : dialog.initialFocus(input))
                  .class("font-mono")
                  .attr("placeholder", "/data/server.properties"),
            }),
            SelectField(h, {
              key: "format",
              props: {
                label: "Format",
                labelLook: "plain",
                value: draft.format,
                options: FORMATS.map((format) => ({ value: format, label: format })),
                disabled: pending,
              },
              onEmit: {
                Picked: ({ value }) => {
                  const format = FORMATS.find((each) => each === value);
                  return format === undefined
                    ? undefined
                    : KeyPatchMessage.PickedFormat({ format });
                },
              },
            }),
            h.div.class("grid gap-1.5 sm:col-span-3").children(
              h.label.class(FIELD_LABEL).attr("for", h.id("keys")).children("Keys"),
              (fixed || patch !== null ? dialog.initialFocus(h.textarea) : h.textarea)
                .id(h.id("keys"))
                .class(cn(INPUT, "h-48 resize-y font-mono pointer-coarse:h-48 desk:text-xs"))
                .attrs({ spellcheck: "false", "aria-describedby": h.id("hint") })
                .value(draft.text)
                .disabled(pending)
                .on("input", ({ value }) => KeyPatchMessage.UpdatedText({ text: value })),
              h.p
                .id(h.id("hint"))
                .class("text-xs text-muted-foreground")
                .children("One key = value pair per line"),
            ),
            problem === null
              ? null
              : h.div
                  .key("problem")
                  .class("sm:col-span-3")
                  .children(ProblemBanner(h, { error: problem })),
          ),
      ],
      footer: (dialog) => [
        DialogCancel(h, dialog, { disabled: pending }),
        Button(h, {
          variant: "default",
          type: "submit",
          form: h.id("form"),
          loading: pending,
          disabled: moved || pending || !isComplete(draft),
          children: ["Save"],
        }),
      ],
    });
  },
});

export const KeyPatchDialog = KeyPatchDialogNoDeps.pipe(Component.provide(Receipts.layer));
