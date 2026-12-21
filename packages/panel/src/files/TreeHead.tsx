import { ChevronLeft, Eye, EyeOff, FilePen, KeyRound, ListChevronsDownUp, Pin } from "lucide-react";
import type { ReactNode } from "react";

import { PaneBar } from "../ui/Card.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { countsOf, FILTERS, type Filter, type Notable } from "./notable.ts";
import { HideExplorer } from "./TreeToggle.tsx";

const FILTER_LOOKS: Readonly<
  Record<Exclude<Filter, "all">, { readonly icon: ReactNode; readonly label: string }>
> = {
  pinned: { icon: <Pin />, label: "pinned files" },
  managed: { icon: <FilePen />, label: "managed files" },
  keys: { icon: <KeyRound />, label: "files with managed keys" },
};

export function Filters({
  notables,
  filter,
  onFilter,
}: {
  readonly notables: ReadonlyMap<string, Notable>;
  readonly filter: Filter;
  readonly onFilter: (filter: Filter) => void;
}) {
  const counts = countsOf(notables);
  return (
    // Alone on a row, they answer a finger without reaching into the bar above.
    <span className="ml-auto flex flex-wrap items-center gap-0.5 pointer-coarse:min-h-11">
      {FILTERS.filter((each) => counts[each] > 0 || filter === each).map((each) => (
        <Tooltip key={each}>
          <TooltipTrigger
            render={
              <Button
                size="xs"
                variant={filter === each ? "secondary" : "ghost"}
                aria-pressed={filter === each}
                aria-label={`Show only ${FILTER_LOOKS[each].label} (${counts[each]})`}
                // Count chips are narrower than a fingertip; widen them so neighbours keep a 44 px pitch.
                className="px-1 font-mono tabular-nums pointer-coarse:min-w-11"
                onClick={() => onFilter(filter === each ? "all" : each)}
              />
            }
          >
            {FILTER_LOOKS[each].icon}
            {counts[each]}
          </TooltipTrigger>
          <TooltipContent>
            {filter === each ? "Show all files" : `Show only ${FILTER_LOOKS[each].label}`}
          </TooltipContent>
        </Tooltip>
      ))}
    </span>
  );
}

export function TreeHead({
  needle,
  filters,
  actions,
  dotted,
  onNeedle,
  onDotted,
  onFold,
  onHide,
  onReturn,
}: {
  readonly needle: string;
  readonly filters: ReactNode;
  readonly actions: ReactNode;
  readonly dotted: boolean;
  readonly onNeedle: (needle: string) => void;
  readonly onDotted: (dotted: boolean) => void;
  readonly onFold: () => void;
  readonly onHide: () => void;
  readonly onReturn: () => void;
}) {
  return (
    <>
      <PaneBar className="gap-1 phone:gap-0">
        <Button
          size="toolbar-icon"
          variant="ghost"
          className="@xl/files:hidden"
          aria-label="Return to current file or folder"
          onClick={onReturn}
        >
          <ChevronLeft />
        </Button>
        <QuickFilter
          label="Find a file in open folders"
          placeholder="Find a file"
          className="flex-1"
          value={needle}
          onChange={onNeedle}
        />
        {actions}
      </PaneBar>
      <div className="flex min-h-9 shrink-0 flex-wrap items-center justify-end gap-x-1 border-b pr-2 pl-3 text-xs text-muted-foreground pointer-coarse:min-h-11 phone:pr-1 phone:pl-4">
        <span className="font-medium">Explorer</span>
        {filters}
        {/* As tall as its buttons answer, so the filters can wrap to a row of their own above it. */}
        <div className="flex items-center gap-1 pointer-coarse:min-h-11 pointer-coarse:gap-2">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant={dotted ? "secondary" : "ghost"}
                  size="icon-sm"
                  aria-label="Show hidden files"
                  aria-pressed={dotted}
                  onClick={() => onDotted(!dotted)}
                />
              }
            >
              {dotted ? <Eye /> : <EyeOff />}
            </TooltipTrigger>
            <TooltipContent>{dotted ? "Hide hidden files" : "Show hidden files"}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Collapse all folders"
                  onClick={onFold}
                />
              }
            >
              <ListChevronsDownUp />
            </TooltipTrigger>
            <TooltipContent>Collapse all folders</TooltipContent>
          </Tooltip>
          <HideExplorer onHide={onHide} />
        </div>
      </div>
    </>
  );
}
