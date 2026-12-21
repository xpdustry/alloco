import { Bytes } from "@alloco/contract/pure";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronRight,
  CircleAlert,
  FilePen,
  KeyRound,
  Loader2,
  Lock,
  Pin,
  RotateCw,
} from "lucide-react";
import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

import type { Schemas } from "../api/client.ts";
import { filesQuery } from "../api/files.ts";
import { problemText } from "../api/problem.ts";
import { volumeUsageQuery } from "../api/storage.ts";
import { cn } from "../ui/cn.ts";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { EntryName } from "./FilePath.tsx";
import { EntryGlyph } from "./Glyph.tsx";
import type { Shape } from "./glyphs.ts";
import type { Notable } from "./notable.ts";
import { useDragSource, useDropZone, useLanded } from "./Transfers.tsx";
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
  const query = useQuery({ ...volumeUsageQuery(mount.volumeId), enabled: readable });
  const usage = readable && !query.isError ? query.data?.usage : undefined;
  const unmeasured = usage?.unmeasured !== undefined;
  const part = usage === undefined ? 0 : unmeasured ? 1 : usage.bytesUsed / usage.capBytes;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span className="flex min-w-0 shrink items-center gap-1.5 text-muted-foreground" />}
      >
        {mount.readOnly ? <Lock aria-hidden className="size-3 shrink-0" /> : null}
        <span className="min-w-0 truncate font-mono text-2xs">{mount.volumeName}</span>
        {usage === undefined || unmeasured ? null : <Ring part={part} />}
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
  busy,
  onToggle,
}: {
  readonly folder: boolean;
  readonly open: boolean;
  readonly busy: boolean;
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
      className="relative flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground phone:after:absolute phone:after:-inset-2.5"
    >
      <ChevronRight
        className={cn(
          "size-3.5 duration-200 ease-panel motion-safe:transition-transform",
          open && "rotate-90",
          busy && "animate-grace-out",
        )}
      />
      {busy ? (
        <Loader2
          data-slot="busy"
          className="absolute size-3.5 animate-grace-spin opacity-0 motion-reduce:animate-grace-in"
        />
      ) : null}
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

const emptyOf = (row: Row) => {
  if (row.empty === null) return [];
  return [row.empty === 0 ? "empty" : `${row.empty} hidden`];
};

const labelOf = (row: Row, mount: Mount | undefined, notable: Notable | undefined) =>
  [nameOf(row, mount), ...emptyOf(row), ...marksOf(notable)].join(", ");

function Marks({ notable }: { readonly notable: Notable | undefined }) {
  if (notable === undefined) return null;
  return (
    <span aria-hidden className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
      {notable.pinned ? <Pin className="size-3.5" /> : null}
      {notable.managed === null ? null : <FilePen className="size-3.5" />}
      {notable.patch === null ? null : <KeyRound className="size-3.5" />}
    </span>
  );
}

function EmptyCue({
  empty,
  onShowDotted,
}: {
  readonly empty: number;
  readonly onShowDotted: () => void;
}) {
  if (empty === 0) {
    return (
      <span aria-hidden className="shrink-0 text-2xs text-muted-foreground/70">
        empty
      </span>
    );
  }
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-hidden
      onClick={(event) => {
        event.stopPropagation();
        onShowDotted();
      }}
      className="shrink-0 cursor-pointer text-2xs text-muted-foreground/70 underline decoration-dotted underline-offset-2 hover:text-foreground"
    >
      {`${empty} hidden`}
    </button>
  );
}

const INTENT_MS = 80;

const savesData = () => {
  const connection: unknown = Reflect.get(navigator, "connection");
  return (
    typeof connection === "object" &&
    connection !== null &&
    Reflect.get(connection, "saveData") === true
  );
};

const useIntent = (fire: (() => void) | null) => {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const cancel = () => clearTimeout(timer.current);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- clears a pending prefetch timer when the row unmounts
  useEffect(() => () => clearTimeout(timer.current), []);
  const start = () => {
    cancel();
    if (fire !== null && !savesData()) timer.current = setTimeout(fire, INTENT_MS);
  };
  return { start, cancel };
};

const UNFOLD_MS = 700;

/** Opens a closed folder something is held over, so a drop can reach what is inside it. */
const useUnfoldUnder = (held: boolean, unfold: () => void) => {
  const onHeld = useEffectEvent(unfold);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- times how long the pointer stays over a folder while dragging
  useEffect(() => {
    if (!held) return;
    const timer = setTimeout(() => onHeld(), UNFOLD_MS);
    return () => clearTimeout(timer);
  }, [held]);
};

// Leave space for the name and the hidden-file count even in deeply nested folders.
const indentOf = (level: number) => `min(${(level - 1) * 0.875 + 0.5}rem, 33%)`;

/** Drags the row, unless it is a volume, and takes drops for its folder. */
const useRowTransfer = (row: Row, open: boolean, onToggle: () => void) => {
  // A file stands for the folder holding it, which is the row that lights up.
  const zone = useDropZone(row.folder ? row.path : row.parent);
  const over = zone.over && row.folder;
  const drag = useDragSource(row.parent === null ? null : row.path, () => [row.path]);
  const landed = useLanded(row.path, row.folder && !open);
  useUnfoldUnder(over && !open, onToggle);
  return {
    ...zone.target,
    ...drag.source,
    "data-over": over || undefined,
    "data-dragged": drag.dragged || undefined,
    "data-landed": landed || undefined,
  };
};

function TreeRow({
  row,
  mount,
  notable,
  open,
  busy,
  selected,
  focusable,
  onToggle,
  onActivate,
  onPrefetch,
  onShowDotted,
}: {
  readonly row: Row;
  readonly mount: Mount | undefined;
  readonly notable: Notable | undefined;
  readonly open: boolean;
  readonly busy: boolean;
  readonly selected: boolean;
  readonly focusable: boolean;
  readonly onToggle: () => void;
  readonly onActivate: () => void;
  readonly onPrefetch: (() => void) | null;
  readonly onShowDotted: () => void;
}) {
  const intent = useIntent(onPrefetch);
  const transfer = useRowTransfer(row, open, onToggle);
  return (
    <div
      {...transfer}
      role="treeitem"
      data-path={row.path}
      aria-level={row.level}
      aria-setsize={row.size}
      aria-posinset={row.position}
      aria-expanded={expandedOf(row, open)}
      aria-busy={busy || undefined}
      aria-selected={selected}
      aria-label={labelOf(row, mount, notable)}
      tabIndex={focusable ? 0 : -1}
      onClick={onActivate}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") intent.start();
      }}
      onPointerLeave={intent.cancel}
      onFocus={intent.start}
      onBlur={intent.cancel}
      style={{ paddingLeft: indentOf(row.level) }}
      className={cn(
        "group/row relative mx-1 flex h-8 cursor-pointer items-center gap-1.5 rounded-md pr-2 text-sm focus-ring-inset hover:bg-muted/50 data-dragged:opacity-50 data-landed:not-data-over:animate-landed data-over:bg-primary/15 data-over:outline-2 data-over:-outline-offset-2 data-over:outline-primary pointer-coarse:h-11",
        selected &&
          "bg-muted font-medium before:absolute before:inset-y-2 before:left-0 before:w-0.5 before:rounded-full before:bg-brand hover:bg-muted",
      )}
    >
      <Chevron folder={row.folder} open={open} busy={busy} onToggle={onToggle} />
      <EntryGlyph shape={shapeOf(row)} name={row.name} open={open} />
      <span className="min-w-0 flex-auto">
        <EntryName name={row.root === null ? row.name : row.path} file={!row.folder} />
      </span>
      {row.empty === null ? null : <EmptyCue empty={row.empty} onShowDotted={onShowDotted} />}
      {mount === undefined ? <Marks notable={notable} /> : <VolumeLabel mount={mount} />}
    </div>
  );
}

function StatusRow({
  row,
  retrying,
  focusable,
  onActivate,
}: {
  readonly row: Row;
  readonly retrying: boolean;
  readonly focusable: boolean;
  readonly onActivate: () => void;
}) {
  const indent = { paddingLeft: `calc(${indentOf(row.level)} + 1.25rem)` };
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
      aria-busy={retrying || undefined}
      tabIndex={focusable ? 0 : -1}
      onClick={onActivate}
      style={indent}
      className="group/retry flex cursor-pointer items-start gap-2 py-1.5 pr-3 text-xs focus-ring-inset hover:bg-muted/50"
    >
      <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-destructive-foreground" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex items-center justify-between gap-2">
          <span className="leading-4 font-medium text-destructive-foreground">
            Could not load folder
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-2xs font-medium text-muted-foreground group-hover/retry:text-foreground">
            <RotateCw
              aria-hidden
              className={cn("size-3", retrying && "animate-spin motion-reduce:animate-none")}
            />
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

const without = (reasons: ReadonlyMap<string, string>, path: string) =>
  new Map([...reasons].filter(([each]) => each !== path));

/** A refetch from an error clears it, so a retrying folder keeps its reason until the retry settles. */
const useListings = (unit: string, paths: ReadonlyArray<string>) => {
  const [retrying, setRetrying] = useState<ReadonlyMap<string, string>>(new Map());
  const results = useQueries({
    queries: paths.map((path) => filesQuery(unit, path)),
    combine: (all) =>
      all.map((result) => ({ listing: listingOf(result), refetch: result.refetch })),
  });
  const listings = new Map(
    paths.map((path, index): readonly [string, Listing] => {
      const listing = results[index]?.listing ?? LOADING;
      const reason = retrying.get(path);
      return [
        path,
        listing.state === "loading" && reason !== undefined ? { state: "failed", reason } : listing,
      ];
    }),
  );
  const retry = (path: string) => {
    const listing = listings.get(path);
    const result = results[paths.indexOf(path)];
    if (listing?.state !== "failed" || result === undefined || retrying.has(path)) return;
    setRetrying((reasons) => new Map(reasons).set(path, listing.reason));
    void result.refetch().then(() => setRetrying((reasons) => without(reasons, path)));
  };
  return { listings, retrying, retry };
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
  onShowDotted,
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
  readonly onShowDotted: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const client = useQueryClient();
  const [focused, setFocused] = useState<string | null>(null);
  const roots = mounts.map((mount) => mount.target);
  const open = view.keep === null ? folded : new Set([...folded, ...foldersIn(view.keep)]);
  const { listings, retrying, retry } = useListings(
    unit,
    [...open].filter((path) => isInside(roots, path)),
  );
  const rows = filtered(rowsOf(roots, open, listings, view), needle);
  const prefetch = (path: string) => {
    const query = filesQuery(unit, path);
    const state = client.getQueryState(query.queryKey);
    if (state !== undefined && (state.status !== "pending" || state.fetchStatus !== "idle")) return;
    // Hover and focus only guess, so a failing folder stays quiet until it is actually opened.
    void client.prefetchQuery({ ...query, retry: false });
  };
  const prefetchOf = (row: Row) =>
    row.folder && !open.has(row.path) && isInside(roots, row.path)
      ? () => prefetch(row.path)
      : null;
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
                retrying={row.parent !== null && retrying.has(row.parent)}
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
                busy={open.has(row.path) && listings.get(row.path)?.state === "loading"}
                selected={selected === row.path}
                focusable={stop === row.path}
                onToggle={() => onToggle(row.path, !open.has(row.path))}
                onActivate={() => activate(row)}
                onPrefetch={prefetchOf(row)}
                onShowDotted={onShowDotted}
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
