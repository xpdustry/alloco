import type { Files, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { AsyncResult } from "effect/reactivity";
import * as Redacted from "effect/Redacted";
import { Command, type Query, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import type { Gate } from "../account/shared/accessGates.ts";
import { Button, buttonLook, PlainButton } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { PaneBar } from "../ui/Card.ts";
import { cn } from "../ui/cn.ts";
import { copiedNotice, CopyText, CopyValue } from "../ui/CopyValue.ts";
import { EmptyState } from "../ui/EmptyState.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { fileInputRef, HiddenFileInput, openFileInput } from "../ui/HiddenFileInput.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { Menu, type MenuEntry } from "../ui/Menu.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { Viewport } from "../ui/Viewport.ts";
import {
  CompressFiles,
  CreateItem,
  DeleteFiles,
  ExtractArchive,
  isCancelled,
  MoveFiles,
  RefreshFolder,
} from "./fileCommands.ts";
import { DownloadFiles } from "./fileDownloads.ts";
import { FileMark } from "./FileGlyph.ts";
import { nextSort, sortEntries, toggleSelected } from "./fileListing.ts";
import { crumbsOf, joinPath, mountAt, nameOf } from "./filePaths.ts";
import type { FileProblem } from "./fileProblem.ts";
import { ListFiles } from "./filesApi.ts";
import { FolderDialogs, itemOf } from "./folderDialogs.ts";
import {
  FolderAsking,
  FolderEvents,
  FolderMessage,
  FolderModel,
  FolderProps,
  lookOf,
} from "./folderProtocol.ts";
import {
  DotToggle,
  FolderFooter,
  FolderTable,
  SelectionBar,
  SortBar,
  sortFor,
} from "./folderTable.ts";
import { hides } from "./treeRows.ts";

type Entry = Files.FileEntry;
type Element = Html.H<FolderMessage>;

const UploadInput = fileInputRef("FolderUpload");

/** The selection bar leaves with the selection, so the keyboard goes back into the list. */
export const FocusList = Command.make("FocusList", {}, () =>
  Effect.sync(() => {
    const boxes = document.querySelectorAll<HTMLElement>(
      '[data-slot="folder-rows"] input[type="checkbox"]',
    );
    const list = boxes[0]?.closest(".overflow-y-auto");
    const head = list?.querySelector("thead")?.getBoundingClientRect().bottom ?? 0;
    const top = Math.max(list?.getBoundingClientRect().top ?? 0, head);
    [...boxes]
      .find((box) => box.getBoundingClientRect().top >= top)
      ?.focus({ preventScroll: true });
  }),
);

const rowsOf = (listing: Files.FileListing, model: FolderModel, props: FolderProps) => {
  const kept = [...props.mounts.map(({ target }) => target), ...props.kept];
  const plain = listing.entries.filter(({ name }) => !hides(joinPath(props.folder, name), kept));
  return {
    rows: sortEntries(props.dotted ? listing.entries : plain, lookOf(model, props.folder).sort),
    dotCount: listing.entries.length - plain.length,
  };
};

const NESTED = "@max-md:w-8 @max-md:px-0";
const TOP = "@max-xs:w-8 @max-xs:px-0";

const FolderPath = <const B extends View.Children<FolderMessage>>(
  h: Element,
  props: FolderProps,
  phone: boolean,
  back: B,
) => {
  const { folder, mounts, over } = props;
  const root = mountAt(mounts, folder)?.target ?? folder;
  const steps = crumbsOf(root, folder);
  const current = steps.at(-1);
  const top = { name: root, path: root };
  const parent = steps.at(-2) ?? top;
  const parents = [top, ...steps.slice(0, -1)];
  const copy = CopyValue(h, {
    key: "folder-path",
    props: {
      text: folder,
      what: "Folder path",
      ...(phone && current !== undefined
        ? { path: "stacked" as const, look: "items-center" }
        : { shown: current?.name ?? root }),
    },
  });
  return h.nav
    .class(
      "flex min-w-0 flex-1 items-center gap-1 pr-1 phone:gap-0",
      phone && current !== undefined ? "" : "font-mono text-xs phone:pl-1",
    )
    .attr("aria-label", "Folder path")
    .children(
      phone ? null : back,
      phone || current === undefined
        ? null
        : [
            parents.length > 1
              ? Menu(h, {
                  key: "parents",
                  props: {
                    label: "Parent folders",
                    ghost: true,
                    align: "start",
                    entries: parents
                      .toReversed()
                      .map(({ name, path }) => ({ value: path, label: name, icon: "folder" })),
                  },
                  onEmit: { Picked: ({ value }) => FolderMessage.OpenedFolder({ path: value }) },
                  slots: { trigger: null, footer: null },
                })
              : null,
            PlainButton(h)
              .key("parent")
              .class(
                "touch-pad truncate rounded px-1 text-muted-foreground focus-ring hover:bg-muted hover:text-foreground data-over:bg-primary/15 data-over:text-foreground data-over:outline-2 data-over:outline-primary",
                parents.length > 1 ? "hidden max-w-1/3 @md:inline-block" : "max-w-1/3 shrink-0",
              )
              .attrs({
                "data-drop": parent.path,
                "data-over": over === parent.path ? "true" : undefined,
              })
              .on("click", FolderMessage.OpenedFolder({ path: parent.path }))
              .children(
                h.span.class("@max-md:sr-only").children(parent.name),
                Icon(h, "chevronLeft", "@md:hidden"),
              ),
            Icon(h, "chevronRight", "size-3 shrink-0 text-muted-foreground @max-md:hidden"),
          ],
      copy,
    );
};

const newEntries = (write: Gate, manage: Gate): ReadonlyArray<MenuEntry> => {
  const refused = ({ allowed, reason }: Gate) =>
    allowed ? {} : { disabled: true, ...(reason === null ? {} : { note: reason }) };
  return [
    { value: "file", label: "New file…", icon: "file", ...refused(write) },
    { value: "folder", label: "New folder…", icon: "folderPlus", ...refused(write) },
    {
      value: "managed",
      label: "New managed file…",
      icon: "filePen",
      separated: true,
      ...refused(manage),
    },
    { value: "keys", label: "Manage keys in a file…", icon: "key", ...refused(manage) },
  ];
};

const NewMenu = (h: Element, props: FolderProps, nested: boolean, phone: boolean) =>
  Menu(h, {
    key: "new",
    props: {
      label: "New",
      look: phone
        ? buttonLook({ variant: "ghost", size: "toolbar-icon" })
        : buttonLook({ size: "toolbar", className: nested ? NESTED : TOP }),
      attrs: { "data-compact-control": phone ? "toolbar-icon" : "toolbar" },
      entries: newEntries(props.write, props.manage),
    },
    onEmit: { Picked: ({ value }) => FolderMessage.PickedNew({ action: value }) },
    slots: {
      trigger: [
        Icon(h, "plus"),
        phone
          ? null
          : h.span
              .class(
                cn("inline-flex items-center gap-1", nested ? "@max-md:hidden" : "@max-xs:hidden"),
              )
              .children("New", Icon(h, "chevronDown", "size-3.5")),
      ],
      footer: null,
    },
  });

const change = (
  title: string,
  { closes, inline }: { readonly closes: boolean; readonly inline: boolean },
  done: string | null,
) =>
  Command.match({
    onSuccess: () => FolderMessage.SucceededChange({ done, closes }),
    onFailure: (problem: FileProblem) => FolderMessage.FailedChange({ title, problem, inline }),
  });

const askFor = (asking: FolderAsking, { folder }: FolderProps) => ({
  asking,
  asked: folder,
  open: true,
  problem: null,
});

const picksAfter = (
  listing: Query.Result<typeof ListFiles>,
  model: FolderModel,
  props: FolderProps,
  { name, extend }: { readonly name: string; readonly extend: boolean },
) => {
  if (!AsyncResult.isSuccess(listing)) return {};
  const order = rowsOf(listing.value, model, props).rows.map((entry) => entry.name);
  const anchor = extend ? model.anchor : null;
  return { selected: toggleSelected(model.selected, order, { name, anchor }), anchor: name };
};

const extract = (unitId: Ids.UnitId, folder: string, archive: string, replace: boolean) =>
  ExtractArchive.make({ unitId, archive: joinPath(folder, archive), into: folder, replace }).pipe(
    Command.match({
      onSuccess: () => FolderMessage.FinishedExtract({ archive, problem: null }),
      onFailure: (problem) => FolderMessage.FinishedExtract({ archive, problem }),
    }),
  );

type H = Html.H<FolderMessage>;

const Upload = (h: H, { write, busy }: FolderProps, nested: boolean, phone: boolean) =>
  h.span
    .key("upload")
    .class("contents")
    .children(
      GatedButton(h, {
        key: "pick",
        props: {
          label: "Upload",
          name: "Upload",
          icon: "upload",
          tip: "Upload, or drop files on any folder. For a full server archive, use Import archive on the volume.",
          compact: phone,
          variant: phone ? "ghost" : "outline",
          size: phone ? "toolbar-icon" : "toolbar",
          gate: write,
          disabled: busy,
          ...(phone
            ? {}
            : {
                className: nested ? NESTED : TOP,
                labelClass: nested ? "@max-md:hidden" : "@max-xs:hidden",
              }),
        },
        onEmit: { Pressed: () => FolderMessage.ClickedUpload() },
      }),
      HiddenFileInput(h, {
        of: UploadInput,
        label: "Files to upload",
        multiple: true,
        onPick: (files) => FolderMessage.PickedFiles({ files }),
      }),
    );

const Unread = (h: H, listing: AsyncResult.AsyncResult<unknown, unknown>) =>
  AsyncResult.isFailure(listing)
    ? h.div
        .key("unread")
        .class("p-3")
        .children(
          ProblemBanner(h, {
            error: listing.cause,
            retry: {
              onPress: FolderMessage.ClickedRefresh(),
              pending: listing.waiting,
              untracked: true,
            },
          }),
        )
    : h.div
        .key("loading")
        .class("grid flex-1 place-items-center py-16")
        .children(Spinner(h, "animate-grace-in text-muted-foreground opacity-0"));

const EmptyFolder = (h: H, dotted: boolean, dotCount: number) =>
  EmptyState(h, {
    icon: "folder",
    title: dotCount === 0 ? "This folder is empty" : "Only hidden items",
    className: "py-8",
    action: [dotCount === 0 ? null : DotToggle(h, dotted, dotCount)],
  });

const DropCover = (h: H, folder: string, moving: boolean) =>
  h.div
    .key("over")
    .class(
      "pointer-events-none absolute inset-0 z-20 flex items-end justify-center rounded-md border-2 border-dashed border-primary bg-primary/5 p-4",
    )
    .attr("aria-hidden", "true")
    .children(
      h.span
        .class(
          "max-w-full truncate rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground",
        )
        .children(`Drop to ${moving ? "move" : "upload"} to ${folder}`),
    );

export const FolderBrowser = Html.component({
  name: "FolderBrowser",
  props: FolderProps,
  model: FolderModel,
  message: FolderMessage,
  events: FolderEvents,
  slots: ["back"],
  reads: { viewport: Viewport },
  queries: {
    listing: {
      query: ListFiles,
      args: ({ props }) => ({
        params: { unitId: props.unitId },
        query: { path: props.folder },
      }),
      onChange: (result) => (AsyncResult.isSuccess(result) ? FolderMessage.Relisted() : undefined),
    },
  },
}).make({
  init: () => ({
    looks: {},
    selected: [],
    anchor: null,
    extracting: [],
    asking: null,
    asked: "/",
    open: false,
    pending: false,
    problem: null,
  }),
  onPropsChange: (props, previous) =>
    props.folder === previous.folder ? undefined : FolderMessage.ChangedFolder(),
  update: {
    ChangedFolder: ($) => $.evolve({ selected: [], anchor: null }),
    Relisted: ($) => {
      const { listing } = $.queries;
      if (!AsyncResult.isSuccess(listing)) return $;
      const listed = new Set(rowsOf(listing.value, $.model, $.props).rows.map(({ name }) => name));
      const { selected, anchor } = $.model;
      return $.evolve({
        selected: selected.filter((name) => listed.has(name)),
        anchor: anchor !== null && listed.has(anchor) ? anchor : null,
      });
    },
    OpenedFolder: ($, { path }) => $.emit(FolderEvents.OpenedFolder({ path })),
    ClickedEntry: ($, { entry, extend, picks }) => {
      if (picks)
        return $.evolve(
          picksAfter($.queries.listing, $.model, $.props, { name: entry.name, extend }),
        );
      const path = joinPath($.props.folder, entry.name);
      return $.emit(
        entry.type === "directory"
          ? FolderEvents.OpenedFolder({ path })
          : FolderEvents.OpenedFile({ path }),
      );
    },
    PressedText: ($) => $.model,
    ToggledEntry: ($, pick) => $.evolve(picksAfter($.queries.listing, $.model, $.props, pick)),
    ClearedSelection: ($) =>
      $.evolve({ selected: [], anchor: null }).run(FocusList.make().pipe(Command.asNoop)),
    SelectedAll: ($) => {
      const { listing } = $.queries;
      if (!AsyncResult.isSuccess(listing)) return $.model;
      const names = rowsOf(listing.value, $.model, $.props).rows.map(({ name }) => name);
      return $.evolve({ selected: names, anchor: null });
    },
    ClickedSort: ($, { by }) => {
      const { folder } = $.props;
      const look = lookOf($.model, folder);
      return $.evolve({
        looks: { ...$.model.looks, [folder]: { ...look, sort: nextSort(look.sort, by) } },
      });
    },
    PickedOrder: ($, { value }) => {
      const { folder } = $.props;
      const look = lookOf($.model, folder);
      return $.evolve({
        looks: { ...$.model.looks, [folder]: { ...look, sort: sortFor(value) } },
      });
    },
    ToggledDotted: ($) => $.emit(FolderEvents.ToggledDotted()),
    ToggledModes: ($) => {
      const { folder } = $.props;
      const look = lookOf($.model, folder);
      return $.evolve({
        looks: { ...$.model.looks, [folder]: { ...look, modes: !look.modes } },
      });
    },
    ClickedRefresh: ($) =>
      $.run(
        RefreshFolder.make({ unitId: $.props.unitId, path: $.props.folder }).pipe(Command.asNoop),
      ),
    PickedNew: ($, { action }) =>
      action === "file" || action === "folder"
        ? $.evolve(askFor(FolderAsking.Create({ kind: action }), $.props))
        : $.emit(FolderEvents.PickedManaged({ action })),
    PickedEntryAction: ($, { action, entry }) => {
      const { unitId, folder } = $.props;
      const path = joinPath(folder, entry.name);
      const ask = (asking: FolderAsking) => $.evolve(askFor(asking, $.props));
      switch (action) {
        case "download":
          return $.run(DownloadFiles.make({ unitId, paths: [path] }));
        case "copy":
          return $.run(
            CopyText.make({ text: Redacted.make(path) }).pipe(
              Command.map((copied) => FolderMessage.CopiedPath({ copied })),
            ),
          );
        case "extract":
          return $.model.extracting.includes(path)
            ? $.model
            : $.evolve({ asked: folder, extracting: (paths) => [...paths, path] }).run(
                extract(unitId, folder, entry.name, false),
              );
        case "compress":
          return ask(FolderAsking.Compress({ entries: [entry] }));
        case "rename":
          return ask(FolderAsking.Rename({ entry }));
        case "move":
          return ask(FolderAsking.Move({ entries: [entry] }));
        case "delete":
          return ask(FolderAsking.Delete({ entries: [entry] }));
        default:
          return $.model;
      }
    },
    Asked: ($, { asking }) => $.evolve(askFor(asking, $.props)),
    ClosedDialog: ($) => ($.model.pending ? $.model : $.evolve({ open: false })),
    ClickedDownload: ($, { entries }) =>
      $.run(
        DownloadFiles.make({
          unitId: $.props.unitId,
          paths: entries.map(({ name }) => joinPath($.props.folder, name)),
        }),
      ),
    SubmittedName: ($, { name }) => {
      const { asking, pending, asked } = $.model;
      const { unitId } = $.props;
      if (pending || asking === null) return $.model;
      const path = joinPath(asked, name);
      const next = $.evolve({ pending: true, problem: null });
      const inline = { closes: true, inline: true };
      if (asking._tag === "Create") {
        const create = CreateItem.make({ unitId, path, kind: asking.kind });
        const refused = `Could not create ${name}`;
        return asking.kind === "folder"
          ? next.run(create.pipe(change(refused, inline, null)))
          : next.run(
              create.pipe(
                Command.match({
                  onSuccess: () => FolderMessage.Created({ path }),
                  onFailure: (problem) =>
                    FolderMessage.FailedChange({ title: refused, problem, inline: true }),
                }),
              ),
            );
      }
      if (asking._tag !== "Rename") return $.model;
      const moves = [{ from: joinPath(asked, asking.entry.name), to: path }];
      return next.run(
        MoveFiles.make({ unitId, moves }).pipe(
          change(`Could not rename ${asking.entry.name}`, inline, null),
        ),
      );
    },
    Created: ($, { path }) =>
      $.evolve({ open: false, pending: false }).emit(FolderEvents.OpenedFile({ path })),
    ConfirmedDelete: ($) => {
      const { asking, pending, asked } = $.model;
      if (pending || asking?._tag !== "Delete") return $.model;
      const { entries } = asking;
      return $.evolve({ pending: true, problem: null }).run(
        DeleteFiles.make({ unitId: $.props.unitId, folder: asked, entries }).pipe(
          change(
            `Could not delete ${itemOf(entries)}`,
            { closes: true, inline: true },
            entries.length === 1 ? null : `Deleted ${itemOf(entries)}`,
          ),
        ),
      );
    },
    ConfirmedReplace: ($) => {
      const { asking, asked } = $.model;
      if (asking?._tag !== "Replace") return $.model;
      const path = joinPath(asked, asking.archive);
      return $.evolve({ open: false, extracting: (paths) => [...paths, path] }).run(
        extract($.props.unitId, asked, asking.archive, true),
      );
    },
    SubmittedArchive: ($, { archive, replace }) => {
      const { asking, asked } = $.model;
      if (asking?._tag !== "Compress") return $.model;
      const name = nameOf(archive);
      return $.evolve({ open: false }).run(
        CompressFiles.make({
          unitId: $.props.unitId,
          sources: asking.entries.map((entry) => joinPath(asked, entry.name)),
          archive,
          replace,
        }).pipe(
          Command.match({
            onSuccess: (late) =>
              FolderMessage.SucceededChange({
                done: late ? `${name} was already created` : `Created ${name}`,
                closes: false,
              }),
            onFailure: (problem) =>
              FolderMessage.FailedChange({
                title: isCancelled(problem) ? `Cancelled ${name}` : `Could not create ${name}`,
                problem,
                inline: false,
              }),
          }),
        ),
      );
    },
    PickedMoves: ($, { moves }) =>
      $.evolve({ open: false, selected: [], anchor: null }).emit(
        FolderEvents.PickedMoves({ moves }),
      ),
    SucceededChange: ($, { done, closes }) => {
      const next = $.evolve(
        closes ? { open: false, pending: false, selected: [], anchor: null } : {},
      );
      return done === null ? next : next.send(ToastProvider, notice("success", done));
    },
    FailedChange: ($, { title, problem, inline }) => {
      if (isCancelled(problem))
        return $.send(ToastProvider, notice("info", title, "Nothing was created."));
      return inline
        ? $.evolve({ pending: false, problem })
        : $.send(ToastProvider, failureNotice(title, problem));
    },
    FinishedExtract: ($, { archive, problem }) => {
      const path = joinPath($.model.asked, archive);
      const extracting = $.model.extracting.filter((each) => each !== path);
      if (problem === null)
        return $.evolve({ extracting }).send(ToastProvider, notice("success", "Archive extracted"));
      return problem.code === "already_exists"
        ? $.evolve({
            extracting,
            asking: FolderAsking.Replace({ archive, count: problem.entries ?? 1 }),
            open: true,
          })
        : $.evolve({ extracting }).send(
            ToastProvider,
            failureNotice(`Could not extract ${archive}`, problem),
          );
    },
    PickedFiles: ($, { files }) =>
      $.emit(FolderEvents.PickedFiles({ folder: $.props.folder, files })),
    ClickedUpload: ($) => $.run(openFileInput(UploadInput, FolderMessage.OpenedPicker())),
    OpenedPicker: ($) => $.model,
    CopiedPath: ($, { copied }) => $.send(ToastProvider, copiedNotice("Path", copied)),
  },
  view: (h, model) => {
    const { folder, mounts, write, dotted, over, dragged } = h.props;
    const { listing } = h.queries;
    const phone = h.reads.viewport.shell === "phone";
    const shown = AsyncResult.isSuccess(listing) ? listing.value : null;
    const current = shown?.path === folder ? shown : null;
    const view = current === null ? null : rowsOf(current, model, h.props);
    const names = new Set(model.selected);
    const picked: ReadonlyArray<Entry> =
      view === null ? [] : view.rows.filter(({ name }) => names.has(name));
    const { sort, modes } = lookOf(model, folder);
    const nested = mountAt(mounts, folder)?.target !== folder;
    return h.section
      .class("@container relative flex min-h-0 min-w-0 flex-1 flex-col")
      .attrs({ "aria-label": folder, "data-drop": folder })
      .children(
        PaneBar(h, "gap-1 phone:gap-0")
          .key("bar")
          .children(
            FolderPath(h, h.props, phone, [h.slots.back]),
            Button(h, {
              variant: "ghost",
              size: "toolbar-icon",
              label: "Refresh",
              onPress: FolderMessage.ClickedRefresh(),
              children: [
                FileMark(
                  h,
                  "refresh",
                  listing.waiting ? "animate-spin motion-reduce:animate-none" : "",
                ),
              ],
            }),
            NewMenu(h, h.props, nested, phone),
            Upload(h, h.props, nested, phone),
            phone ? h.slots.back : null,
          ),
        view === null || current === null
          ? Unread(h, listing)
          : h.div
              .key(`list:${folder}`)
              .class("relative flex min-h-0 flex-1 flex-col")
              .children(
                picked.length === 0 ? null : SelectionBar(h, picked, view.rows.length, write),
                view.rows.length === 0 ? null : SortBar(h, sort, picked.length > 0),
                h.div
                  .key("rows")
                  .class("min-h-0 flex-1 overflow-y-auto overscroll-contain")
                  .children(
                    view.rows.length === 0
                      ? EmptyFolder(h, dotted, view.dotCount)
                      : FolderTable(h, {
                          folder,
                          rows: view.rows,
                          selected: new Set(picked.map(({ name }) => name)),
                          sort,
                          modes,
                          write,
                          extracting: model.extracting,
                          dragged,
                          over,
                          landed: h.props.landed,
                        }),
                    current.truncated
                      ? h.p
                          .key("truncated")
                          .class("border-t border-border px-4 py-2 text-xs text-muted-foreground")
                          .children(
                            `Only the first ${current.entries.length.toLocaleString("en")} items are listed.`,
                          )
                      : null,
                  ),
              ),
        view === null || view.rows.length === 0
          ? null
          : FolderFooter(h, {
              count: view.rows.length,
              dotted,
              dotCount: view.dotCount,
              modes,
            }),
        over === folder ? DropCover(h, folder, dragged.length > 0) : null,
        FolderDialogs(
          h,
          model,
          shown !== null && shown.path === model.asked ? shown : null,
          h.props,
        ),
      );
  },
});
