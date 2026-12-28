import { Files, Ids, type Runtime } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetVolumeUsage } from "../api/sharedQueries.ts";
import { jsonText } from "../browser/jsonText.ts";
import { PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { FileName } from "../ui/FileName.ts";
import { plural } from "../ui/format.ts";
import { Icon } from "../ui/Icons.ts";
import { sentenceOf } from "../ui/problem.ts";
import { RefreshFolder } from "./fileCommands.ts";
import { FileFilter, Notable, pathsOf } from "./fileFilters.ts";
import { FileGlyph, FolderGlyph } from "./FileGlyph.ts";
import { fileProblemOf } from "./fileProblem.ts";
import { ListFiles } from "./filesApi.ts";
import {
  dottedView,
  foldersIn,
  isBelowRow,
  isInside,
  keepOf,
  type Listing,
  matchingRows,
  moveFor,
  type Row,
  rowsOf,
} from "./treeRows.ts";
import { VolumeLabel } from "./VolumeLabel.ts";

const RowRef = Schema.Struct({
  path: Schema.String,
  folder: Schema.Boolean,
  size: Schema.Finite,
  hidden: Schema.Boolean,
});

const FileTreeMessage = UiSchema.TaggedEnum({
  ClickedRow: { row: RowRef },
  ClickedFailed: { path: Schema.String, folder: Schema.String },
  ClickedChevron: { path: Schema.String },
  ClickedHidden: {},
  PressedKey: { key: Schema.String },
});
type FileTreeMessage = typeof FileTreeMessage.Type;

const FileTreeEvents = UiSchema.TaggedEnum({
  Toggled: { path: Schema.String, unfold: Schema.Boolean },
  Picked: { row: RowRef, unfold: Schema.Boolean },
  ShowedHidden: {},
});

const FileTreeProps = Schema.Struct({
  unitId: Ids.UnitId,
  mounts: Files.FileRoots.fields.mounts,
  open: Schema.Array(Schema.String),
  selected: Schema.NullOr(Schema.String),
  needle: Schema.String,
  filter: FileFilter,
  dotted: Schema.Boolean,
  notables: Schema.Array(Notable),
  readsUsage: Schema.Boolean,
  draggable: Schema.Boolean,
  dragged: Schema.Array(Schema.String),
  over: Schema.NullOr(Schema.String),
  landed: Schema.Array(Schema.String),
});
type FileTreeProps = typeof FileTreeProps.Type;

const FocusRow = Command.make("FocusRow", { args: { path: Schema.String } }, ({ path }) =>
  Effect.sync(() =>
    document
      .querySelector<HTMLElement>(`[role="treeitem"][data-path="${CSS.escape(path)}"]`)
      ?.focus(),
  ),
);

type Listings = ReadonlyArray<{
  readonly args: { readonly query: { readonly path: string } };
  readonly result: AsyncResult.AsyncResult<Files.FileListing, unknown>;
}>;

const listingOf = (result: AsyncResult.AsyncResult<Files.FileListing, unknown>): Listing => {
  if (AsyncResult.isSuccess(result))
    return {
      state: "listed",
      children: result.value.entries.map(({ name, type, size, managed }) => ({
        name,
        folder: type === "directory",
        bytes: size,
        link: type === "symlink",
        hidden: managed === "hidden",
      })),
    };
  if (!AsyncResult.isFailure(result)) return { state: "loading" };
  const problem = fileProblemOf(result.cause);
  return { state: "failed", reason: sentenceOf(problem) };
};

const keptPathsOf = ({ filter, mounts, notables }: FileTreeProps) =>
  filter === "all"
    ? null
    : keepOf(
        mounts.map(({ target }) => target),
        pathsOf(notables, filter),
      );

const openPathsOf = (props: FileTreeProps) => {
  const kept = keptPathsOf(props);
  return new Set(kept === null ? props.open : [...props.open, ...foldersIn(kept)]);
};

const treeOf = (props: FileTreeProps, listings: Listings) => {
  const roots = props.mounts.map(({ target }) => target);
  const open = openPathsOf(props);
  const view = dottedView(
    { extra: pathsOf(props.notables, "all"), keep: keptPathsOf(props) },
    props.dotted,
    props.needle,
  );
  const read = new Map(listings.map(({ args, result }) => [args.query.path, result]));
  const listed = new Map([...read].map(([path, result]) => [path, listingOf(result)]));
  return {
    open,
    waiting: new Set([...read].filter(([, { waiting }]) => waiting).map(([path]) => path)),
    loading: new Set(
      [...listed].filter(([, { state }]) => state === "loading").map(([path]) => path),
    ),
    rows: matchingRows(rowsOf(roots, open, listed, view), props.needle.trim().toLowerCase()),
  };
};

const stopOf = (rows: ReadonlyArray<Row>, focused: string | null, selected: string | null) =>
  rows.find(({ path }) => path === (focused ?? selected))?.path ?? rows[0]?.path ?? null;

const refOf = ({ path, folder, bytes, hidden }: Row) => ({ path, folder, size: bytes, hidden });

const marksOf = (notable: Notable | undefined) =>
  notable === undefined
    ? []
    : [
        ...(notable.managed === null ? [] : ["managed by Alloco"]),
        ...(notable.patch === null ? [] : [plural(notable.patch.entries.length, "managed key")]),
        ...(notable.pinned ? ["pinned"] : []),
      ];

/** Leaves room for the name and the hidden count in deeply nested folders. */
const indentOf = (level: number) => `min(${(level - 1) * 0.875 + 0.5}rem, 33%)`;

const Chevron = (h: Html.H<FileTreeMessage>, row: Row, open: boolean, busy: boolean) =>
  row.folder
    ? PlainButton(h)
        .class(
          "relative flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground phone:after:absolute phone:after:-inset-2.5",
        )
        .attrs({ tabindex: "-1", "aria-hidden": "true" })
        .on("click", FileTreeMessage.ClickedChevron({ path: row.path }))
        .children(
          Icon(
            h,
            "chevronRight",
            cn(
              "size-3.5 duration-200 ease-panel motion-safe:transition-transform",
              open && "rotate-90",
              busy && "animate-grace-out",
            ),
          ),
          busy
            ? Icon(
                h,
                "loader",
                "absolute size-3.5 animate-grace-spin opacity-0 motion-reduce:animate-grace-in",
              )
            : null,
        )
    : h.span.class("size-4 shrink-0").attr("aria-hidden", "true");

const EmptyCue = (h: Html.H<FileTreeMessage>, empty: number) =>
  empty === 0
    ? h.span
        .class("shrink-0 text-2xs text-muted-foreground/70")
        .attr("aria-hidden", "true")
        .children("empty")
    : PlainButton(h)
        .class(
          "shrink-0 cursor-pointer text-2xs text-muted-foreground/70 underline decoration-dotted underline-offset-2 hover:text-foreground",
        )
        .attrs({ tabindex: "-1", "aria-hidden": "true" })
        .on("click", FileTreeMessage.ClickedHidden())
        .children(`${empty} hidden`);

const Marks = (h: Html.H<FileTreeMessage>, { pinned, managed, patch }: Notable) =>
  h.span
    .class("flex shrink-0 items-center gap-1.5 text-muted-foreground [&_svg]:size-3.5")
    .attr("aria-hidden", "true")
    .children(
      pinned ? Icon(h, "pin") : null,
      managed === null ? null : Icon(h, "filePen"),
      patch === null ? null : Icon(h, "key"),
    );

const labelOf = (
  { name, empty }: Row,
  mount: { readonly volumeName: string } | undefined,
  notable: Notable | undefined,
) =>
  [
    mount === undefined ? name : `${name}, volume ${mount.volumeName}`,
    ...(empty === null ? [] : [empty === 0 ? "empty" : `${empty} hidden`]),
    ...marksOf(notable),
  ].join(", ");

const RowGlyph = (h: Html.H<FileTreeMessage>, row: Row, open: boolean) => {
  if (!row.folder) return FileGlyph(h, { type: row.link ? "symlink" : "file", name: row.name });
  if (row.root !== null) return FolderGlyph(h, "root");
  return FolderGlyph(h, open ? "folderOpen" : "folder");
};

const TreeRow = (
  h: Html.H<FileTreeMessage>,
  row: Row,
  props: FileTreeProps,
  state: {
    readonly open: boolean;
    readonly busy: boolean;
    readonly focusable: boolean;
    readonly usage: Runtime.VolumeUsage | undefined;
  },
) => {
  const mount = row.root === null ? undefined : props.mounts[row.root];
  const notable = props.notables.find(({ path }) => path === row.path);
  const selected = props.selected === row.path;
  const landed =
    props.landed.includes(row.path) ||
    (row.folder && !state.open && props.landed.some((path) => isBelowRow(path, row.path)));
  const flag = (on: boolean) => (on ? "true" : undefined);
  return h.div
    .key(row.path)
    .class(
      "group/row relative mx-1 flex h-8 cursor-pointer items-center gap-1.5 rounded-md pr-2 text-sm focus-ring-inset hover:bg-muted/50 data-dragged:opacity-50 data-landed:not-data-over:animate-landed data-over:bg-primary/15 data-over:outline-2 data-over:-outline-offset-2 data-over:outline-primary pointer-coarse:h-11",
      selected &&
        "bg-muted font-medium before:absolute before:inset-y-2 before:left-0 before:w-0.5 before:rounded-full before:bg-brand hover:bg-muted",
    )
    .style({ paddingLeft: indentOf(row.level) })
    .attrs({
      role: "treeitem",
      tabindex: state.focusable ? "0" : "-1",
      draggable: flag(props.draggable && row.parent !== null),
      "aria-label": labelOf(row, mount, notable),
      "aria-level": `${row.level}`,
      "aria-setsize": `${row.size}`,
      "aria-posinset": `${row.position}`,
      "aria-expanded": row.folder ? `${state.open}` : undefined,
      "aria-busy": flag(state.busy),
      "aria-selected": `${selected}`,
      "data-path": row.path,
      "data-drag": row.parent === null ? undefined : jsonText([row.path]),
      "data-drop": (row.folder ? row.path : row.parent) ?? undefined,
      "data-over": flag(row.folder && props.over === row.path),
      "data-dragged": flag(props.dragged.includes(row.path)),
      "data-landed": flag(landed),
    })
    .on("click", FileTreeMessage.ClickedRow({ row: refOf(row) }))
    .children(
      Chevron(h, row, state.open, state.busy),
      RowGlyph(h, row, state.open),
      h.span.class("min-w-0 flex-auto").children(FileName(h, row.name, row.folder)),
      row.empty === null ? null : EmptyCue(h, row.empty),
      mount !== undefined
        ? VolumeLabel(h, {
            key: `volume-${mount.volumeId}`,
            name: mount.volumeName,
            readOnly: mount.readOnly,
            usage: state.usage,
            onPress: FileTreeMessage.ClickedRow({ row: refOf(row) }),
          })
        : notable === undefined
          ? null
          : Marks(h, notable),
    );
};

const FailedRow = (
  h: Html.H<FileTreeMessage>,
  row: Row,
  state: { readonly retrying: boolean; readonly focusable: boolean },
) =>
  h.div
    .key(row.path)
    .class(
      "group/retry flex cursor-pointer items-start gap-2 py-1.5 pr-3 text-xs focus-ring-inset hover:bg-muted/50",
    )
    .style({ paddingLeft: `calc(${indentOf(row.level)} + 1.25rem)` })
    .attrs({
      role: "treeitem",
      tabindex: state.focusable ? "0" : "-1",
      "aria-level": `${row.level}`,
      "aria-setsize": "1",
      "aria-posinset": "1",
      "aria-selected": "false",
      "aria-label": `Could not load folder: ${row.name}. Retry`,
      "aria-busy": state.retrying ? "true" : undefined,
      "data-path": row.path,
      "data-status": "failed",
    })
    .on("click", FileTreeMessage.ClickedFailed({ path: row.path, folder: row.parent ?? "/" }))
    .children(
      Icon(h, "alert", "mt-0.5 size-3.5 shrink-0 text-destructive-foreground"),
      h.div
        .class("min-w-0 flex-1 space-y-0.5")
        .children(
          h.div
            .class("flex items-center justify-between gap-2")
            .children(
              h.span
                .class("leading-4 font-medium text-destructive-foreground")
                .children("Could not load folder"),
              h.span
                .class(
                  "inline-flex shrink-0 items-center gap-1 text-2xs font-medium text-muted-foreground group-hover/retry:text-foreground",
                )
                .children(
                  Icon(
                    h,
                    "refresh",
                    cn("size-3", state.retrying && "animate-spin motion-reduce:animate-none"),
                  ),
                  "Retry",
                ),
            ),
          h.p.class("text-2xs leading-4 wrap-anywhere text-muted-foreground").children(row.name),
        ),
    );

export const FileTree = Html.component({
  name: "FileTree",
  props: FileTreeProps,
  model: Schema.Struct({ focused: Schema.NullOr(Schema.String) }),
  message: FileTreeMessage,
  events: FileTreeEvents,
  queries: {
    listings: {
      queryMany: ListFiles,
      args: ({ props }) => {
        const roots = props.mounts.map(({ target }) => target);
        return [...openPathsOf(props)]
          .filter((path) => isInside(roots, path))
          .map((path) => ({ params: { unitId: props.unitId }, query: { path } }));
      },
    },
    usages: {
      queryMany: GetVolumeUsage,
      args: ({ props }) =>
        props.readsUsage ? props.mounts.map(({ volumeId }) => ({ params: { volumeId } })) : [],
    },
  },
}).make({
  init: () => ({ focused: null }),
  update: {
    ClickedRow: ($, { row }) => {
      const open = openPathsOf($.props).has(row.path);
      return $.evolve({ focused: row.path }).emit(
        FileTreeEvents.Picked({
          row,
          unfold: row.folder && ($.props.selected !== row.path || !open),
        }),
      );
    },
    ClickedFailed: ($, { path, folder }) =>
      $.evolve({ focused: path }).run(
        RefreshFolder.make({ unitId: $.props.unitId, path: folder }).pipe(Command.asNoop),
      ),
    ClickedChevron: ($, { path }) =>
      $.emit(FileTreeEvents.Toggled({ path, unfold: !openPathsOf($.props).has(path) })),
    ClickedHidden: ($) => $.emit(FileTreeEvents.ShowedHidden()),
    PressedKey: ($, { key }) => {
      const { rows, open } = treeOf($.props, $.queries.listings);
      const stop = stopOf(rows, $.model.focused, $.props.selected);
      const move = stop === null ? null : moveFor(rows, stop, key, open);
      if (move === null) return $.model;
      const next = $.evolve({ focused: move.kind === "focus" ? move.path : stop });
      switch (move.kind) {
        case "focus":
          return next.run(FocusRow.make({ path: move.path }).pipe(Command.asNoop));
        case "fold":
        case "unfold":
          return next.emit(
            FileTreeEvents.Toggled({ path: move.path, unfold: move.kind === "unfold" }),
          );
        case "open": {
          const row = rows.find(({ path }) => path === move.path);
          if (row === undefined) return next;
          if (row.status === "failed")
            return next.run(
              RefreshFolder.make({ unitId: $.props.unitId, path: row.parent ?? "/" }).pipe(
                Command.asNoop,
              ),
            );
          return next.emit(
            FileTreeEvents.Picked({
              row: refOf(row),
              unfold: row.folder && ($.props.selected !== row.path || !open.has(row.path)),
            }),
          );
        }
      }
    },
  },
  view: (h, { focused }) => {
    const { rows, open, loading, waiting } = treeOf(h.props, h.queries.listings);
    const stop = stopOf(rows, focused, h.props.selected);
    const usageByVolume = new Map(
      h.queries.usages.flatMap(({ args, result }) => {
        const usage = retainedQueryValue(result)?.usage;
        return usage === undefined ? [] : [[args.params.volumeId, usage] as const];
      }),
    );
    return h.div.class("min-h-0 flex-1 overflow-y-auto overscroll-contain").children(
      h.div
        .class("flex flex-col py-1")
        .attrs({ role: "tree", "aria-label": "Files" })
        .on(
          "keydown",
          ({ key, alt, ctrl, meta }) =>
            alt || ctrl || meta || stop === null || moveFor(rows, stop, key, open) === null
              ? undefined
              : FileTreeMessage.PressedKey({ key }),
          { preventDefault: true },
        )
        .children(
          rows.map((row) => {
            if (row.status === "failed")
              return FailedRow(h, row, {
                retrying: row.parent !== null && waiting.has(row.parent),
                focusable: stop === row.path,
              });
            const mount = row.root === null ? undefined : h.props.mounts[row.root];
            return TreeRow(h, row, h.props, {
              open: open.has(row.path),
              busy: open.has(row.path) && loading.has(row.path),
              focusable: stop === row.path,
              usage: mount === undefined ? undefined : usageByVolume.get(mount.volumeId),
            });
          }),
          rows.length > 0
            ? null
            : h.p
                .class("px-4 py-3 text-xs text-muted-foreground")
                .children("No matching files in open folders."),
        ),
    );
  },
});
