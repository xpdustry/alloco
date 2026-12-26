import { Media } from "@alloco/contract";
import * as Duration from "effect/Duration";
import { AsyncResult } from "effect/reactivity";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { Command, Component, Subscription } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { expecting, Receipts } from "../api/Receipts.ts";
import { listen } from "../browser/listen.ts";
import { followChoice, KeepChoice } from "../browser/localChoices.ts";
import { Badge } from "../ui/Badge.ts";
import { Button, PlainButton, ROUND } from "../ui/Button.ts";
import { InlineCallout, ProblemBanner } from "../ui/Callout.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { copiedNotice, CopyText } from "../ui/CopyValue.ts";
import { DataSize } from "../ui/DataSize.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { fileInputRef, HiddenFileInput, openFileInput } from "../ui/HiddenFileInput.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { LazyPending } from "../ui/LazyPending.ts";
import { Menu } from "../ui/Menu.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { UnsavedGuard } from "../ui/UnsavedGuard.ts";
import { Viewport } from "../ui/Viewport.ts";
import { CompareFileDialog } from "./CompareFileDialog.ts";
import { EditorFindBar, NO_FIND } from "./EditorFindBar.ts";
import { DeskFoot, PhoneFoot } from "./editorFoot.ts";
import { RestartServer } from "./fileCommands.ts";
import { DownloadFiles } from "./fileDownloads.ts";
import { FileHeader, PinToggleButton, WrapToggleButton } from "./fileHeader.ts";
import { DownloadInstead, FileMediaPreview } from "./FileMediaPreview.ts";
import { FileNameDialog } from "./FileNameDialog.ts";
import { joinPath, nameOf, parentOf } from "./filePaths.ts";
import { ReadFile, ReadFileOnDisk, WriteFile } from "./filesApi.ts";
import { KeepDraft, ReadKeptDraft } from "./keptDrafts.ts";
import {
  Conflict,
  OpenFileEvents,
  OpenFileMessage,
  OpenFileModel,
  OpenFileProps,
} from "./openFileProtocol.ts";
import {
  fileEntries,
  guardOf,
  isConflict,
  isDiskFull,
  isUnsaved,
  kindOf,
  sizeOf,
  textOf,
  writeOf,
} from "./openFileState.ts";

const FileTextEditor = Component.lazy("FileTextEditor", () =>
  import("./FileTextEditor.ts").then((module) => module.FileTextEditor),
);
const LargeFileViewer = Component.lazy("LargeFileViewer", () =>
  import("./LargeFileViewer.ts").then((module) => module.LargeFileViewer),
);

const WRAP = "alloco_files_wrap";
const RECHECK = Duration.seconds(30);

const returns = listen<void>((emit) => {
  const report = () => {
    if (document.visibilityState === "visible") emit();
  };
  document.addEventListener("visibilitychange", report);
  return () => document.removeEventListener("visibilitychange", report);
});

const rechecks = Stream.merge(Stream.drop(Stream.tick(RECHECK), 1), returns).pipe(
  Stream.filter(() => document.visibilityState === "visible"),
);

const checkDisk = ({ unitId, path }: OpenFileProps, { writes }: OpenFileModel) =>
  ReadFileOnDisk.make({ unitId, path }).pipe(
    Command.match({
      onSuccess: (disk) =>
        OpenFileMessage.CheckedDisk({ found: Conflict.Changed({ disk }), writes }),
      onFailure: ({ status }) =>
        OpenFileMessage.CheckedDisk({ found: status === 404 ? Conflict.Gone() : null, writes }),
    }),
  );

const readDraft = ({ person, unitId, path }: OpenFileProps) =>
  person === null
    ? null
    : ReadKeptDraft.make({ person, unitId, path }).pipe(
        Command.map((draft) => OpenFileMessage.RestoredDraft({ draft })),
      );

const keepDraft = ({ person, unitId, path }: OpenFileProps, model: OpenFileModel) =>
  KeepDraft.make({
    person: person ?? "",
    unitId,
    path,
    draft: model.base !== null && isUnsaved(model) ? { base: model.base, text: model.draft } : null,
  }).pipe(Command.asNoop);

const editedTo = (model: OpenFileModel, change: Partial<OpenFileModel>) => ({
  ...model,
  ...change,
});

const saved = (write: ReturnType<typeof WriteFile.make>, text: string) =>
  write.pipe(
    Command.match({
      onSuccess: ({ version }) => OpenFileMessage.SucceededSave({ text, version }),
      onFailure: (problem) => OpenFileMessage.FailedSave({ problem }),
    }),
  );

const ReplacementInput = fileInputRef("ReplacementFile");

/** Until someone chooses, a phone wraps long lines, which it shows a third of. */
const wrapOf = ({ wrap }: OpenFileModel, phone: boolean) => wrap ?? phone;

const keepWrap = (wrap: boolean) =>
  KeepChoice.make({ key: WRAP, value: wrap ? "on" : "off" }).pipe(Command.asNoop);

type H = Html.H<OpenFileMessage>;

const ReadOnlyBadge = (h: H) =>
  Badge(h, { variant: "secondary", className: "@max-md:px-1" }).children(
    Icon(h, "lock"),
    h.span.class("@max-md:sr-only").children("Read-only"),
  );

const NoticeButton = (h: H, label: string, onPress: OpenFileMessage) =>
  Button(h, { variant: "ghost", size: "sm", onPress, children: [label] });

const ConflictNotice = (h: H, { conflict, ...model }: OpenFileModel) => {
  if (conflict === null) return null;
  const { Changed, Gone, Unshown } = {
    Changed: "This file changed on disk. Compare before overwriting. Reload discards your edits.",
    Gone: "This file was deleted or moved.",
    Unshown: "This file changed on disk. Save your edits as a new file or copy the text.",
  };
  const saveAs = NoticeButton(h, "Save as…", OpenFileMessage.ToggledCopying({ open: true }));
  const box = h.div.key("conflict").class("m-2 shrink-0");
  if (conflict._tag === "Gone") {
    const unsaved = isUnsaved({ conflict, ...model });
    return box.children(
      InlineCallout(h, {
        tone: "warning",
        text: unsaved ? `${Gone} Save as a new file to restore it at this path.` : Gone,
        actions: [NoticeButton(h, "Close file", OpenFileMessage.ClickedClose())],
      }),
    );
  }
  return box.children(
    conflict.disk.content.kind === "text"
      ? InlineCallout(h, {
          tone: "warning",
          text: Changed,
          actions: [
            NoticeButton(h, "Compare", OpenFileMessage.ToggledCompare({ open: true })),
            saveAs,
            Button(h, {
              variant: "ghost",
              size: "sm",
              onPress: OpenFileMessage.ClickedReload(),
              children: ["Reload", h.span.class("phone:@max-sm:sr-only").children(" from disk")],
            }),
          ],
        })
      : InlineCallout(h, {
          tone: "warning",
          text: Unshown,
          actions: [
            NoticeButton(h, "Copy text", OpenFileMessage.ClickedCopyText()),
            saveAs,
            NoticeButton(h, "Download", OpenFileMessage.PickedAction({ action: "download" })),
          ],
        }),
  );
};

const SaveProblem = (h: H, { problem }: OpenFileModel) => {
  if (problem === null) return null;
  return h.div
    .key("problem")
    .class("m-2 phone:order-first")
    .children(
      ProblemBanner(h, {
        error: isDiskFull(problem)
          ? {
              ...problem,
              title: "Not saved: the volume is full",
              detail:
                "Your changes are still here. Free up space on the volume or raise its disk limit, then save again.",
            }
          : problem,
      }),
    );
};

const Loading = (h: H) =>
  h.div
    .key("loading")
    .class("grid flex-1 place-items-center p-6")
    .children(Spinner(h, "text-muted-foreground"));

const Hidden = (h: H, managed: boolean) =>
  managed
    ? EmptyState(h, {
        icon: "lock",
        title: "Managed by alloco",
        description:
          "You don't have permission to read this managed file. Ask your admin for access.",
      })
    : EmptyState(h, {
        icon: "lock",
        title: "File contents hidden",
        description: "Requires permission to read files.",
      });

const EditorDialogs = (h: H, model: OpenFileModel, { path }: OpenFileProps) => [
  CompareFileDialog(h, {
    open: model.comparing,
    path,
    disk: model.conflict?._tag === "Changed" ? textOf(model.conflict.disk) : "",
    mine: model.draft,
    onClose: OpenFileMessage.ToggledCompare({ open: false }),
  }),
  FileNameDialog(h, {
    key: "copy",
    props: {
      open: model.copying,
      title: "Save as new file",
      folder: parentOf(path),
      current: "",
      taken: [],
      submitLabel: "Save",
      pending: model.copyPending,
      problem: model.copyProblem,
    },
    onEmit: {
      Submitted: ({ name }) => OpenFileMessage.SubmittedCopy({ name }),
      Closed: () => OpenFileMessage.ToggledCopying({ open: false }),
    },
  }),
  ConfirmDialog(h, {
    key: "discard",
    props: {
      open: model.discarding,
      title: "Discard unsaved changes?",
      description: `Your changes to ${path} have not been saved.`,
      confirmLabel: "Discard changes",
      cancelLabel: "Keep editing",
      pending: false,
      problem: null,
    },
    onEmit: {
      Confirmed: () => OpenFileMessage.ConfirmedDiscard(),
      Closed: () => OpenFileMessage.ToggledDiscarding({ open: false }),
    },
  }),
];

const SizeNote = (h: H, size: number, large: boolean) =>
  h.span
    .key("size")
    .class("mr-2 hidden items-center gap-2 text-xs text-muted-foreground @sm:inline-flex")
    .children(
      DataSize(h, { key: "bytes", props: { bytes: size } }),
      large ? ReadOnlyBadge(h) : null,
    );

/** The keyboard is null on a desktop, whose foot does not make room for one. */
const TextPane = (
  h: H,
  model: OpenFileModel,
  props: OpenFileProps,
  keyboard: Parameters<typeof PhoneFoot>[3] | null,
) =>
  h.div
    .key("text")
    .class("@container flex min-h-0 flex-1 flex-col")
    .attr("data-slot", "file-editor")
    .on(
      "keydown",
      ({ key, ctrl, meta, alt, shift }) =>
        key.toLowerCase() === "s" && (ctrl || meta) && !alt && !shift
          ? OpenFileMessage.PressedSaveKeys()
          : undefined,
      { preventDefault: true },
    )
    .children(
      h.div.class("flex min-h-0 flex-1 flex-col phone:overflow-y-auto").children(
        ConflictNotice(h, model),
        model.find === null
          ? null
          : EditorFindBar(h, {
              find: model.find,
              matches: model.matches,
              readOnly: !props.write.allowed,
              onFind: (find) => OpenFileMessage.ChangedFind({ find }),
              onStep: (action) => OpenFileMessage.Stepped({ action, text: "" }),
              onClose: OpenFileMessage.ChangedFind({ find: null }),
            }),
        FileTextEditor(h, {
          key: "editor",
          props: {
            text: model.draft,
            filename: props.path,
            readOnly: !props.write.allowed,
            wrap: wrapOf(model, keyboard !== null),
            find: model.find,
            step: model.step,
          },
          onEmit: {
            Edited: ({ text: next }) => OpenFileMessage.EditedText({ text: next }),
            ChangedHistory: ({ undo, redo }) => OpenFileMessage.ChangedHistory({ undo, redo }),
            ChangedMatches: ({ matches }) => OpenFileMessage.ChangedMatches({ matches }),
            RequestedSave: () => OpenFileMessage.PressedSaveKeys(),
            RequestedFind: ({ search, replacing }) =>
              OpenFileMessage.RequestedFind({ search, replacing }),
          },
          fallback: (result) => LazyPending(h, result),
        }),
        SaveProblem(h, model),
      ),
      keyboard === null ? DeskFoot(h, model, props) : PhoneFoot(h, model, props, keyboard),
      EditorDialogs(h, model, props),
    );

const OpenFileNoDeps = Html.component({
  name: "OpenFile",
  props: OpenFileProps,
  model: OpenFileModel,
  message: OpenFileMessage,
  events: OpenFileEvents,
  slots: ["back"],
  reads: { viewport: Viewport },
  queries: {
    file: {
      query: ReadFile,
      args: ({ props, model }) =>
        !props.readable || model.base !== null || kindOf(model, props.path) !== "text"
          ? undefined
          : { unitId: props.unitId, path: props.path, round: model.writes },
      dropPrevious: true,
      onChange: (result) =>
        AsyncResult.isSuccess(result) && !result.waiting
          ? OpenFileMessage.LoadedFile({ read: result.value })
          : undefined,
    },
  },
}).make({
  init: ($) => {
    const start = $.set({
      size: $.props.size,
      binary: false,
      finds: 0,
      source: false,
      base: null,
      draft: "",
      saving: null,
      writes: 0,
      recheck: false,
      restarts: false,
      problem: null,
      conflict: null,
      comparing: false,
      discarding: false,
      copying: false,
      copyPending: false,
      copyProblem: null,
      history: { undo: false, redo: false },
      find: null,
      matches: null,
      step: null,
      wrap: null,
    });
    const read = readDraft($.props);
    return read === null ? start : start.run(read);
  },
  onPropsChange: (props, previous) => {
    if (props.uploaded !== null && props.uploaded.round !== previous.uploaded?.round)
      return OpenFileMessage.Uploaded({ size: props.uploaded.size });
    if (previous.size === null && props.size !== null)
      return OpenFileMessage.LearnedSize({ size: props.size });
    return previous.person === null && props.person !== null
      ? OpenFileMessage.LearnedPerson()
      : undefined;
  },
  update: {
    LearnedSize: ($, { size }) => ($.model.size === null ? $.evolve({ size }) : $.model),
    LearnedPerson: ($) => {
      const read = readDraft($.props);
      return read === null ? $.model : $.run(read);
    },
    LoadedFile: ($, { read }) =>
      $.model.base === null ? $.evolve({ base: read, draft: textOf(read) }) : $.model,
    RestoredDraft: ($, { draft }) => {
      const { base } = $.model;
      if (draft === null || isUnsaved($.model)) return $.model;
      if (base === null)
        return $.evolve({ base: draft.base, draft: draft.text }).run(checkDisk($.props, $.model));
      return base.version === draft.base.version
        ? $.evolve({ draft: draft.text })
        : $.evolve({
            base: draft.base,
            draft: draft.text,
            conflict: Conflict.Changed({ disk: base }),
          });
    },
    EditedText: ($, { text }) =>
      $.evolve({ draft: text }).run(keepDraft($.props, editedTo($.model, { draft: text }))),
    ClickedSave: ($) => {
      const write = $.props.write.allowed ? writeOf($.model, $.props.unitId, $.props.path) : null;
      return write === null
        ? $.model
        : $.evolve({ saving: $.model.draft, problem: null }).run(saved(write, $.model.draft));
    },
    PressedSaveKeys: ($) => {
      const write =
        $.props.write.allowed && $.model.conflict === null
          ? writeOf($.model, $.props.unitId, $.props.path)
          : null;
      return write === null
        ? $.model
        : $.evolve({ saving: $.model.draft, problem: null }).run(saved(write, $.model.draft));
    },
    SucceededSave: ($, { text, version }) => {
      const { base, recheck, restarts, size } = $.model;
      if (base?.content.kind !== "text") return $.model;
      const change = {
        saving: null,
        writes: $.model.writes + 1,
        recheck: false,
        restarts: false,
        conflict: null,
        size: sizeOf($.model, text) ?? size,
        base: { ...base, version, content: { ...base.content, text } },
      };
      const written = editedTo($.model, change);
      const settled = $.evolve(change)
        .run(keepDraft($.props, written))
        .send(ToastProvider, notice("success", `${nameOf($.props.path)} saved`));
      const next = recheck ? settled.run(checkDisk($.props, written)) : settled;
      return restarts
        ? next.run(
            RestartServer.make({ unitId: $.props.unitId }).pipe(
              Command.match({
                onSuccess: () => OpenFileMessage.FinishedRestart({ problem: null }),
                onFailure: (problem) => OpenFileMessage.FinishedRestart({ problem }),
              }),
            ),
          )
        : next;
    },
    FailedSave: ($, { problem }) => {
      const conflict = isConflict(problem);
      const settled = $.evolve({
        saving: null,
        recheck: false,
        restarts: false,
        ...(conflict ? {} : { problem }),
      });
      return conflict || $.model.recheck ? settled.run(checkDisk($.props, $.model)) : settled;
    },
    Rechecked: ($) =>
      $.model.base === null || $.model.saving !== null
        ? $.model
        : $.run(checkDisk($.props, $.model)),
    CheckedDisk: ($, { found, writes }) => {
      const { base, saving } = $.model;
      if (saving !== null) return $.evolve({ recheck: true });
      if (found === null || base === null) return $.model;
      if (writes !== $.model.writes) return $.run(checkDisk($.props, $.model));
      if (found._tag === "Gone") return $.evolve({ conflict: found, problem: null });
      if (found.disk.version === base.version) return $.evolve({ conflict: null });
      return isUnsaved($.model)
        ? $.evolve({ conflict: found, problem: null })
        : $.evolve({ base: found.disk, draft: textOf(found.disk), conflict: null });
    },
    ClickedReload: ($) => {
      const { conflict, saving } = $.model;
      if (saving !== null || conflict?._tag !== "Changed") return $.model;
      const change = {
        base: conflict.disk,
        draft: textOf(conflict.disk),
        conflict: null,
        problem: null,
        comparing: false,
      };
      return $.evolve(change).run(keepDraft($.props, editedTo($.model, change)));
    },
    ToggledCompare: ($, { open }) => $.evolve({ comparing: open }),
    ToggledCopying: ($, { open }) =>
      $.model.copyPending ? $.model : $.evolve({ copying: open, copyProblem: null }),
    SubmittedCopy: ($, { name }) => {
      const { base, draft, copyPending } = $.model;
      if (copyPending || base?.content.kind !== "text") return $.model;
      const { bom, eol } = base.content;
      const path = joinPath(parentOf($.props.path), name);
      return $.evolve({ copyPending: true, copyProblem: null }).run(
        WriteFile.make({ unitId: $.props.unitId, path, text: draft, bom, eol, version: null }).pipe(
          Command.match({
            onSuccess: () => OpenFileMessage.SucceededCopy({ path }),
            onFailure: (problem) => OpenFileMessage.FailedCopy({ problem }),
          }),
        ),
      );
    },
    SucceededCopy: ($, { path }) => {
      const change = {
        draft: $.model.base === null ? "" : textOf($.model.base),
        conflict: null,
        copying: false,
        copyPending: false,
      };
      return $.evolve(change)
        .run(keepDraft($.props, editedTo($.model, change)))
        .send(ToastProvider, notice("success", `${nameOf(path)} saved`))
        .emit(OpenFileEvents.Opened({ path }));
    },
    FailedCopy: ($, { problem }) => $.evolve({ copyPending: false, copyProblem: problem }),
    FinishedRestart: ($, { problem }) =>
      $.send(
        ToastProvider,
        problem === null
          ? notice("success", "The server is restarting")
          : failureNotice("Could not restart the server", problem),
      ),
    ChangedHistory: ($, { undo, redo }) => $.evolve({ history: { undo, redo } }),
    ChangedMatches: ($, { matches }) => $.evolve({ matches }),
    ChangedFind: ($, { find }) =>
      $.evolve({ find, matches: find === null ? null : $.model.matches }),
    RequestedFind: ($, { search, replacing }) =>
      $.evolve({
        find: (find) => ({
          ...(find ?? NO_FIND),
          ...(search === "" ? {} : { search }),
          ...(replacing ? { replacing } : {}),
        }),
      }),
    Stepped: ($, { action, text }) =>
      $.evolve({ step: (step) => ({ id: (step?.id ?? 0) + 1, action, text }) }),
    PickedAction: ($, { action }) => {
      const { unitId, path } = $.props;
      switch (action) {
        case "find":
          return kindOf($.model, path) === "large"
            ? $.evolve({ finds: (finds) => finds + 1 })
            : $.evolve({ find: (find) => find ?? NO_FIND });
        case "source":
          return isUnsaved($.model)
            ? $.model
            : $.evolve({ source: (source) => !source, base: null, draft: "" });
        case "download":
          return $.run(DownloadFiles.make({ unitId, paths: [path] }));
        case "replace":
          return $.run(openFileInput(ReplacementInput, OpenFileMessage.OpenedPicker()));
        case "copy":
          return $.evolve({ copying: true, copyProblem: null });
        case "discard":
          return $.evolve({ discarding: true });
        case "wrap":
          return $.run(keepWrap(!wrapOf($.model, $.reads.viewport.shell === "phone")));
        case "pin":
          return $.emit(OpenFileEvents.ToggledPin());
        case "tree":
          return $.emit(OpenFileEvents.AskedTree());
        case "keys":
          return $.emit(OpenFileEvents.AskedKeys());
        case "restart": {
          const write = $.props.restart.allowed ? writeOf($.model, unitId, path) : null;
          return write === null
            ? $.model
            : $.evolve({ saving: $.model.draft, restarts: true, problem: null }).run(
                saved(write, $.model.draft),
              );
        }
        default:
          return $.model;
      }
    },
    ToggledDiscarding: ($, { open }) => $.evolve({ discarding: open }),
    ConfirmedDiscard: ($) => {
      const { base, conflict, saving, step } = $.model;
      if (saving !== null || base === null) return $.evolve({ discarding: false });
      const disk = conflict?._tag === "Changed" ? conflict.disk : base;
      const change = {
        base: disk,
        draft: textOf(disk),
        conflict: conflict?._tag === "Gone" ? conflict : null,
        problem: null,
        discarding: false,
        step: { id: (step?.id ?? 0) + 1, action: "focus" as const, text: "" },
      };
      return $.evolve(change).run(keepDraft($.props, editedTo($.model, change)));
    },
    LeftUnsaved: ($) => {
      const { person, unitId, path } = $.props;
      return $.run(
        KeepDraft.make({ person: person ?? "", unitId, path, draft: null }).pipe(Command.asNoop),
      );
    },
    ClickedCopyText: ($) =>
      $.run(
        CopyText.make({ text: Redacted.make($.model.draft) }).pipe(
          Command.map((copied) => OpenFileMessage.CopiedText({ copied })),
        ),
      ),
    CopiedText: ($, { copied }) => $.send(ToastProvider, copiedNotice("Text", copied)),
    ChangedWrap: ($, { wrap }) => $.evolve({ wrap }),
    ClickedWrap: ($) => $.run(keepWrap(!wrapOf($.model, $.reads.viewport.shell === "phone"))),
    ClickedPin: ($) => $.emit(OpenFileEvents.ToggledPin()),
    ClickedClose: ($) => $.emit(OpenFileEvents.Closed()),
    OpenedPicker: ($) => $.model,
    PickedFiles: ($, { files }) =>
      files.length === 0
        ? $.model
        : $.emit(OpenFileEvents.PickedFiles({ files, as: nameOf($.props.path) })),
    Uploaded: ($, { size }) => {
      const written = editedTo($.model, { writes: $.model.writes + 1 });
      return isUnsaved(written) || written.saving !== null
        ? $.set(written).run(checkDisk($.props, written))
        : $.set({
            ...written,
            base: null,
            draft: "",
            conflict: null,
            problem: null,
            size,
            binary: false,
          });
    },
    FoundBinary: ($) => $.evolve({ binary: true }),
  },
  subscriptions: ({ model, props }) => [
    ...expecting([model.saving !== null, model.copyPending], (path) =>
      path === props.path ? model.saving !== null : path !== undefined && model.copyPending,
    ),
    followChoice(WRAP, (value) =>
      OpenFileMessage.ChangedWrap({ wrap: value === null ? null : value === "on" }),
    ),
    ...(model.base === null
      ? []
      : [
          Subscription.make(
            "rechecks",
            Stream.map(rechecks, () => OpenFileMessage.Rechecked()),
          ),
        ]),
  ],
  view: (h, model) => {
    const { shell, keyboard } = h.reads.viewport;
    const phone = shell === "phone";
    const { props } = h;
    const { path, unitId, up, artwork, readable, managed, write } = props;
    const visible = readable && !managed;
    const kind = visible ? kindOf(model, path) : "hidden";
    const unsaved = isUnsaved(model);
    const wrap = wrapOf(model, phone);
    const text = kind === "text" && model.base?.content.kind === "text";
    const entries = fileEntries(model, props, { phone, wrap });
    const menu = Menu(h, {
      key: "actions",
      props: {
        label: "More file actions",
        entries,
        ...(phone ? { round: true } : { ghost: true }),
      },
      onEmit: { Picked: ({ value }) => OpenFileMessage.PickedAction({ action: value }) },
    });
    const media = Media.of(path);
    const editable = () => {
      if (model.base === null)
        return AsyncResult.isFailure(h.queries.file)
          ? h.div
              .key("unread")
              .class("m-3")
              .children(ProblemBanner(h, { error: h.queries.file.cause }))
          : Loading(h);
      if (model.base.content.kind === "opaque")
        return DownloadInstead(h, {
          title: "Cannot edit in browser",
          reason: model.base.content.reason,
          onDownload: OpenFileMessage.PickedAction({ action: "download" }),
        });
      return TextPane(h, model, props, phone ? keyboard : null);
    };
    const content = () => {
      switch (kind) {
        case "hidden":
          return Hidden(h, managed);
        case "waiting":
          return Loading(h);
        case "large":
          return LargeFileViewer(h, {
            key: `large:${props.uploaded?.round ?? 0}:${model.size}`,
            props: {
              unitId,
              path,
              size: model.size ?? 0,
              wrap,
              canWrite: write.allowed,
              finds: model.finds,
            },
            onEmit: {
              AskedReplace: () => OpenFileMessage.PickedAction({ action: "replace" }),
              FoundBinary: () => OpenFileMessage.FoundBinary(),
            },
            fallback: (result) => LazyPending(h, result),
          });
        case "text":
          return editable();
        case "image":
        case "audio":
        case "video":
          return FileMediaPreview(h, {
            key: `media:${props.uploaded?.round ?? 0}`,
            props: { unitId, path, size: model.size, kind: media?.kind ?? kind },
          });
      }
    };
    return h.section
      .class("@container flex min-h-0 min-w-0 flex-1 flex-col")
      .attr("aria-label", path)
      .children(
        UnsavedGuard(h, {
          key: "guard",
          props: guardOf(model, path),
          onEmit: { Discarded: () => OpenFileMessage.LeftUnsaved() },
        }),
        kind === "large"
          ? HiddenFileInput(h, {
              of: ReplacementInput,
              label: `Replace ${nameOf(path)} with a file`,
              onPick: (files) => OpenFileMessage.PickedFiles({ files }),
            })
          : null,
        FileHeader(
          h,
          { path, phone, up, artwork },
          {
            unsaved,
            readOnly: kind === "large",
            back: [h.slots.back],
            onClose: OpenFileMessage.ClickedClose(),
            actions: [
              (kind === "text" || kind === "large") && model.size !== null
                ? SizeNote(h, model.size, kind === "large")
                : null,
              PinToggleButton(h, props.pinned, OpenFileMessage.ClickedPin()),
              text || (kind === "large" && !model.binary)
                ? WrapToggleButton(h, wrap, OpenFileMessage.ClickedWrap())
                : null,
              entries.length === 0 ? null : menu,
            ],
            phoneActions: [
              text
                ? PlainButton(h)
                    .key("find")
                    .class(ROUND)
                    .attrs({ "aria-label": "Find in file" })
                    .on("click", OpenFileMessage.PickedAction({ action: "find" }))
                    .children(Icon(h, "search"))
                : null,
              menu,
            ],
          },
        ),
        content(),
      );
  },
});

export const OpenFile = OpenFileNoDeps.pipe(Component.provide(Receipts.layer));
