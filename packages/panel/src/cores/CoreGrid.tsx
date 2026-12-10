import type { CSSProperties, ReactNode } from "react";

import { cn } from "../ui/cn.ts";
import { Tooltip } from "../ui/Tooltip.tsx";
import {
  condensed,
  describeCore,
  groupsOf,
  labelled,
  ROW_CORES,
  rowsOf,
  type Legend,
  type NodeCores,
  type Pinner,
} from "./coreMap.ts";

/** At least 20 px on a phone, as a tap target in a dense grid still needs. */
const cellSize = (count: number) =>
  condensed(count) ? "size-5 sm:size-6 text-[0.5625rem]" : "size-7 sm:size-8 text-2xs";

const CELL =
  "relative grid shrink-0 place-items-center overflow-hidden rounded-sm border font-mono leading-none tabular-nums outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring";

export const HATCHED: CSSProperties = {
  backgroundImage:
    "repeating-linear-gradient(135deg, color-mix(in oklab, var(--muted-foreground) 55%, transparent) 0 1.5px, transparent 1.5px 4px)",
};

/**
 * The node's cores, one block per physical core with its SMT siblings side by side, in rows of
 * sixteen logical cores so the numbers line up; a row too wide for the screen breaks into its
 * two halves of eight, which still line up. Each cell is drawn by `cell`.
 */
export function CoreGrid({
  cores,
  siblings,
  label,
  cell,
}: {
  /** The core IDs the node offers, ascending; they may skip. */
  readonly cores: ReadonlyArray<number>;
  readonly siblings: ReadonlyArray<ReadonlyArray<number>> | undefined;
  readonly label: string;
  readonly cell: (core: number, size: string) => ReactNode;
}) {
  const size = cellSize(cores.length);
  return (
    <div role="group" aria-label={label} className="flex flex-col gap-2.5">
      {rowsOf(groupsOf(cores, siblings)).map((row) => (
        <div key={row[0]?.[0]} className="flex flex-wrap gap-x-3 gap-y-1.5">
          {rowsOf(row, ROW_CORES / 2).map((half) => (
            <div key={half[0]?.[0]} className="flex shrink-0 gap-1.5">
              {half.map((group) => (
                <div
                  key={group[0]}
                  className={cn(
                    "flex gap-0.5",
                    group.length > 1 && "rounded-md bg-muted/50 p-0.5 ring-1 ring-border",
                  )}
                >
                  {group.map((core) => cell(core, size))}
                </div>
              ))}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** A core a server may be pinned to, pressed when it is; a dot marks one other servers hold. */
export function ToggleCell({
  core,
  count,
  size,
  on,
  others,
  onToggle,
}: {
  readonly core: number;
  readonly count: number;
  readonly size: string;
  readonly on: boolean;
  readonly others: ReadonlyArray<Pinner>;
  readonly onToggle: () => void;
}) {
  const held = others.length > 0 ? `, also pinned: ${othersText(others)}` : "";
  return (
    <Tooltip key={core} content={`Core ${core}${held}`}>
      <button
        type="button"
        aria-pressed={on}
        aria-label={`Core ${core}${held}`}
        onClick={onToggle}
        className={cn(
          CELL,
          size,
          on
            ? "border-primary bg-primary text-primary-foreground"
            : "border-border bg-background/60 text-muted-foreground hover:border-input hover:bg-accent hover:text-foreground",
        )}
      >
        {labelled(count, core) ? core : null}
        {others.length > 0 ? (
          <span
            aria-hidden
            className={cn(
              "absolute top-0.5 right-0.5 size-1.5 rounded-full",
              on ? "bg-attention-foreground" : "bg-attention",
            )}
          />
        ) : null}
      </button>
    </Tooltip>
  );
}

const othersText = (others: ReadonlyArray<Pinner>) =>
  others
    .map((pinner) => (pinner.kind === "unit" ? pinner.name : "another organisation"))
    .join(", ");

const bandOf = (pinner: Pinner, inks: ReadonlyMap<string, string>): CSSProperties => {
  if (pinner.kind === "hidden") return { ...HATCHED, backgroundColor: "var(--muted)" };
  const ink = inks.get(pinner.unitId) ?? "var(--muted-foreground)";
  return {
    backgroundColor: `color-mix(in oklab, ${ink} ${pinner.running ? 85 : 35}%, transparent)`,
  };
};

/** A core as the node map draws it: one stripe per server pinned there, ringed when oversubscribed. */
export function MapCell({
  use,
  count,
  size,
  inks,
  selected,
  onSelect,
}: {
  readonly use: NodeCores["cores"][number];
  readonly count: number;
  readonly size: string;
  readonly inks: ReadonlyMap<string, string>;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const pinned = use.pinned.length > 0;
  const solid = use.pinned.some((pinner) => pinner.kind === "unit" && pinner.running);
  const text = describeCore(use);
  return (
    <Tooltip key={use.core} content={text}>
      <button
        type="button"
        aria-label={text}
        aria-pressed={selected}
        onClick={onSelect}
        className={cn(
          CELL,
          size,
          pinned ? "border-transparent" : "border-border bg-background/60 text-muted-foreground",
          solid ? "text-background" : pinned && "text-foreground",
          use.oversubscribed && "ring-2 ring-destructive ring-offset-1 ring-offset-card",
          selected && "outline-2 outline-offset-2 outline-foreground outline-solid",
        )}
      >
        {pinned ? (
          <span aria-hidden className="absolute inset-0 flex flex-col">
            {bandKeys(use.pinned).map(([key, pinner]) => (
              <span key={key} className="min-h-0 flex-1" style={bandOf(pinner, inks)} />
            ))}
          </span>
        ) : null}
        <span className="relative font-medium">{labelled(count, use.core) ? use.core : null}</span>
      </button>
    </Tooltip>
  );
}

export const inksOf = (legend: ReadonlyArray<Legend>): ReadonlyMap<string, string> =>
  new Map(legend.map((entry) => [entry.unit.unitId, entry.ink]));

const bandKeys = (pinned: ReadonlyArray<Pinner>): ReadonlyArray<readonly [string, Pinner]> => {
  let hidden = 0;
  return pinned.map((pinner) =>
    pinner.kind === "unit" ? [pinner.unitId, pinner] : [`hidden-${hidden++}`, pinner],
  );
};
