/**
 * Uses overflow-x: clip when the table fits its card so sticky headers stick to the viewport;
 * switches to ScrollArea on horizontal overflow (which disables sticky headers because the
 * viewport becomes the scroll container).
 */
import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";
import { createContext, use, useState, type ComponentProps, type ReactNode } from "react";

import { cn } from "./cn.ts";
import { ScrollArea } from "./ScrollArea.tsx";
import { useSorting, type Sorting, type SortValues } from "./tableSort.ts";

export type Column =
  | string
  | {
      readonly label: string;
      /** Shown in place of the label, such as a checkbox for every row. */
      readonly content?: ReactNode;
      readonly hidden?: boolean;
      readonly end?: boolean;
      readonly wide?: boolean;
      readonly className?: string;
    };

const headOf = (column: Column) => (typeof column === "string" ? { label: column } : column);

type Direction = "ascending" | "descending" | "none";

const SORT_ICONS = { ascending: ArrowUp, descending: ArrowDown, none: ChevronsUpDown } as const;

const directionOf = (sorting: Sorting | undefined, label: string): Direction | null => {
  if (sorting === undefined || !sorting.columns.includes(label)) return null;
  if (sorting.sort?.by !== label) return "none";
  return sorting.sort.descending ? "descending" : "ascending";
};

/** A column's name as the button that sorts by it, no taller than the head it stands in. */
export function SortButton({
  label,
  direction,
  end = false,
  className,
  onToggle,
}: {
  readonly label: string;
  readonly direction: Direction;
  readonly end?: boolean;
  readonly className?: string | undefined;
  readonly onToggle: () => void;
}) {
  const Glyph = SORT_ICONS[direction];
  return (
    <button
      type="button"
      className={cn(
        "-mx-1.5 inline-flex h-7 items-center gap-1 rounded-sm px-1.5 focus-ring hover:bg-accent/60 hover:text-foreground motion-safe:transition-colors pointer-coarse:h-11",
        end && "flex-row-reverse",
        direction !== "none" && "text-foreground",
        className,
      )}
      onClick={onToggle}
    >
      {label}
      <Glyph aria-hidden className={cn("size-3", direction === "none" && "opacity-40")} />
    </button>
  );
}

function Th({
  column,
  sorting,
}: {
  readonly column: Column;
  readonly sorting: Sorting | undefined;
}) {
  const { label, content, hidden = false, end = false, wide = false, className } = headOf(column);
  const direction = directionOf(sorting, label);
  return (
    <th
      scope="col"
      aria-sort={direction ?? undefined}
      className={cn(
        // Sticky cells leave collapsed borders behind, so draw the bottom rule on the cell itself.
        "sticky top-screen z-10 column-head bg-card cell-inset text-left whitespace-nowrap after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:border-b after:border-border phone:in-[[data-panel-page]]:bg-background",
        end && "text-right",
        wide && "max-sm:hidden",
        className,
      )}
    >
      {direction === null || sorting === undefined ? (
        (content ?? <span className={hidden ? "sr-only" : undefined}>{label}</span>)
      ) : (
        <SortButton
          label={label}
          direction={direction}
          end={end}
          onToggle={() => sorting.toggle(label)}
        />
      )}
    </th>
  );
}

type ColumnLabel<C extends Column> = C extends string
  ? C
  : C extends { readonly label: infer L extends string }
    ? L
    : never;

/**
 * A `Table` whose headers sort its rows: `sortBy` maps a column's label to what a row sorts by
 * there, and the columns it leaves out do not sort. Unsorted, the rows keep the order given.
 */
export function SortedTable<Row, const Columns extends ReadonlyArray<Column>>({
  columns,
  rows,
  sortBy,
  className,
  children,
}: {
  readonly columns: Columns;
  readonly rows: ReadonlyArray<Row>;
  readonly sortBy: SortValues<Row, ColumnLabel<Columns[number]>>;
  readonly className?: string | undefined;
  readonly children: (row: Row) => ReactNode;
}) {
  const sorted = useSorting(rows, sortBy);
  return (
    <Table columns={columns} sorting={sorted.sorting} className={className}>
      {sorted.rows.map(children)}
    </Table>
  );
}

export function Table({
  columns,
  sorting,
  children,
  className,
}: {
  readonly columns: ReadonlyArray<Column>;
  readonly sorting?: Sorting | undefined;
  readonly children: ReactNode;
  readonly className?: string | undefined;
}) {
  const [fits, setFits] = useState(true);
  const [frameWidth, setFrameWidth] = useState(0);
  const measure = (node: HTMLTableElement | null) => {
    const frame = node?.closest<HTMLElement>("[data-table-frame]");
    if (node === null || frame === null || frame === undefined) return;
    const observer = new ResizeObserver(() => {
      setFits(node.offsetWidth <= frame.clientWidth + 1);
      setFrameWidth(frame.clientWidth);
    });
    observer.observe(frame);
    observer.observe(node);
    return () => observer.disconnect();
  };
  const table = (
    <table ref={measure} className={cn("w-full border-collapse text-sm", className)}>
      <thead>
        <tr>
          {columns.map((column) => (
            <Th key={headOf(column).label} column={column} sorting={sorting} />
          ))}
        </tr>
      </thead>
      {/* Isolates a stacking context so elevated row elements stay beneath the sticky header. */}
      <tbody className="isolate">{children}</tbody>
    </table>
  );
  return (
    <div data-table-frame className="w-full min-w-0">
      {fits ? (
        <div className="overflow-x-clip">{table}</div>
      ) : (
        <FrameWidth value={frameWidth}>
          <ScrollArea axis="x" className="w-full">
            {table}
          </ScrollArea>
        </FrameWidth>
      )}
    </div>
  );
}

/** The visible width of a table that scrolls sideways, or null while it fits its frame. */
const FrameWidth = createContext<number | null>(null);

/** Matches `cell-inset` at both ends of a row. */
const ROW_INSET = 32;

/**
 * A full-width row under another row (details, records, problems): its content stays as wide as
 * the visible frame and in view while the table scrolls sideways, so prose wraps on a phone. Its
 * content never sizes the columns, so opening or closing it leaves the rows above in place.
 */
export function TableDetail({
  columns,
  className,
  children,
}: {
  readonly columns: number;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  const width = use(FrameWidth);
  return (
    <Tr className="hover:bg-transparent">
      <Td colSpan={columns} className={cn("h-auto whitespace-normal", className)}>
        <div
          className="sticky left-4 min-w-0 contain-inline-size"
          style={width === null ? undefined : { width: Math.max(0, width - ROW_INSET) }}
        >
          {children}
        </div>
      </Td>
    </Tr>
  );
}

export function Tr({ className, ...props }: ComponentProps<"tr">) {
  return (
    <tr
      className={cn(
        "border-b border-border/60 last:border-b-0 hover:bg-accent/40 motion-safe:transition-colors",
        className,
      )}
      {...props}
    />
  );
}

export function Td({ className, ...props }: ComponentProps<"td">) {
  return (
    <td
      className={cn("h-10 cell-inset align-middle wrap-anywhere pointer-coarse:h-11", className)}
      {...props}
    />
  );
}
