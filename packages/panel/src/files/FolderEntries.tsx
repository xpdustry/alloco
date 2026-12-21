import { Eye, EyeOff, ShieldCheck } from "lucide-react";
import {
  createContext,
  use,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { replacedEntries, useExtractArchive } from "../api/files.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { copy } from "../ui/CopyValue.tsx";
import { DataSize } from "../ui/DataSize.tsx";
import { Table, Td, Tr, type Column } from "../ui/DataTable.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Menu } from "../ui/Menu.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { Checkbox } from "../ui/shadcn/checkbox.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { nextSort, sortedBy, type Sort, type SortValues } from "../ui/tableSort.ts";
import { Time } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import type { Pending } from "./BrowserDialogs.tsx";
import { downloadAll, downloadAs } from "./download.ts";
import { EntryPermissions } from "./EntryPermissions.tsx";
import { EntryName } from "./FilePath.tsx";
import { EntryGlyph } from "./Glyph.tsx";
import type { Shape } from "./glyphs.ts";
import { entryActions, sorted, visibleOf } from "./listing.ts";
import { uncompressible, undownloadable, useSelection, type Selection } from "./selection.ts";
import { useDragSource, useDropZone, useLanded } from "./Transfers.tsx";
import { joinPath } from "./tree.ts";

type Entry = Schemas["FileEntry"];

const SHAPES: Readonly<Record<Schemas["FileEntryType"], Shape>> = {
  directory: "folder",
  file: "file",
  symlink: "link",
  other: "file",
};

const hasSize = (entry: Entry) => entry.type !== "directory" && entry.managed !== "hidden";
const SORTS: SortValues<Entry> = {
  Name: (entry: Entry) => entry.name,
  Size: (entry: Entry) => (hasSize(entry) ? entry.size : null),
  Modified: (entry: Entry) => Date.parse(entry.modifiedAt),
};

/** What a phone's list can be sorted by. `null`: by name with the folders first, as it opens. */
const ORDERS: ReadonlyArray<{ readonly label: string; readonly sort: Sort | null }> = [
  { label: "Name, A to Z", sort: null },
  { label: "Name, Z to A", sort: { by: "Name", descending: true } },
  { label: "Newest first", sort: { by: "Modified", descending: true } },
  { label: "Oldest first", sort: { by: "Modified", descending: false } },
  { label: "Largest first", sort: { by: "Size", descending: true } },
  { label: "Smallest first", sort: { by: "Size", descending: false } },
];

const orderOf = (sort: Sort | null) =>
  ORDERS.find((each) => each.sort?.by === sort?.by && each.sort?.descending === sort?.descending) ??
  ORDERS[0];

/** A phone's rows have no columns to head: this says how they are sorted, and changes it. */
function SortBar({
  sort,
  covered,
  onSort,
}: {
  readonly sort: Sort | null;
  /** By the selection bar, which leaves the keyboard nothing to land on here. */
  readonly covered: boolean;
  readonly onSort: (sort: Sort | null) => void;
}) {
  const current = orderOf(sort);
  return (
    <div
      inert={covered}
      className="hidden h-11.25 shrink-0 items-center border-b px-2 phone:@max-lg:flex"
    >
      <Menu
        label={`Sort: ${current?.label}`}
        className="touch-target inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground hover:bg-muted aria-expanded:bg-muted aria-expanded:text-foreground"
        trigger={
          <>
            <Icon name="sort" className="size-3.5" />
            {current?.label}
          </>
        }
        entries={ORDERS.map((each) => ({
          key: each.label,
          label: each.label,
          checked: each === current,
          onSelect: () => onSort(each.sort),
        }))}
      />
    </div>
  );
}

interface FolderView {
  readonly top: number;
  readonly sort: Sort | null;
  readonly modes: boolean;
}

// Scoped to the mounted workspace. Going into a file unmounts the listing, but Back should restore it.
const Views = createContext<Map<string, FolderView> | null>(null);

export function FolderViews({ children }: { readonly children: ReactNode }) {
  const [views] = useState(() => new Map<string, FolderView>());
  return <Views value={views}>{children}</Views>;
}

const useFolderView = (directory: string) => {
  const views = use(Views);
  const viewport = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<FolderView>(
    () => views?.get(directory) ?? { top: 0, sort: null, modes: false },
  );
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- restore the folder's scroll position before paint and remember it before leaving.
  useLayoutEffect(() => {
    const element = viewport.current;
    if (element === null) return;
    element.scrollTop = view.top;
    return () => {
      views?.set(directory, { ...view, top: element.scrollTop });
    };
  }, [directory, view, views]);
  return {
    viewport,
    modes: view.modes,
    toggleModes: () =>
      setView({ ...view, top: viewport.current?.scrollTop ?? 0, modes: !view.modes }),
    sorting: {
      columns: Object.keys(SORTS),
      sort: view.sort,
      toggle: (by: string) => setView({ ...view, top: 0, sort: nextSort(view.sort, by) }),
    },
    order: (sort: Sort | null) => setView({ ...view, top: 0, sort }),
  };
};

/** Shift-clicking a range would otherwise select the text in between. */
const keepText = (event: MouseEvent) => {
  if (event.shiftKey) event.preventDefault();
};

function Row({
  unit,
  directory,
  entry,
  write,
  modes,
  selection,
  onOpen,
  onAct,
}: {
  readonly unit: string;
  readonly directory: string;
  readonly entry: Entry;
  readonly selection: Selection;
  readonly write: Capability;
  readonly modes: boolean;
  readonly onOpen: (entry: Entry) => void;
  readonly onAct: (pending: Pending) => void;
}) {
  const path = joinPath(directory, entry.name);
  const extract = useExtractArchive(unit);
  const selected = selection.has(entry.name);
  const zone = useDropZone(entry.type === "directory" ? path : null);
  const landed = useLanded(path, entry.type === "directory");
  const drag = useDragSource(path, () =>
    selected ? selection.entries.map((each) => joinPath(directory, each.name)) : [path],
  );
  return (
    <Tr
      {...zone.target}
      {...drag.source}
      data-selected={selected || undefined}
      data-over={zone.over || undefined}
      data-dragged={drag.dragged || undefined}
      data-landed={landed || undefined}
      className="relative data-dragged:opacity-50 data-landed:not-data-over:animate-landed data-over:bg-primary/15 data-over:outline-2 data-over:-outline-offset-2 data-over:outline-primary @max-lg:flex @max-lg:flex-wrap @max-lg:items-center @max-lg:gap-x-3 @max-lg:gap-y-1.5 @max-lg:py-2 @max-lg:pr-14 @max-lg:pl-19 data-selected:not-data-over:bg-primary/8 @max-lg:[&>td]:h-auto @max-lg:[&>td]:px-0"
    >
      {/* Above the name's hit area, which covers the whole row. */}
      <Td className="relative z-10 pr-0 @max-lg:absolute @max-lg:top-1/2 @max-lg:left-4 @max-lg:-translate-y-1/2">
        <Checkbox
          aria-label={`Select ${entry.name}`}
          className="border-foreground/25 pointer-coarse:after:-right-5 pointer-coarse:after:-left-2.5"
          checked={selected}
          onMouseDown={keepText}
          onCheckedChange={(_checked, { event }) =>
            selection.flip(entry.name, "shiftKey" in event && event.shiftKey === true)
          }
        />
      </Td>
      <Td className="min-w-0 @max-lg:basis-full">
        <div className="flex min-w-0 items-center gap-3">
          <Tooltip className="min-w-0" content={entry.name.length > 16 ? entry.name : null}>
            <button
              type="button"
              className="flex min-w-0 items-center gap-2 rounded-sm text-left font-mono text-xs focus-ring after:absolute after:inset-0 hover:underline @max-lg:font-sans @max-lg:text-sm @max-lg:font-medium"
              aria-label={entry.managed === undefined ? entry.name : undefined}
              onMouseDown={keepText}
              onClick={(event) => {
                if (event.shiftKey || event.ctrlKey || event.metaKey) {
                  selection.flip(entry.name, event.shiftKey);
                } else {
                  onOpen(entry);
                }
              }}
            >
              <EntryGlyph
                shape={SHAPES[entry.type]}
                name={entry.name}
                className="@max-lg:absolute @max-lg:top-1/2 @max-lg:left-11 @max-lg:size-5 @max-lg:-translate-y-1/2"
              />
              <EntryName name={entry.name} file={entry.type === "file"} />
              {entry.managed === undefined ? null : (
                <Badge tone="outline" size="sm">
                  Managed
                </Badge>
              )}
            </button>
          </Tooltip>
          {extract.isPending ? (
            <span
              role="status"
              className="flex shrink-0 animate-grace-in items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground opacity-0"
            >
              <Spinner className="size-3" />
              Extracting…
            </span>
          ) : null}
        </div>
      </Td>
      {/* Beside the name, which alone gives it room: nothing else moves as it comes and goes. */}
      {modes ? (
        <Td className="text-xs text-muted-foreground @max-lg:order-1">
          <EntryPermissions entry={entry} />
        </Td>
      ) : null}
      <Td className="text-xs text-muted-foreground @max-lg:empty:hidden pointer-coarse:pointer-events-none">
        {hasSize(entry) ? (
          <span className="relative">
            <DataSize bytes={entry.size} className="pointer-coarse:no-underline" />
          </span>
        ) : null}
      </Td>
      <Td
        className={cn(
          "text-xs whitespace-nowrap text-muted-foreground pointer-coarse:pointer-events-none",
          // A phone's line has no room for both, and a second line would push every row below.
          modes && "@max-md:hidden",
        )}
      >
        <Time className="relative pointer-coarse:no-underline" at={entry.modifiedAt} />
      </Td>
      <Td className="relative text-right @max-lg:absolute @max-lg:top-1/2 @max-lg:right-1.5 @max-lg:-translate-y-1/2">
        <Menu
          label={`Actions for ${entry.name}`}
          align="end"
          entries={entryActions(
            entry,
            write,
            {
              copyPath: () => void copy(path, "Path"),
              download: () => downloadAs(unit, path, entry.name),
              extract: () => {
                if (extract.isPending) return;
                extract.mutate(
                  { archive: path, into: directory, replace: false },
                  {
                    onError: (error) => {
                      const entries = replacedEntries(error);
                      if (entries !== null) onAct({ kind: "extract", entry, entries });
                    },
                  },
                );
              },
              compress: () => onAct({ kind: "compress", entries: [entry] }),
              rename: () => onAct({ kind: "rename", entry }),
              move: () => onAct({ kind: "move", entries: [entry] }),
              remove: () => onAct({ kind: "delete", entry }),
            },
            extract.isPending,
          )}
        />
      </Td>
    </Tr>
  );
}

function Truncated({
  listing,
}: {
  readonly listing: Pick<Schemas["FileListing"], "entries" | "truncated">;
}) {
  return listing.truncated ? (
    <p className="border-t border-border px-4 py-2 text-xs text-muted-foreground">
      {`Only the first ${listing.entries.length.toLocaleString("en")} items are listed.`}
    </p>
  ) : null;
}

function DotToggle({
  dotted,
  dotCount,
  onDotted,
}: {
  readonly dotted: boolean;
  readonly dotCount: number;
  readonly onDotted: () => void;
}) {
  return (
    <Button
      size="toolbar"
      variant="ghost"
      className="font-normal"
      aria-label={`${dotted ? "Hide" : "Show"} ${dotCount} hidden item${dotCount === 1 ? "" : "s"}`}
      aria-pressed={dotted}
      onClick={onDotted}
    >
      {dotted ? <Eye /> : <EyeOff />}
      {dotted ? `Hide ${dotCount}` : `${dotCount} hidden`}
    </Button>
  );
}

/**
 * Lies over the column headings, beside the box that selects everything. At the bottom, the notices
 * would cover it.
 */
function SelectionBar({
  selection,
  total,
  write,
  onDownload,
  onMove,
  onCompress,
  onDelete,
  onClear,
}: {
  readonly selection: Selection;
  readonly total: number;
  readonly write: Capability;
  readonly onDownload: () => void;
  readonly onMove: () => void;
  readonly onCompress: () => void;
  readonly onDelete: () => void;
  readonly onClear: () => void;
}) {
  const count = selection.entries.length;
  const unread = undownloadable(selection.entries);
  const unpackable = uncompressible(selection.entries);
  return (
    <div
      role="group"
      aria-label="Selected items"
      className="absolute inset-x-0 top-0 z-20 flex h-9 items-center gap-x-1 border-b bg-card px-2 text-xs @lg:left-10 pointer-coarse:h-11.25 phone:in-[[data-panel-page]]:bg-background"
    >
      <span role="status" className="px-1 whitespace-nowrap tabular-nums">
        {count}
        <span className="@max-lg:sr-only"> selected</span>
      </span>
      {count === total ? null : (
        <Button
          size="toolbar"
          variant="ghost"
          aria-label="Select all"
          className="font-normal @lg:hidden"
          onClick={selection.all}
        >
          <span className="@max-sm:hidden">Select all</span>
          <span className="@sm:hidden">All</span>
        </Button>
      )}
      <span className="flex-1 @lg:hidden" />
      <GatedButton
        gate={{ allowed: unread === null, reason: unread }}
        size="toolbar"
        variant="ghost"
        aria-label="Download selected"
        className="@max-2xl:w-8 @max-2xl:px-0"
        onClick={onDownload}
      >
        <Icon name="download" />
        <span className="@max-2xl:hidden">Download</span>
      </GatedButton>
      <GatedButton
        gate={write}
        size="toolbar"
        variant="ghost"
        aria-label="Move selected"
        className="@max-2xl:w-8 @max-2xl:px-0"
        onClick={onMove}
      >
        <Icon name="move" />
        <span className="@max-2xl:hidden">Move to…</span>
      </GatedButton>
      <GatedButton
        gate={write.allowed ? { allowed: unpackable === null, reason: unpackable } : write}
        size="toolbar"
        variant="ghost"
        aria-label="Compress selected"
        className="@max-2xl:w-8 @max-2xl:px-0"
        onClick={onCompress}
      >
        <Icon name="archive" />
        <span className="@max-2xl:hidden">Compress…</span>
      </GatedButton>
      <GatedButton
        gate={write}
        size="toolbar"
        variant="destructive"
        aria-label="Delete selected"
        className="@max-lg:w-8 @max-lg:px-0"
        onClick={onDelete}
      >
        <Icon name="trash" />
        <span className="@max-lg:hidden">Delete</span>
      </GatedButton>
      <span className="flex-1 @max-lg:hidden" />
      <Tooltip content="Clear selection">
        <Button size="toolbar-icon" variant="ghost" aria-label="Clear selection" onClick={onClear}>
          <Icon name="close" />
        </Button>
      </Tooltip>
    </div>
  );
}

const selectColumn = (selection: Selection, total: number): Column => {
  const count = selection.entries.length;
  return {
    label: "Select",
    // A sticky heading paints over its neighbour, so the box itself holds the 44px area.
    className: "w-10 pr-0 pointer-coarse:w-13 pointer-coarse:pl-5 @max-lg:hidden!",
    content: (
      <Checkbox
        aria-label="Select all"
        className="border-foreground/25"
        checked={count === total}
        indeterminate={count > 0 && count < total}
        onCheckedChange={(checked) => (checked ? selection.all() : selection.clear())}
      />
    ),
  };
};

function FolderFooter({
  count,
  modes,
  onModes,
  toggle,
}: {
  readonly count: number;
  readonly modes: boolean;
  readonly onModes: () => void;
  readonly toggle: ReactNode;
}) {
  return (
    <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-1 border-t px-2 text-xs text-muted-foreground phone:pl-3">
      <span className="px-1 tabular-nums">
        {count} {count === 1 ? "item" : "items"}
      </span>
      {toggle}
      <Button
        size="toolbar"
        variant={modes ? "secondary" : "ghost"}
        aria-label="Show permissions"
        aria-pressed={modes}
        className="ml-auto font-normal"
        onClick={onModes}
      >
        <ShieldCheck /> Permissions
      </Button>
    </div>
  );
}

export function FolderEntries({
  unit,
  directory,
  listing,
  write,
  dotted,
  kept,
  onDotted,
  onOpen,
  onAct,
}: {
  readonly unit: string;
  readonly directory: string;
  readonly listing: Schemas["FileListing"];
  readonly write: Capability;
  readonly dotted: boolean;
  readonly kept: ReadonlyArray<string>;
  readonly onDotted: () => void;
  readonly onOpen: (entry: Entry) => void;
  readonly onAct: (pending: Pending) => void;
}) {
  const { entries, hidden, dotCount } = visibleOf(listing.entries, directory, dotted, kept);
  const { viewport, modes, toggleModes, sorting, order } = useFolderView(directory);
  const initial = sorted(entries);
  const { sort } = sorting;
  const by = sort === null ? undefined : SORTS[sort.by];
  const rows = sort === null || by === undefined ? initial : sortedBy(initial, by, sort.descending);

  const selection = useSelection(rows);
  const picked = selection.entries;
  const clear = () => {
    selection.clear();
    // The bar leaves with the selection: keep the keyboard in the list.
    // A phone's list has no head to stand below.
    const top = Math.max(
      viewport.current?.getBoundingClientRect().top ?? 0,
      viewport.current?.querySelector("thead")?.getBoundingClientRect().bottom ?? 0,
    );
    const boxes = viewport.current?.querySelectorAll<HTMLElement>("tbody [role=checkbox]") ?? [];
    [...boxes]
      .find((box) => box.getBoundingClientRect().top >= top)
      ?.focus({ preventScroll: true });
  };

  const toggle =
    dotCount === 0 ? null : <DotToggle dotted={dotted} dotCount={dotCount} onDotted={onDotted} />;
  return (
    <>
      <div className="relative flex min-h-0 flex-1 flex-col">
        {picked.length === 0 ? null : (
          <SelectionBar
            selection={selection}
            total={rows.length}
            write={write}
            onClear={clear}
            onDownload={() => {
              downloadAll(
                unit,
                picked.map(({ name }) => ({ path: joinPath(directory, name), name })),
              );
            }}
            onMove={() => onAct({ kind: "move", entries: picked })}
            onCompress={() => onAct({ kind: "compress", entries: picked })}
            onDelete={() => onAct({ kind: "deleteMany", entries: picked })}
          />
        )}
        {entries.length === 0 ? null : (
          <SortBar sort={sort} covered={picked.length > 0} onSort={order} />
        )}
        <ScrollArea viewportRef={viewport} className="flex-1" viewportClassName="*:flow-root">
          {entries.length === 0 ? (
            <EmptyState
              icon="folder"
              title={hidden === 0 ? "This folder is empty" : "Only hidden items"}
              action={toggle}
              className="py-8"
            />
          ) : (
            <Table
              className="table-fixed @max-lg:compact-sort phone:@max-lg:[&>thead]:hidden"
              columns={[
                selectColumn(selection, rows.length),
                "Name",
                ...(modes ? [{ label: "Permissions", className: "w-36 @max-lg:sr-only" }] : []),
                { label: "Size", className: "w-24" },
                { label: "Modified", className: "w-25" },
                {
                  label: "Actions",
                  hidden: true,
                  className: "w-14 @max-lg:sr-only pointer-coarse:w-16",
                },
              ]}
              // Covered by the selection bar, the headings leave the keyboard nothing to land on.
              sorting={picked.length === 0 ? sorting : undefined}
            >
              {rows.map((entry) => (
                <Row
                  key={entry.name}
                  unit={unit}
                  directory={directory}
                  entry={entry}
                  write={write}
                  modes={modes}
                  selection={selection}
                  onOpen={onOpen}
                  onAct={onAct}
                />
              ))}
            </Table>
          )}
          <Truncated listing={listing} />
        </ScrollArea>
      </div>
      {entries.length === 0 ? null : (
        <FolderFooter count={entries.length} modes={modes} onModes={toggleModes} toggle={toggle} />
      )}
    </>
  );
}
