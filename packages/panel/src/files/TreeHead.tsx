import { Eye, EyeOff, FilePen, KeyRound, ListChevronsDownUp, Pin, Search } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../ui/shadcn/button.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/shadcn/input-group.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { countsOf, FILTERS, type Filter, type Notable } from "./notable.ts";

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
    <span className="ml-auto flex shrink-0 items-center gap-0.5">
      {FILTERS.filter((each) => counts[each] > 0 || filter === each).map((each) => (
        <Tooltip key={each}>
          <TooltipTrigger
            render={
              <Button
                size="xs"
                variant={filter === each ? "secondary" : "ghost"}
                aria-pressed={filter === each}
                aria-label={`Show only ${FILTER_LOOKS[each].label} (${counts[each]})`}
                className="font-mono tabular-nums"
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
}: {
  readonly needle: string;
  readonly filters: ReactNode;
  readonly actions: ReactNode;
  readonly dotted: boolean;
  readonly onNeedle: (needle: string) => void;
  readonly onDotted: (dotted: boolean) => void;
  readonly onFold: () => void;
}) {
  return (
    <>
      <div className="flex h-12 items-center gap-1 border-b px-2">
        <InputGroup className="h-8 border-transparent dark:bg-transparent">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput
            value={needle}
            onChange={(event) => onNeedle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") onNeedle("");
            }}
            placeholder="Find a file"
            aria-label="Find a file in open folders"
          />
        </InputGroup>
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
        {actions}
      </div>
      <div className="flex h-9 items-center gap-2 border-b px-4 text-xs">
        <span className="font-mono font-medium">/</span>
        {filters}
      </div>
    </>
  );
}
