import { Ids, Runtime } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { Gate } from "../account/shared/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ListVolumes } from "../api/sharedQueries.ts";
import { followChoice, KeepChoice } from "../browser/localChoices.ts";
import { Badge } from "../ui/Badge.ts";
import { Button, PlainButton, ROUND } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { DataSize } from "../ui/DataSize.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { Icon } from "../ui/Icons.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";
import { LazyPending } from "../ui/LazyPending.ts";
import { Menu, type MenuEntry } from "../ui/Menu.ts";
import { notice } from "../ui/notices.ts";
import { Viewport } from "../ui/Viewport.ts";
import {
  ChangeManagedFile,
  ListManagedFiles,
  PreviewManagedFile,
} from "../unit-sections/unitManagedFilesApi.ts";
import { CodedProblem } from "../unit-sections/unitSectionsApi.ts";
import { EditorFindBar, NO_FIND } from "./EditorFindBar.ts";
import { EditorAction, EditorFind, EditorMatches, EditorStep } from "./editorProtocol.ts";
import { FileHeader, PinToggleButton, WrapToggleButton } from "./fileHeader.ts";
import { ManagedFileDialog } from "./ManagedFileDialog.ts";
import { FileProps } from "./openFileProtocol.ts";
import { isShellScript } from "./shellScript.ts";

const FileTextEditor = Component.lazy("FileTextEditor", () =>
  import("./FileTextEditor.ts").then((module) => module.FileTextEditor),
);

const WRAP = "alloco_files_wrap";

const ManagedMessage = UiSchema.TaggedEnum({
  Asked: { asking: Schema.NullOr(Schema.Literals(["edit", "remove"])) },
  ToggledPreview: {},
  ConfirmedRemove: {},
  SucceededRemove: {},
  FailedRemove: { problem: CodedProblem },
  ChangedWrap: { wrap: Schema.NullOr(Schema.Boolean) },
  PickedAction: { action: Schema.String },
  ChangedFind: { find: Schema.NullOr(EditorFind) },
  RequestedFind: { search: Schema.String },
  ChangedMatches: { matches: EditorMatches },
  Stepped: { action: EditorAction },
  ClickedClose: {},
});

const ManagedEvents = UiSchema.TaggedEnum({ Closed: {}, ToggledPin: {}, AskedTree: {} });

const keepsOnDisk = "Alloco fills in this file's variables and";

const factsOf = (volume: Runtime.Volume | null | undefined) => {
  if (volume === null)
    return `${keepsOnDisk} mounts it read-only before each start. Volume backups never include it.`;
  const backups =
    volume === undefined
      ? ""
      : volume.includeManagedFiles
        ? " New volume backups include this file."
        : " New volume backups exclude this file.";
  return `${keepsOnDisk} overwrites the whole file before each start. Changes made on disk are lost.${backups}`;
};

const stopNotes = (
  { target, content }: Runtime.ManagedFile,
  volume: Runtime.Volume | null | undefined,
) => [
  `Alloco will stop writing ${target} and forget the contents saved here.`,
  ...(volume === null
    ? []
    : [
        `${volume === undefined ? "In a volume, the" : "The"} last version written stays as an ordinary file, with its variables filled in. Secret values in it are replaced with <REDACTED_BY_ALLOCO>. New volume backups will include it.`,
      ]),
  ...(volume !== null && volume !== undefined && isShellScript(target, content)
    ? ["To keep a value up to date, edit the script on disk to use $NAME instead of {{NAME}}."]
    : []),
  ...(volume !== null && volume !== undefined
    ? []
    : [
        `${volume === undefined ? "Outside volumes, the" : "The"} file disappears from the server at the next start.`,
      ]),
];

type H = Html.H<typeof ManagedMessage.Type>;

const phoneEntriesOf = (
  {
    file,
    write,
    pinned,
  }: {
    readonly file: Runtime.ManagedFile;
    readonly write: Gate;
    readonly pinned: boolean;
  },
  wrap: boolean,
): ReadonlyArray<MenuEntry> => {
  const text = !file.large;
  return [
    ...(text
      ? ([
          { value: "find", label: "Find in file", icon: "search" },
          { value: "wrap", label: "Wrap long lines", icon: "wrap", ticked: wrap },
        ] as const)
      : []),
    {
      value: "remove",
      label: "Stop managing this file…",
      icon: "trash",
      danger: true,
      separated: text,
      disabled: !write.allowed,
      ...(write.allowed || write.reason === null ? {} : { note: write.reason }),
    },
    {
      value: "pin",
      label: pinned ? "Unpin file" : "Pin file",
      icon: pinned ? "pinOff" : "pin",
      separated: true,
    },
    { value: "tree", label: "Show file tree", icon: "tree" },
  ];
};

const isShared = (volume: { readonly shareGroupGid: number | null } | null | undefined) =>
  volume !== null && volume !== undefined && volume.shareGroupGid !== null;

const AboutManaged = (h: H, volume: Parameters<typeof factsOf>[0]) =>
  InfoPopover(h, {
    key: "about",
    props: { align: "start" },
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({
            element: PlainButton(h).class(
              "touch-target flex h-7 items-center gap-1 rounded-md whitespace-nowrap focus-ring",
            ),
            openOnHover: true,
            delay: 350,
          })
          .children(
            Icon(h, "filePen", "mr-0.5 size-3.5 @max-sm:hidden"),
            h.span.children("Managed", h.span.class("@max-md:sr-only").children(" by alloco")),
            Icon(h, "chevronDown", "size-3 text-muted-foreground"),
          ),
        popover
          .portal(h.div)
          ?.children(
            popover
              .positioner(h.div.class(INFO_POSITIONER))
              .children(
                popover
                  .popup(h.div.class(INFO_POPUP.note))
                  .attr("aria-label", "Managed file details")
                  .children(factsOf(volume)),
              ),
          ) ?? null,
      ),
  });

const PreviewButton = (h: H, previewing: boolean, loading: boolean) =>
  Button(h, {
    variant: "ghost",
    size: "toolbar",
    className: "text-xs",
    loading: loading && !previewing,
    onPress: ManagedMessage.ToggledPreview(),
    children: [Icon(h, previewing ? "code" : "eye"), previewing ? "Template" : "Preview"],
  });

const PreviewState = (
  h: H,
  preview: { readonly containsSecret: boolean } | null,
  read: AsyncResult.AsyncResult<unknown, unknown> | null,
) => [
  preview === null
    ? null
    : h.p
        .key("previewed")
        .class("border-b px-3 py-2 text-xs text-muted-foreground")
        .attr("role", "status")
        .children(
          `Preview uses values from when you opened it.${preview.containsSecret ? " Secrets are hidden." : ""}`,
        ),
  read !== null && AsyncResult.isFailure(read)
    ? h.div
        .key("problem")
        .class("m-2")
        .children(ProblemBanner(h, { error: read.cause }))
    : null,
];

export const ManagedFileView = Html.component({
  name: "ManagedFileView",
  props: Schema.Struct({
    ...FileProps,
    projectId: Ids.ProjectId,
    file: Runtime.ManagedFile,
    /** `null` for a file outside every volume. */
    volumeId: Schema.NullOr(Ids.VolumeId),
    write: Gate,
  }),
  model: Schema.Struct({
    asking: Schema.NullOr(Schema.Literals(["edit", "remove"])),
    edits: Schema.Finite,
    previewing: Schema.Boolean,
    removing: Schema.Boolean,
    problem: Schema.NullOr(CodedProblem),
    wrap: Schema.NullOr(Schema.Boolean),
    find: Schema.NullOr(EditorFind),
    matches: Schema.NullOr(EditorMatches),
    step: Schema.NullOr(EditorStep),
  }),
  message: ManagedMessage,
  events: ManagedEvents,
  slots: ["back"],
  reads: { viewport: Viewport },
  queries: {
    volumes: {
      query: ListVolumes,
      args: ({ props }) =>
        props.volumeId === null ? undefined : { params: { projectId: props.projectId } },
    },
    files: {
      query: ListManagedFiles,
      args: ({ props }) => ({ params: { unitId: props.unitId } }),
    },
    preview: {
      query: PreviewManagedFile,
      args: ({ props, model }) =>
        model.previewing
          ? { params: { unitId: props.unitId }, payload: { content: props.file.content } }
          : undefined,
    },
  },
}).make({
  init: () => ({
    asking: null,
    edits: 0,
    previewing: false,
    removing: false,
    problem: null,
    wrap: null,
    find: null,
    matches: null,
    step: null,
  }),
  update: {
    Asked: ($, { asking }) =>
      $.evolve({
        asking,
        problem: null,
        edits: (edits) => (asking === "edit" ? edits + 1 : edits),
      }),
    ToggledPreview: ($) => $.evolve({ previewing: (previewing) => !previewing }),
    ConfirmedRemove: ($) => {
      const { unitId, file } = $.props;
      return $.model.removing
        ? $.model
        : $.evolve({ removing: true, problem: null }).run(
            ChangeManagedFile.make({
              unitId,
              target: file.target,
              change: { op: "remove", fileId: file.id, revision: file.revision },
            }).pipe(
              Command.match({
                onSuccess: () => ManagedMessage.SucceededRemove(),
                onFailure: (problem) => ManagedMessage.FailedRemove({ problem }),
              }),
            ),
          );
    },
    SucceededRemove: ($) =>
      $.evolve({ removing: false, asking: null })
        .send(ToastProvider, notice("success", `Stopped managing ${$.props.file.target}`))
        .emit(ManagedEvents.Closed()),
    FailedRemove: ($, { problem }) => $.evolve({ removing: false, problem }),
    ChangedWrap: ($, { wrap }) => $.evolve({ wrap }),
    PickedAction: ($, { action }) => {
      switch (action) {
        case "find":
          return $.evolve({ find: (find) => find ?? NO_FIND });
        case "wrap": {
          const wrap = $.model.wrap ?? $.reads.viewport.shell === "phone";
          return $.run(
            KeepChoice.make({ key: WRAP, value: wrap ? "off" : "on" }).pipe(Command.asNoop),
          );
        }
        case "pin":
          return $.emit(ManagedEvents.ToggledPin());
        case "tree":
          return $.emit(ManagedEvents.AskedTree());
        case "remove":
          return $.evolve({ asking: "remove", problem: null });
        default:
          return $.model;
      }
    },
    ChangedFind: ($, { find }) => $.evolve({ find, matches: null }),
    RequestedFind: ($, { search }) =>
      $.evolve({
        find: (find) => ({ ...(find ?? NO_FIND), ...(search === "" ? {} : { search }) }),
      }),
    ChangedMatches: ($, { matches }) => $.evolve({ matches }),
    Stepped: ($, { action }) =>
      $.evolve({ step: (step) => ({ id: (step?.id ?? 0) + 1, action, text: "" }) }),
    ClickedClose: ($) => $.emit(ManagedEvents.Closed()),
  },
  subscriptions: () => [
    followChoice(WRAP, (value) =>
      ManagedMessage.ChangedWrap({ wrap: value === null ? null : value === "on" }),
    ),
  ],
  view: (h, model) => {
    const { file, unitId, projectId, volumeId, write, pinned, up, artwork } = h.props;
    const { target } = file;
    const phone = h.reads.viewport.shell === "phone";
    const wrap = model.wrap ?? phone;
    const volumes = retainedQueryValue(h.queries.volumes)?.volumes;
    const volume = volumeId === null ? null : volumes?.find(({ id }) => id === volumeId);
    const preview = model.previewing ? retainedQueryValue(h.queries.preview) : null;
    const text = !file.large;
    const menu = (entries: ReadonlyArray<MenuEntry>) =>
      Menu(h, {
        key: "actions",
        props: {
          label: "More file actions",
          entries,
          ...(phone ? { round: true } : { ghost: true }),
        },
        onEmit: { Picked: ({ value }) => ManagedMessage.PickedAction({ action: value }) },
        slots: { trigger: null, footer: null },
      });
    const edit = ManagedMessage.Asked({ asking: "edit" });
    return h.section
      .class("@container flex min-h-0 min-w-0 flex-1 flex-col")
      .attr("aria-label", target)
      .children(
        FileHeader(
          h,
          { path: target, phone, up, artwork },
          {
            back: [h.slots.back],
            onClose: ManagedMessage.ClickedClose(),
            actions: [
              PinToggleButton(h, pinned, ManagedMessage.PickedAction({ action: "pin" })),
              text
                ? WrapToggleButton(h, wrap, ManagedMessage.PickedAction({ action: "wrap" }))
                : null,
              text ? menu([{ value: "find", label: "Find in file", icon: "search" }]) : null,
              GatedButton(h, {
                key: "edit",
                props: {
                  gate: write,
                  size: "toolbar",
                  variant: "ghost",
                  icon: "edit",
                  label: "Edit",
                  name: "Edit",
                  className: "@max-xs:w-8 @max-xs:px-0",
                  labelClass: "@max-xs:hidden",
                },
                onEmit: { Pressed: () => edit },
              }),
              GatedButton(h, {
                key: "remove",
                props: {
                  gate: write,
                  size: "toolbar-icon",
                  variant: "ghost",
                  icon: "trash",
                  compact: true,
                  label: "Stop managing this file",
                },
                onEmit: { Pressed: () => ManagedMessage.Asked({ asking: "remove" }) },
              }),
            ],
            phoneActions: [
              PlainButton(h)
                .key("edit")
                .class(ROUND)
                .attrs({ "aria-label": "Edit" })
                .disabled(!write.allowed)
                .on("click", edit)
                .children(Icon(h, "edit")),
              menu(phoneEntriesOf(h.props, wrap)),
            ],
          },
        ),
        h.div
          .key("facts")
          .class("shrink-0 text-xs")
          .children(
            h.div
              .class(
                "flex h-9 items-center gap-1 border-b px-2 text-2xs @xs:gap-1.5 @xs:px-3 @xs:text-xs @sm:gap-2 pointer-coarse:h-11",
              )
              .children(
                AboutManaged(h, volume),
                text
                  ? PreviewButton(
                      h,
                      preview !== null,
                      model.previewing && h.queries.preview.waiting,
                    )
                  : null,
                file.executable
                  ? Badge(h, { variant: "outline", className: "@max-xs:text-2xs" }).children(
                      "Executable",
                    )
                  : null,
                h.span
                  .class("ml-auto text-muted-foreground")
                  .children(DataSize(h, { key: "size", props: { bytes: file.bytes } })),
              ),
            isShared(volume)
              ? h.p
                  .class("border-b px-3 py-2 text-muted-foreground")
                  .children(
                    "Other servers sharing this volume can read this file, including any secrets.",
                  )
              : null,
          ),
        ...PreviewState(h, preview, model.previewing ? h.queries.preview : null),
        model.find === null || !text
          ? null
          : EditorFindBar(h, {
              find: model.find,
              matches: model.matches,
              readOnly: true,
              onFind: (find) => ManagedMessage.ChangedFind({ find }),
              onStep: (action) => ManagedMessage.Stepped({ action }),
              onClose: ManagedMessage.ChangedFind({ find: null }),
            }),
        text
          ? FileTextEditor(h, {
              key: preview === null ? "template" : "preview",
              props: {
                text: preview?.content ?? file.content,
                filename: target,
                templated: preview === null,
                readOnly: true,
                wrap,
                find: model.find,
                step: model.step,
              },
              onEmit: {
                Edited: () => undefined,
                ChangedHistory: () => undefined,
                ChangedMatches: ({ matches }) => ManagedMessage.ChangedMatches({ matches }),
                RequestedSave: () => undefined,
                RequestedFind: ({ search }) => ManagedMessage.RequestedFind({ search }),
              },
              fallback: (result) => LazyPending(h, result),
            })
          : h.p
              .key("large")
              .class("px-4 py-6 text-sm text-muted-foreground")
              .children("This file is too large to preview. Use Edit to replace its contents."),
        ManagedFileDialog(h, {
          key: `edit:${model.edits}`,
          props: {
            open: model.asking === "edit",
            unitId,
            projectId,
            folder: null,
            file,
            files: retainedQueryValue(h.queries.files)?.files ?? [file],
          },
          onEmit: { Closed: () => ManagedMessage.Asked({ asking: null }) },
        }),
        ConfirmDialog(h, {
          key: "remove",
          props: {
            open: model.asking === "remove",
            title: "Stop managing this file?",
            notes: stopNotes(file, volume),
            confirmLabel: "Stop managing",
            pending: model.removing,
            problem: model.problem,
          },
          onEmit: {
            Confirmed: () => ManagedMessage.ConfirmedRemove(),
            Closed: () => ManagedMessage.Asked({ asking: null }),
          },
        }),
      );
  },
});
