/** Sorting for `Table`: the caller says how each sortable column orders its rows, and renders them in that order. */
import { useState } from "react";

export type SortValue = string | number | null;

export interface Sort {
  readonly by: string;
  readonly descending: boolean;
}

export interface Sorting {
  readonly sort: Sort | null;
  /** Labels of the columns that sort. */
  readonly columns: ReadonlyArray<string>;
  readonly toggle: (column: string) => void;
}

/** A header sorts ascending, then descending, then gives the rows back as they came. */
export const nextSort = (sort: Sort | null, by: string): Sort | null => {
  if (sort?.by !== by) return { by, descending: false };
  return sort.descending ? null : { by, descending: true };
};

const compare = (a: string | number, b: string | number) =>
  typeof a === "number" && typeof b === "number"
    ? a - b
    : String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });

/** Rows without a value stay last whichever way the rest run; ties keep the order they came in. */
export const sortedBy = <Row>(
  rows: ReadonlyArray<Row>,
  value: (row: Row) => SortValue,
  descending: boolean,
): ReadonlyArray<Row> =>
  rows.toSorted((left, right) => {
    const a = value(left);
    const b = value(right);
    if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
    return descending ? compare(b, a) : compare(a, b);
  });

export type SortValues<Row, K extends string = string> = Readonly<
  Partial<Record<K, (row: Row) => SortValue>>
>;

/** `values` maps a column's label to what its rows sort by; pass `sorting` to `Table` and render `rows`. */
export const useSorting = <Row, K extends string = string>(
  rows: ReadonlyArray<Row>,
  values: SortValues<Row, K>,
): { readonly rows: ReadonlyArray<Row>; readonly sorting: Sorting } => {
  const [sort, setSort] = useState<Sort | null>(null);
  const entries = Object.entries<((row: Row) => SortValue) | undefined>(values).flatMap(
    ([column, fn]) => (fn === undefined ? [] : ([[column, fn]] as const)),
  );
  const value = sort === null ? undefined : entries.find(([column]) => column === sort.by)?.[1];
  return {
    rows: sort === null || value === undefined ? rows : sortedBy(rows, value, sort.descending),
    sorting: {
      sort,
      columns: entries.map(([column]) => column),
      toggle: (column) => setSort(nextSort(sort, column)),
    },
  };
};
