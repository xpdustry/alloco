import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.tsx";
import { Menu } from "../ui/Menu.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import type { VariableRow } from "./VariableTable.tsx";

export type Filter = "All" | "Server" | "Project" | "Overrides" | "Secrets";

const FILTERS: ReadonlyArray<Filter> = ["All", "Server", "Project", "Overrides", "Secrets"];

export const matchesFilter = (
  filter: Filter,
  source: VariableRow["source"],
  kind: VariableRow["variable"]["kind"],
) => {
  switch (filter) {
    case "All":
      return true;
    case "Secrets":
      return kind === "secret";
    case "Overrides":
      return source === "Override";
    case "Server":
    case "Project":
      return source === filter;
  }
};

export function VariableFilter({
  rows,
  query,
  filter,
  onQuery,
  onFilter,
}: {
  readonly rows: ReadonlyArray<VariableRow>;
  readonly query: string;
  readonly filter: Filter;
  readonly onQuery: (query: string) => void;
  readonly onFilter: (filter: Filter) => void;
}) {
  const options = FILTERS.map((key) => ({
    key,
    count: rows.filter((row) => matchesFilter(key, row.source, row.variable.kind)).length,
  })).filter(
    ({ key, count }) => key === "All" || key === filter || (count > 0 && count < rows.length),
  );
  return (
    <div className="flex min-w-0 items-center gap-2 @max-xl:order-last @max-xl:mb-1 @max-xl:basis-full">
      <QuickFilter
        label="Search variables"
        placeholder="Search names"
        className="flex-1 @xl:w-52 @xl:flex-initial"
        value={query}
        onChange={onQuery}
      />
      {options.length > 1 ? (
        <Menu
          label={`Filter variables, ${filter}`}
          // A raw menu trigger, not a Button, so it carries its own touch height.
          className={cn(
            "touch-target inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2 text-xs hover:bg-accent pointer-coarse:h-11",
            filter !== "All" && "border-primary/30 bg-primary/10 text-primary",
          )}
          align="end"
          trigger={
            <>
              <Icon name="sliders" className="size-3.5" />
              {filter}
              <Icon name="chevronDown" className="size-3.5" />
            </>
          }
          entries={options.map(({ key, count }) => ({
            key,
            label: (
              <span className="flex items-center justify-between gap-5">
                {key === "All" ? "All variables" : key}
                <span className="text-xs text-muted-foreground tabular-nums">{count}</span>
              </span>
            ),
            current: key === filter,
            onSelect: () => onFilter(key),
          }))}
        />
      ) : null}
    </div>
  );
}
