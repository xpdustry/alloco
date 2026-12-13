import { Eye, EyeOff, ShieldCheck } from "lucide-react";
import { createContext, use, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { replacedEntries, useExtractArchive } from "../api/files.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { copy } from "../ui/CopyButton.tsx";
import { DataSize } from "../ui/DataSize.tsx";
import { Table, Td, Tr } from "../ui/DataTable.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Menu } from "../ui/Menu.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { nextSort, sortedBy, type Sort, type SortValues } from "../ui/tableSort.ts";
import { Time } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import type { Pending } from "./BrowserDialogs.tsx";
import { downloadAs } from "./download.ts";
import { EntryName } from "./FilePath.tsx";
import { EntryGlyph } from "./Glyph.tsx";
import type { Shape } from "./glyphs.ts";
import { entryActions, sorted, visibleOf } from "./listing.ts";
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
  };
};

function Row({
  unit,
  directory,
  entry,
  write,
  modes,
  onOpen,
  onAct,
}: {
  readonly unit: string;
  readonly directory: string;
  readonly entry: Entry;
  readonly write: Capability;
  readonly modes: boolean;
  readonly onOpen: (entry: Entry) => void;
  readonly onAct: (pending: Pending) => void;
}) {
  const path = joinPath(directory, entry.name);
  const extract = useExtractArchive(unit);
  return (
    <Tr className="relative @max-md:flex @max-md:flex-wrap @max-md:items-center @max-md:gap-x-3 @max-md:gap-y-0.5 @max-md:py-2 @max-md:pr-14 @max-md:pl-12 @max-md:[&>td]:h-auto @max-md:[&>td]:px-0">
      <Td className="min-w-0 @max-md:basis-full">
        <div className="flex min-w-0 items-center gap-3">
          <Tooltip className="min-w-0" content={entry.name.length > 16 ? entry.name : null}>
            <button
              type="button"
              className="flex min-w-0 items-center gap-2 rounded-sm text-left font-mono text-xs focus-ring after:absolute after:inset-0 hover:underline @max-md:font-sans @max-md:text-sm @max-md:font-medium"
              aria-label={entry.managed === undefined ? entry.name : undefined}
              onClick={() => onOpen(entry)}
            >
              <EntryGlyph
                shape={SHAPES[entry.type]}
                name={entry.name}
                className="@max-md:absolute @max-md:top-1/2 @max-md:left-4 @max-md:size-5 @max-md:-translate-y-1/2"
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
      <Td className="text-xs text-muted-foreground @max-md:empty:hidden pointer-coarse:pointer-events-none">
        {hasSize(entry) ? (
          <span className="relative">
            <DataSize bytes={entry.size} className="pointer-coarse:no-underline" />
          </span>
        ) : null}
      </Td>
      <Td className="text-xs whitespace-nowrap text-muted-foreground pointer-coarse:pointer-events-none">
        <Time className="relative pointer-coarse:no-underline" at={entry.modifiedAt} />
      </Td>
      {modes ? (
        <Td className="font-mono text-xs whitespace-nowrap text-muted-foreground">{entry.mode}</Td>
      ) : null}
      <Td className="relative text-right @max-md:absolute @max-md:top-1/2 @max-md:right-1.5 @max-md:-translate-y-1/2">
        <Menu
          label={`Actions for ${entry.name}`}
          className="max-md:size-11"
          align="end"
          entries={entryActions(
            entry,
            write,
            {
              copyPath: () => void copy(path, "Path", () => undefined),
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
              compress: () => onAct({ kind: "compress", entry }),
              rename: () => onAct({ kind: "rename", entry }),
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
    <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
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
      size="xs"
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
  const { viewport, modes, toggleModes, sorting } = useFolderView(directory);
  const initial = sorted(entries);
  const { sort } = sorting;
  const by = sort === null ? undefined : SORTS[sort.by];
  const rows = sort === null || by === undefined ? initial : sortedBy(initial, by, sort.descending);

  const toggle =
    dotCount === 0 ? null : <DotToggle dotted={dotted} dotCount={dotCount} onDotted={onDotted} />;
  return (
    <>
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
            className="table-fixed @max-md:compact-sort"
            columns={[
              "Name",
              { label: "Size", className: "w-24" },
              { label: "Modified", className: "w-25" },
              ...(modes ? [{ label: "Mode", className: "w-16 @max-md:sr-only" }] : []),
              { label: "Actions", hidden: true, className: "w-12 @max-md:sr-only" },
            ]}
            sorting={sorting}
          >
            {rows.map((entry) => (
              <Row
                key={entry.name}
                unit={unit}
                directory={directory}
                entry={entry}
                write={write}
                modes={modes}
                onOpen={onOpen}
                onAct={onAct}
              />
            ))}
          </Table>
        )}
        <Truncated listing={listing} />
      </ScrollArea>
      {entries.length === 0 ? null : (
        <div className="flex min-h-9 shrink-0 flex-wrap items-center gap-x-1 border-t px-2 py-1 text-xs text-muted-foreground max-md:pl-3 max-md:[&_button]:h-10">
          <span className="px-1 tabular-nums">
            {entries.length} {entries.length === 1 ? "item" : "items"}
          </span>
          {toggle}
          <Button
            size="xs"
            variant={modes ? "secondary" : "ghost"}
            aria-label="Show permissions"
            aria-pressed={modes}
            className="ml-auto font-normal"
            onClick={toggleModes}
          >
            <ShieldCheck /> Permissions
          </Button>
        </div>
      )}
    </>
  );
}
