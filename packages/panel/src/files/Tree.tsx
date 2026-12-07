import { Bytes } from "@alloco/contract/pure";
import { useQueries, useQuery } from "@tanstack/react-query";
import { ChevronRight, CircleAlert, FilePen, KeyRound, Lock, Pin, RotateCw } from "lucide-react";
import { createContext, useContext, useRef, useState, type KeyboardEvent } from "react";

import type { Schemas } from "../api/client.ts";
import { filesQuery } from "../api/files.ts";
import { problemText } from "../api/problem.ts";
import { volumeUsageQuery } from "../api/storage.ts";
import { cn } from "../ui/cn.ts";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { EntryGlyph } from "./Glyph.tsx";
import type { Shape } from "./glyphs.ts";
import type { Notable } from "./notable.ts";
import {
  foldersIn,
  isBelowRow,
  isInside,
  moveFor,
  rowsOf,
  type Child,
  type Listing,
  type Move,
  type Row,
  type View,
} from "./tree.ts";

type Mount = Schemas["UnitMount"];

function Ring({ part }: { readonly part: number }) {
  const circumference = 2 * Math.PI * 5;
  const tone =
    part >= 0.95 ? "text-destructive" : part >= 0.8 ? "text-warning" : "text-muted-foreground";
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={cn("size-3.5 shrink-0 -rotate-90", tone)}>
      <circle
        cx="7"
        cy="7"
        r="5"
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.25"
        strokeWidth="2"
      />
      <circle
        cx="7"
        cy="7"
        r="5"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeDasharray={`${Math.min(1, part) * circumference} ${circumference}`}
      />
    </svg>
  );
}

const UsageReadable = createContext(false);

function VolumeLabel({ mount }: { readonly mount: Mount }) {
  const readable = useContext(UsageReadable);
  const usage = useQuery({ ...volumeUsageQuery(mount.volumeId), enabled: readable }).data?.usage;
  const unmeasured = usage?.unmeasured !== undefined;
  const part = usage === undefined ? 0 : unmeasured ? 1 : usage.bytesUsed / usage.capBytes;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className="ml-auto flex min-w-0 shrink items-center gap-1.5 pl-2 text-muted-foreground" />
        }
      >
        {mount.readOnly ? <Lock aria-hidden className="size-3 shrink-0" /> : null}
        <span className="min-w-0 truncate font-mono text-2xs max-sm:hidden">
          {mount.volumeName}
        </span>
        <Ring part={part} />
      </TooltipTrigger>
      <TooltipContent className="flex flex-col items-start">
        <span>
          {mount.volumeName}
          {usage === undefined
            ? ""
            : unmeasured
              ? ", can't measure"
              : `, ${Bytes.format(usage.bytesUsed)} of ${Bytes.format(usage.capBytes)}`}
        </span>
        {mount.readOnly ? <span>Read-only</span> : null}
        <span>Mounted volume</span>
      </TooltipContent>
    </Tooltip>
  );
}

const shapeOf = (row: Row): Shape => {
  if (row.root !== null) return "root";
  if (row.folder) return "folder";
  return row.link ? "link" : "file";
};

function Chevron({
  folder,
  open,
  onToggle,
}: {
  readonly folder: boolean;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  if (!folder) return <span aria-hidden className="size-4 shrink-0" />;
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-hidden
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
      className="flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
    >
      <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} />
    </button>
  );
}

const expandedOf = (row: Row, open: boolean) => (row.folder ? open : undefined);

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

const marksOf = (notable: Notable | undefined) =>
  notable === undefined
    ? []
    : [
        ...(notable.managed === null ? [] : ["managed by alloco"]),
        ...(notable.patch === null ? [] : [plural(notable.patch.entries.length, "managed key")]),
        ...(notable.pinned ? ["pinned"] : []),
      ];

const nameOf = (row: Row, mount: Mount | undefined) =>
  mount === undefined ? row.name : `${row.name}, volume ${mount.volumeName}`;

const labelOf = (row: Row, mount: Mount | undefined, notable: Notable | undefined) =>
  [nameOf(row, mount), ...marksOf(notable)].join(", ");

function Marks({ notable }: { readonly notable: Notable | undefined }) {
  if (notable === undefined) return null;
  return (
    <span
      aria-hidden
      className="ml-auto flex shrink-0 items-center gap-1.5 pl-2 text-muted-foreground"
    >
      {notable.pinned ? <Pin className="size-3.5" /> : null}
      {notable.managed === null ? null : <FilePen className="size-3.5" />}
      {notable.patch === null ? null : <KeyRound className="size-3.5" />}
    </span>
  );
}

function RowName({ row, open }: { readonly row: Row; readonly open: boolean }) {
  return (
    <>
      <EntryGlyph shape={shapeOf(row)} name={row.name} open={open} />
      <span className="truncate">{row.root === null ? row.name : row.path}</span>
    </>
  );
}

function RowEnd({
  mount,
  notable,
}: {
  readonly mount: Mount | undefined;
  readonly notable: Notable | undefined;
}) {
  if (mount !== undefined) return <VolumeLabel mount={mount} />;
  return <Marks notable={notable} />;
}

function TreeRow({
  row,
  mount,
  notable,
  open,
  selected,
  focusable,
  onToggle,
  onActivate,
}: {
  readonly row: Row;
  readonly mount: Mount | undefined;
  readonly notable: Notable | undefined;
  readonly open: boolean;
  readonly selected: boolean;
  readonly focusable: boolean;
  readonly onToggle: () => void;
  readonly onActivate: () => void;
}) {
  return (
    <div
      role="treeitem"
      data-path={row.path}
      aria-level={row.level}
      aria-setsize={row.size}
      aria-posinset={row.position}
      aria-expanded={expandedOf(row, open)}
      aria-selected={selected}
      aria-label={labelOf(row, mount, notable)}
      tabIndex={focusable ? 0 : -1}
      onClick={onActivate}
      style={{ paddingLeft: `${(row.level - 1) * 0.875 + 0.5}rem` }}
      className={cn(
        "group/row relative flex h-8 cursor-pointer items-center gap-1.5 pr-3 text-sm outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        selected &&
          "bg-muted font-medium before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-foreground",
      )}
    >
      <Chevron folder={row.folder} open={open} onToggle={onToggle} />
      <RowName row={row} open={open} />
      <RowEnd mount={mount} notable={notable} />
    </div>
  );
}

function StatusRow({
  row,
  focusable,
  onActivate,
}: {
  readonly row: Row;
  readonly focusable: boolean;
  readonly onActivate: () => void;
}) {
  const indent = { paddingLeft: `${(row.level - 1) * 0.875 + 1.75}rem` };
  if (row.status !== "failed") {
    return (
      <div
        role="treeitem"
        data-path={row.path}
        data-status={row.status}
        aria-level={row.level}
        aria-setsize={1}
        aria-posinset={1}
        aria-selected={false}
        aria-busy
        aria-label="Loading"
        tabIndex={focusable ? 0 : -1}
        style={indent}
        className="flex min-h-8 items-center gap-2 py-1 pr-3 text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <Spinner className="size-3.5" />
        <span className="min-w-0 truncate">{row.name}</span>
      </div>
    );
  }
  return (
    <div
      role="treeitem"
      data-path={row.path}
      data-status={row.status}
      aria-level={row.level}
      aria-setsize={1}
      aria-posinset={1}
      aria-selected={false}
      aria-label={`Could not load folder: ${row.name}. Retry`}
      tabIndex={focusable ? 0 : -1}
      onClick={onActivate}
      style={indent}
      className="group/retry flex cursor-pointer items-start gap-2 py-1.5 pr-3 text-xs outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-destructive-foreground" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex items-center justify-between gap-2">
          <span className="leading-4 font-medium text-destructive-foreground">
            Could not load folder
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-2xs font-medium text-muted-foreground group-hover/retry:text-foreground">
            <RotateCw aria-hidden className="size-3" />
            Retry
          </span>
        </div>
        <p className="text-2xs leading-4 wrap-anywhere text-muted-foreground">{row.name}</p>
      </div>
    </div>
  );
}

const childrenOf = (listing: Pick<Schemas["FileListing"], "entries">): ReadonlyArray<Child> =>
  listing.entries.map((entry) => ({
    name: entry.name,
    folder: entry.type === "directory",
    bytes: entry.size,
    link: entry.type === "symlink",
    hidden: entry.managed === "hidden",
  }));

const listingOf = (result: {
  readonly data: Pick<Schemas["FileListing"], "entries"> | undefined;
  readonly error: unknown;
}): Listing => {
  if (result.data !== undefined) return { state: "listed", children: childrenOf(result.data) };
  return result.error === null
    ? { state: "loading" }
    : { state: "failed", reason: problemText(result.error) };
};

const LOADING: Listing = { state: "loading" };

const useListings = (unit: string, paths: ReadonlyArray<string>) => {
  const results = useQueries({
    queries: paths.map((path) => filesQuery(unit, path)),
    combine: (all) => all.map((result) => ({ listing: listingOf(result), retry: result.refetch })),
  });
  return {
    listings: new Map(
      paths.map((path, index) => [path, results[index]?.listing ?? LOADING] as const),
    ),
    retry: (path: string) => void results[paths.indexOf(path)]?.retry(),
  };
};

const filtered = (rows: ReadonlyArray<Row>, needle: string) => {
  if (needle === "") return rows;
  const hits = rows.filter((row) => row.name.toLowerCase().includes(needle));
  const keep = new Set(
    hits.flatMap((row) => [
      row.path,
      ...rows.filter((each) => isBelowRow(row.path, each.path)).map((each) => each.path),
    ]),
  );
  return rows.filter((row) => keep.has(row.path));
};

const isChord = (event: KeyboardEvent) => event.altKey || event.ctrlKey || event.metaKey;

export function Tree({
  unit,
  mounts,
  usage,
  open: folded,
  view,
  notables,
  selected,
  needle,
  onToggle,
  onSelect,
}: {
  readonly unit: string;
  readonly mounts: ReadonlyArray<Mount>;
  readonly usage: boolean;
  readonly open: ReadonlySet<string>;
  readonly view: View;
  readonly notables: ReadonlyMap<string, Notable>;
  readonly selected: string | null;
  readonly needle: string;
  readonly onToggle: (path: string, open: boolean) => void;
  readonly onSelect: (row: Row, unfold: boolean) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const roots = mounts.map((mount) => mount.target);
  const open = view.keep === null ? folded : new Set([...folded, ...foldersIn(view.keep)]);
  const { listings, retry } = useListings(
    unit,
    [...open].filter((path) => isInside(roots, path)),
  );
  const rows = filtered(rowsOf(roots, open, listings, view), needle);
  const stop = rows.find((row) => row.path === (focused ?? selected))?.path ?? rows[0]?.path;
  const focusRow = (path: string) => {
    setFocused(path);
    container.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`)?.focus();
  };
  const activate = (row: Row) => {
    setFocused(row.path);
    if (row.status === "failed" && row.parent !== null) retry(row.parent);
    else if (row.status === "entry") {
      onSelect(row, row.folder && (selected !== row.path || !open.has(row.path)));
    }
  };
  const apply: Readonly<Record<NonNullable<Move>["kind"], (path: string) => void>> = {
    focus: focusRow,
    unfold: (path) => onToggle(path, true),
    fold: (path) => onToggle(path, false),
    open: (path) => {
      const row = rows.find((each) => each.path === path);
      if (row !== undefined) activate(row);
    },
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (stop === undefined || isChord(event)) return;
    const move = moveFor(rows, focused ?? stop, event.key, open);
    if (move === null) return;
    event.preventDefault();
    apply[move.kind](move.path);
  };
  return (
    // Uses overlay scrollbars from md up so unfolding folders never shifts rows horizontally.
    <ScrollArea className="flex-1" tabIndex={-1}>
      <UsageReadable value={usage}>
        <div
          ref={container}
          role="tree"
          aria-label="Files"
          onKeyDown={onKeyDown}
          className="flex flex-col py-1"
        >
          {rows.map((row) =>
            row.status !== "entry" ? (
              <StatusRow
                key={row.path}
                row={row}
                focusable={stop === row.path}
                onActivate={() => activate(row)}
              />
            ) : (
              <TreeRow
                key={row.path}
                row={row}
                mount={row.root === null ? undefined : mounts[row.root]}
                notable={notables.get(row.path)}
                open={open.has(row.path)}
                selected={selected === row.path}
                focusable={stop === row.path}
                onToggle={() => onToggle(row.path, !open.has(row.path))}
                onActivate={() => activate(row)}
              />
            ),
          )}
          {rows.length === 0 ? (
            <p className="px-4 py-3 text-xs text-muted-foreground">
              No matching files in open folders.
            </p>
          ) : null}
        </div>
      </UsageReadable>
    </ScrollArea>
  );
}
