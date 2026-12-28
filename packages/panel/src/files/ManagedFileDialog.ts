import { Ids, Runtime } from "@alloco/contract";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { expecting, withReceipts } from "../api/Receipts.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { AskToLeave } from "../navigation/Navigation.ts";
import { Button } from "../ui/Button.ts";
import { Callout, InlineCallout, ProblemBanner } from "../ui/Callout.ts";
import { Dialog, DialogCancel } from "../ui/Dialog.ts";
import { formDraft, heldOf, openProblem } from "../ui/formDraft.ts";
import { Icon } from "../ui/Icons.ts";
import { LazyPending } from "../ui/LazyPending.ts";
import { notice } from "../ui/notices.ts";
import { CodedProblem } from "../ui/problem.ts";
import { FIELD_LABEL, TextField } from "../ui/TextField.ts";
import { UnsavedGuard } from "../ui/UnsavedGuard.ts";
import { UnitCheckbox } from "../unit-sections/unitFormFields.ts";
import {
  FILE_WORDS,
  fileChangeOf,
  fileDraftOf,
  ManagedFileDraft,
  targetProblem,
  TEMPLATE_HINT,
} from "../unit-sections/unitManagedFileDraft.ts";
import { ChangeManagedFile, PreviewManagedFile } from "../unit-sections/unitManagedFilesApi.ts";
import { EditorStep } from "./editorProtocol.ts";
import { isShellScript } from "./shellScript.ts";
import { VariablePicker } from "./VariablePicker.ts";

const FileTextEditor = Component.lazy("FileTextEditor", () =>
  import("./FileTextEditor.ts").then((module) => module.FileTextEditor),
);

const FOCUS_BACK = Duration.millis(50);

export const ManagedFileDialogEvents = UiSchema.TaggedEnum({ Closed: {} });

export const ManagedFileDialogMessage = UiSchema.TaggedEnum({
  Edited: { draft: ManagedFileDraft },
  EditedContent: { content: Schema.String },
  ToggledPreview: {},
  ToggledPicking: { open: Schema.Boolean },
  PickedVariable: { key: Schema.String },
  ReturnedFocus: {},
  ClickedUseLatest: {},
  ClickedSave: {},
  SucceededSave: { target: Schema.String },
  FailedSave: { problem: CodedProblem },
  ClickedClose: {},
  AnsweredClose: { leave: Schema.Boolean },
});

/** Closing the list of variables puts the focus on the button that opened it. */
const ReturnFocus = Command.make("ReturnFocus", {}, () =>
  Effect.as(Effect.sleep(FOCUS_BACK), ManagedFileDialogMessage.ReturnedFocus()),
);

const stepAfter = (step: EditorStep | null, action: "type" | "focus", text: string) => ({
  step: { id: (step?.id ?? 0) + 1, action, text },
});

const startOf = (
  { folder }: { readonly folder: string | null },
  base: Runtime.ManagedFile | null,
): ManagedFileDraft => {
  const draft = fileDraftOf(base);
  return base !== null || folder === null
    ? draft
    : { ...draft, target: `${folder.replace(/\/$/u, "")}/` };
};

const isDirty = (draft: ManagedFileDraft, start: ManagedFileDraft) => !Equal.equals(draft, start);

const Props = Schema.Struct({
  open: Schema.Boolean,
  unitId: Ids.UnitId,
  projectId: Ids.ProjectId,
  /** Where a new file starts. */
  folder: Schema.NullOr(Schema.String),
  file: Schema.NullOr(Runtime.ManagedFile),
  files: Schema.Array(Runtime.ManagedFile),
});
type Props = typeof Props.Type;

const formIn = ({ folder }: Pick<Props, "folder">) =>
  formDraft({
    nameOf: (file: Runtime.ManagedFile | null) => file?.target ?? "The file",
    seed: (file) => startOf({ folder }, file),
    words: FILE_WORDS,
  });

const Model = Schema.Struct({
  edit: heldOf(Schema.NullOr(Runtime.ManagedFile), ManagedFileDraft),
  isSaved: Schema.Boolean,
  previewed: Schema.NullOr(Schema.String),
  saving: Schema.Boolean,
  problem: Schema.NullOr(CodedProblem),
  picking: Schema.Boolean,
  step: Schema.NullOr(EditorStep),
});

/** A file that someone removed stays as it was, to be created again. */
const currentOf = ({ edit, saving }: typeof Model.Type, props: Props) =>
  formIn(props).current(edit, props.file ?? edit.base, saving);

const ManagedFileDialogNoDeps = Html.component({
  name: "ManagedFileDialog",
  props: Props,
  model: Model,
  message: ManagedFileDialogMessage,
  events: ManagedFileDialogEvents,
  queries: {
    preview: {
      query: PreviewManagedFile,
      args: ({ props, model }) =>
        model.previewed === null
          ? undefined
          : { params: { unitId: props.unitId }, payload: { content: model.previewed } },
    },
  },
}).make({
  init: ({ props }) => ({
    edit: formIn(props).start(props.file),
    isSaved: false,
    previewed: null,
    saving: false,
    problem: null,
    picking: false,
    step: null,
  }),
  update: {
    Edited: ($, { draft }) =>
      $.model.saving
        ? $.model
        : $.evolve({ edit: { ...currentOf($.model, $.props), draft }, problem: null }),
    EditedContent: ($, { content }) => {
      if ($.model.saving) return $.model;
      const edit = currentOf($.model, $.props);
      return $.evolve({
        edit: { ...edit, draft: { ...edit.draft, content } },
        previewed: null,
        problem: null,
      });
    },
    ToggledPreview: ($) =>
      $.evolve({
        previewed: $.model.previewed === null ? currentOf($.model, $.props).draft.content : null,
      }),
    ToggledPicking: ($, { open }) =>
      open ? $.evolve({ picking: true }) : $.evolve({ picking: false }).run(ReturnFocus.make()),
    PickedVariable: ($, { key }) =>
      $.evolve({
        picking: false,
        ...stepAfter($.model.step, "type", `{{${key}}}`),
      }).run(ReturnFocus.make()),
    ReturnedFocus: ($) => $.evolve(stepAfter($.model.step, "focus", "")),
    ClickedUseLatest: ($) =>
      $.evolve({
        edit: formIn($.props).start($.props.file ?? $.model.edit.base),
        previewed: null,
        problem: null,
      }),
    ClickedSave: ($) => {
      const { saving } = $.model;
      const { file, files, unitId } = $.props;
      const edit = currentOf($.model, $.props);
      const { draft } = edit;
      const base = file === null ? null : edit.base;
      const isBlocked = base === null && targetProblem(draft.target, files) !== null;
      if (saving || isBlocked || (base !== null && !isDirty(draft, startOf($.props, base))))
        return $.model;
      const { target } = draft;
      return $.evolve({ edit: { ...edit, notice: null }, saving: true, problem: null }).run(
        ChangeManagedFile.make({ unitId, target, change: fileChangeOf(draft, base) }).pipe(
          Command.match({
            onSuccess: () => ManagedFileDialogMessage.SucceededSave({ target }),
            onFailure: (problem) => ManagedFileDialogMessage.FailedSave({ problem }),
          }),
        ),
      );
    },
    SucceededSave: ($, { target }) =>
      $.evolve({ saving: false, isSaved: true })
        .send(ToastProvider, notice("success", `${target} saved`))
        .emit(ManagedFileDialogEvents.Closed()),
    FailedSave: ($, { problem }) => $.evolve({ saving: false, problem }),
    ClickedClose: ($) => {
      const { base, draft } = currentOf($.model, $.props);
      return $.model.saving || isDirty(draft, startOf($.props, base))
        ? $.run(
            AskToLeave.make().pipe(
              Command.map((leave) => ManagedFileDialogMessage.AnsweredClose({ leave })),
            ),
          )
        : $.emit(ManagedFileDialogEvents.Closed());
    },
    AnsweredClose: ($, { leave }) => (leave ? $.emit(ManagedFileDialogEvents.Closed()) : $.model),
  },
  subscriptions: ({ model }) => expecting([model.saving], () => model.saving),
  view: (h, model) => {
    const { previewed, saving, picking } = model;
    const { base, draft, notice: said } = currentOf(model, h.props);
    const problem = openProblem(model.problem, said !== null);
    const { file, files, open, unitId, projectId } = h.props;
    const isNew = base === null;
    const isRemoved = !isNew && file === null;
    const dirty = open && !model.isSaved && isDirty(draft, startOf(h.props, base));
    const wrongTarget = isNew || isRemoved ? targetProblem(draft.target, files) : null;
    const preview = previewed === null ? null : retainedQueryValue(h.queries.preview);
    const previewing = previewed !== null && AsyncResult.isFailure(h.queries.preview) === false;
    const showing = preview !== null;
    return h.div.class("contents").children(
      UnsavedGuard(h, {
        key: "guard",
        props: {
          unsaved: dirty || saving ? (isNew ? "the new managed file" : draft.target) : null,
          saving,
        },
      }),
      Dialog(h, {
        key: "dialog",
        open,
        wide: true,
        title: isNew ? "New managed file" : "Edit managed file",
        description:
          "Alloco overwrites the whole file before each start, so changes made on disk are lost. Backups leave it out unless its volume includes managed files.",
        dismissible: !saving,
        onClose: ManagedFileDialogMessage.ClickedClose(),
        body: (dialog) => [
          h.div
            .class("grid min-w-0 gap-4")
            .attr("inert", saving ? "" : undefined)
            .children(
              isRemoved
                ? InlineCallout(h, {
                    tone: "warning",
                    text: "Someone stopped managing this file. Save to create it again.",
                  })
                : null,
              said === null
                ? null
                : Callout(h, {
                    tone: "warning",
                    title: said.title,
                    children: [said.detail],
                    actions: [
                      Button(h, {
                        variant: "ghost",
                        size: "sm",
                        onPress: ManagedFileDialogMessage.ClickedUseLatest(),
                        children: ["Discard my edits"],
                      }),
                    ],
                  }),
              TextField(h, {
                key: "target",
                label: "File path",
                value: draft.target,
                disabled: !isNew,
                ...(draft.target.length > 1 && wrongTarget !== null && !draft.target.endsWith("/")
                  ? { error: wrongTarget }
                  : {}),
                onUpdate: (target) =>
                  ManagedFileDialogMessage.Edited({ draft: { ...draft, target } }),
                decorate: (input) =>
                  (isNew ? dialog.initialFocus(input) : input)
                    .class("font-mono")
                    .attr("placeholder", "/data/server.properties"),
              }),
              h.div.class("grid min-w-0 gap-1.5").children(
                h.div.class("flex flex-wrap items-center justify-between gap-1").children(
                  h.span
                    .class(FIELD_LABEL)
                    .id(h.id("contents"))
                    .children(showing ? "Preview" : "Contents"),
                  h.div.class("flex items-center gap-1").children(
                    showing
                      ? null
                      : Button(h, {
                          variant: "ghost",
                          size: "sm",
                          className: "text-xs",
                          opensDialog: true,
                          onPress: ManagedFileDialogMessage.ToggledPicking({ open: true }),
                          children: [Icon(h, "code"), "Variables"],
                        }),
                    Button(h, {
                      size: "sm",
                      className: "text-xs",
                      loading: previewing && !showing,
                      onPress: ManagedFileDialogMessage.ToggledPreview(),
                      children: [Icon(h, showing ? "edit" : "eye"), showing ? "Edit" : "Preview"],
                    }),
                  ),
                ),
                h.div
                  .key("template")
                  .class(
                    "flex h-80 min-w-0 flex-col overflow-hidden rounded-lg border editor-dense",
                  )
                  .attr("hidden", showing ? "" : undefined)
                  .style(showing ? { display: "none" } : {})
                  .children(
                    FileTextEditor(h, {
                      key: "contents",
                      props: {
                        text: draft.content,
                        filename: draft.target,
                        label: "Contents",
                        templated: true,
                        step: model.step,
                      },
                      onEmit: {
                        Edited: ({ text }) =>
                          ManagedFileDialogMessage.EditedContent({ content: text }),
                        ChangedHistory: () => undefined,
                        ChangedMatches: () => undefined,
                        RequestedSave: () => ManagedFileDialogMessage.ClickedSave(),
                        RequestedFind: () => undefined,
                      },
                      fallback: (result) => LazyPending(h, result),
                    }),
                  ),
                preview === null
                  ? null
                  : h.div
                      .key("preview")
                      .class(
                        "flex h-80 min-w-0 flex-col overflow-hidden rounded-lg border editor-dense",
                      )
                      .children(
                        FileTextEditor(h, {
                          key: "preview",
                          props: {
                            text: preview.content,
                            filename: draft.target,
                            label: "Preview",
                            readOnly: true,
                          },
                          onEmit: {
                            Edited: () => undefined,
                            ChangedHistory: () => undefined,
                            ChangedMatches: () => undefined,
                            RequestedSave: () => undefined,
                            RequestedFind: () => undefined,
                          },
                          fallback: (result) => LazyPending(h, result),
                        }),
                      ),
                h.p
                  .class("text-xs text-muted-foreground")
                  .attr("role", "status")
                  .children(
                    preview === null
                      ? `${TEMPLATE_HINT}${isShellScript(draft.target, draft.content) ? " Shell scripts can also use $NAME without file management." : ""}`
                      : `Values can change before startup. ${preview.containsSecret ? "Secrets are hidden. " : ""}Save keeps the template.`,
                  ),
                previewed !== null && AsyncResult.isFailure(h.queries.preview)
                  ? ProblemBanner(h, {
                      title: "Could not preview this template",
                      error: h.queries.preview.cause,
                    })
                  : null,
              ),
              UnitCheckbox(h, {
                key: "executable",
                label: "Executable",
                checked: draft.executable,
                onToggle: (executable) =>
                  ManagedFileDialogMessage.Edited({ draft: { ...draft, executable } }),
              }),
              problem === null ? null : ProblemBanner(h, { error: problem }),
            ),
        ],
        footer: (dialog) => [
          DialogCancel(h, dialog, { disabled: saving }),
          Button(h, {
            variant: "default",
            loading: saving,
            disabled: wrongTarget !== null || !(dirty || isRemoved),
            onPress: ManagedFileDialogMessage.ClickedSave(),
            children: ["Save"],
          }),
        ],
      }),
      VariablePicker(h, {
        key: "variables",
        props: { open: picking, unitId, projectId },
        onEmit: {
          Picked: ({ key }) => ManagedFileDialogMessage.PickedVariable({ key }),
          Closed: () => ManagedFileDialogMessage.ToggledPicking({ open: false }),
        },
      }),
    );
  },
});

export const ManagedFileDialog = ManagedFileDialogNoDeps.pipe(withReceipts);
