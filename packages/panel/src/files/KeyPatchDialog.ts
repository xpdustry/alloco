import { Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { expecting, withReceipts } from "../api/Receipts.ts";
import { Button } from "../ui/Button.ts";
import { Callout, ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { formDraft, heldOf, openProblem } from "../ui/formDraft.ts";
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
});

const KeyPatchMessage = UiSchema.TaggedEnum({
  Opened: {},
  Edited: { draft: Draft },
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
    ? { target, format: patchFormatOf(target), text: "" }
    : {
        target: patch.target,
        format: patch.format,
        text: printPatchEntries(patch.entries),
      };

/** `target` is where a new patch starts. */
const formAt = (target: string) =>
  formDraft({
    nameOf: (patch: Runtime.KeyPatch | null) => patch?.target ?? target,
    seed: (patch) => draftOf(patch, target),
    words: { target: "the file path", format: "the format", text: "the keys" },
  });

const Props = Schema.Struct({
  open: Schema.Boolean,
  unitId: Ids.UnitId,
  /** `null` adds keys to a file that does not have any yet. */
  patch: Schema.NullOr(Runtime.KeyPatch),
  target: Schema.String,
  fixed: Schema.Boolean,
});

const Model = Schema.Struct({
  edit: heldOf(Schema.NullOr(Runtime.KeyPatch), Draft),
  pending: Schema.Boolean,
  problem: Schema.NullOr(FileProblem),
});

const currentOf = (
  { edit, pending }: typeof Model.Type,
  { patch, target }: Pick<typeof Props.Type, "patch" | "target">,
) => formAt(target).current(edit, patch, pending);

const KeyPatchDialogNoDeps = Html.component({
  name: "KeyPatchDialog",
  props: Props,
  model: Model,
  message: KeyPatchMessage,
  events: KeyPatchEvents,
}).make({
  init: ({ props }) => ({
    edit: formAt(props.target).start(props.patch),
    pending: false,
    problem: null,
  }),
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? KeyPatchMessage.Opened() : undefined,
  update: {
    Opened: ($) =>
      $.set({ edit: formAt($.props.target).start($.props.patch), pending: false, problem: null }),
    Edited: ($, { draft }) =>
      $.evolve({ edit: { ...currentOf($.model, $.props), draft }, problem: null }),
    ClickedSave: ($) => {
      const edit = currentOf($.model, $.props);
      const { base, draft } = edit;
      const entries = parsePatchEntries(draft.text);
      if ($.model.pending || !isComplete(draft)) return $.model;
      return $.evolve({ edit: { ...edit, notice: null }, pending: true, problem: null }).run(
        SetKeyPatch.make({
          unitId: $.props.unitId,
          target: draft.target,
          format: draft.format,
          entries,
          revision: base?.revision ?? null,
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
    Failed: ($, { problem }) =>
      $.evolve({
        pending: false,
        // For keys that exist, the node means their revision.
        problem:
          $.props.patch !== null && problem.code === "key_patch_conflict"
            ? { ...problem, code: "stale_revision" }
            : problem,
      }),
    ClickedClose: ($) => $.emit(KeyPatchEvents.Closed()),
  },
  subscriptions: ({ model }) => expecting([model.pending], () => model.pending),
  view: (h, model) => {
    const { pending } = model;
    const { open, patch, fixed } = h.props;
    const { draft, notice: said } = currentOf(model, h.props);
    const problem = openProblem(model.problem, said !== null);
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
            said === null
              ? null
              : h.div
                  .key("said")
                  .class("sm:col-span-3")
                  .children(
                    Callout(h, {
                      tone: "warning",
                      title: said.title,
                      children: [h.p(said.detail)],
                    }),
                  ),
            TextField(h, {
              key: "target",
              label: "File path",
              className: "sm:col-span-2",
              value: draft.target,
              disabled: fixed || patch !== null || pending,
              onUpdate: (target) => KeyPatchMessage.Edited({ draft: { ...draft, target } }),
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
                    : KeyPatchMessage.Edited({ draft: { ...draft, format } });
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
                .on("input", ({ value }) =>
                  KeyPatchMessage.Edited({ draft: { ...draft, text: value } }),
                ),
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
          disabled: pending || !isComplete(draft),
          children: ["Save"],
        }),
      ],
    });
  },
});

export const KeyPatchDialog = KeyPatchDialogNoDeps.pipe(withReceipts);
