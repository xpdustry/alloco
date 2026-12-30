import * as Schema from "effect/Schema";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { cn } from "./cn.ts";
import { Icon } from "./Icons.ts";

export const Sort = Schema.NullOr(Schema.Struct({ by: Schema.String, descending: Schema.Boolean }));
export type Sort = typeof Sort.Type;

export const nextSort = (sort: Sort, by: string): Sort => {
  if (sort?.by !== by) return { by, descending: false };
  return sort.descending ? null : { by, descending: true };
};

type SortValue = string | number | null;

const compare = (a: SortValue, b: SortValue) => {
  if (typeof a === "string" && typeof b === "string") return a.localeCompare(b);
  return Number(a) - Number(b);
};

export const sortedRows = <Row>(
  rows: ReadonlyArray<Row>,
  sort: Sort,
  valueOf: Readonly<Record<string, (row: Row) => SortValue>>,
): ReadonlyArray<Row> => {
  const value = sort === null ? undefined : valueOf[sort.by];
  if (sort === null || value === undefined) return rows;
  const known = rows.filter((row) => value(row) !== null);
  const sorted = known.toSorted((a, b) => compare(value(a), value(b)) * (sort.descending ? -1 : 1));
  return [...sorted, ...rows.filter((row) => value(row) === null)];
};

interface Column {
  readonly id: string;
  readonly label: string;
  readonly sorts?: boolean;
  readonly hidden?: boolean;
  readonly end?: boolean;
  readonly className?: string;
}

const SORT_GLYPHS = {
  ascending: "arrowUp",
  descending: "arrowDown",
  none: "chevronsUpDown",
} as const;

const DIRECTIONS = { true: "descending", false: "ascending" } as const;

export const SortedTable = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly columns: ReadonlyArray<Column>;
    readonly sort?: Sort;
    /** Left out where no column sorts, or too few rows to order. */
    readonly onSort?: (by: string) => M;
    readonly rows: C;
    readonly layout?: "stacked" | "columns" | "bodies";
    readonly className?: string;
  },
) => {
  const { layout = "stacked", sort = null, onSort } = options;
  const stacked = layout === "stacked";
  const compact = stacked && onSort !== undefined;
  return h.table
    .class(
      cn(
        "w-full border-collapse text-sm",
        stacked && "table-fixed @max-2xl/group:block",
        compact && "@max-2xl/group:compact-sort",
        options.className,
      ),
    )
    .attr("aria-label", options.label)
    .children(
      h.thead
        .class(
          layout !== "columns" && "border-b",
          stacked && (compact ? "@max-2xl/group:border-b-0" : "@max-2xl/group:sr-only"),
        )
        .children(
          h.tr.children(
            options.columns.map(
              ({ id, label, sorts = false, hidden = false, end = false, className }) => {
                const sortable = sorts && onSort !== undefined;
                const direction =
                  sort?.by === id ? DIRECTIONS[sort.descending ? "true" : "false"] : "none";
                return h.th
                  .key(id)
                  .class(
                    cn(
                      "column-head cell-inset text-left whitespace-nowrap",
                      layout === "columns" &&
                        "sticky top-screen z-10 bg-card after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:border-b after:border-border phone:in-[[data-panel-page]]:bg-background",
                      end && "text-right",
                      compact && (sortable ? "relative" : "@max-2xl/group:sr-only"),
                      className,
                    ),
                  )
                  .attrs({ scope: "col", "aria-sort": sortable ? direction : undefined })
                  .children(
                    sortable
                      ? h.button
                          .class(
                            "-mx-1.5 inline-flex h-7 items-center gap-1 rounded-sm px-1.5 focus-ring hover:bg-accent/60 hover:text-foreground",
                            // In a compact head the whole cell is the target.
                            !compact && "touch-target relative",
                            end && "flex-row-reverse",
                            direction !== "none" && "text-foreground",
                          )
                          .attr("type", "button")
                          .on("click", onSort(id))
                          .children(
                            label,
                            Icon(
                              h,
                              SORT_GLYPHS[direction],
                              cn("size-3", direction === "none" && "opacity-40"),
                            ),
                          )
                      : h.span.class(hidden && "sr-only").children(label),
                  );
              },
            ),
          ),
        ),
      layout === "bodies"
        ? options.rows
        : h.tbody.class("isolate", stacked && "@max-2xl/group:block").children(options.rows),
    );
};

export const COLUMN_ROW =
  "relative border-b border-border/60 last:border-b-0 hover:bg-accent/40 motion-safe:transition-colors";

export const TABLE_ROW =
  "relative border-b border-border/60 last:border-b-0 hover:bg-accent/40 motion-safe:transition-colors @max-2xl/group:grid @max-2xl/group:grid-cols-[minmax(0,1fr)_auto] @max-2xl/group:gap-y-1 @max-2xl/group:px-4 @max-2xl/group:py-2.5";

export const TABLE_CELL =
  "h-12 min-w-0 cell-inset first:pl-4 last:pr-4 @max-2xl/group:h-auto @max-2xl/group:px-0! @max-2xl/group:col-start-1";

export const TABLE_ACTIONS =
  "h-12 cell-inset pr-4 text-right @max-2xl/group:col-start-2 @max-2xl/group:row-span-4 @max-2xl/group:row-start-1 @max-2xl/group:h-auto @max-2xl/group:self-center @max-2xl/group:px-0!";
