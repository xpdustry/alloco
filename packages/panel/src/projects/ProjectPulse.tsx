import { ArrowDown, ArrowDownUp } from "lucide-react";
import { useId, type ReactNode } from "react";

import { cn } from "../ui/cn.ts";
import { cores, cpuFigure, usageValueTone } from "../ui/Usage.tsx";
import {
  formatMemory,
  formatPair,
  formatRate,
  shareOf,
  totalRate,
  type ProjectPulse,
  type SortKey,
} from "../units/telemetry.ts";

const percent = (part: number) => `${Math.round(part * 100)}%`;

function Kpi({
  label,
  coverage,
  value,
  valueClassName,
  detail,
  active,
  onClick,
}: {
  readonly label: string;
  readonly coverage: string | null;
  readonly value: string;
  readonly valueClassName?: string | undefined;
  readonly detail: ReactNode;
  readonly active: boolean;
  readonly onClick: () => void;
}) {
  const description = useId();
  const Arrow = active ? ArrowDown : ArrowDownUp;
  return (
    <button
      type="button"
      aria-label={`${label}, ${active ? "clear sort" : "sort servers highest first"}`}
      aria-describedby={description}
      aria-pressed={active}
      onClick={onClick}
      // oxlint-disable-next-line alloco/no-width-keyed-target-size -- a wide tile lays its reading out in a row and grows to 56px; it never shrinks the target.
      className={cn(
        "group flex min-w-0 cursor-pointer flex-col gap-1 rounded-lg px-2 py-2 text-left focus-ring transition-colors hover:bg-muted/50 max-[23rem]:py-1 max-[23rem]:first:pl-3 max-[23rem]:last:pr-3 phone:rounded-none phone:first:pl-4 phone:last:pr-4 phone:last:text-right desk:@xl:px-4 desk:@5xl:min-h-14 desk:@5xl:flex-row desk:@5xl:items-center desk:@5xl:gap-3 phone:last:[&>span:first-child]:justify-end",
        active && "bg-muted hover:bg-muted",
      )}
    >
      <span className="flex w-full items-center gap-1.5 text-xs font-medium text-muted-foreground desk:@5xl:w-auto desk:@5xl:shrink-0">
        {label}
        {coverage === null ? null : (
          <span className="text-2xs tabular-nums">
            {coverage}
            <span className="hidden @5xl:hidden desk:@lg:inline"> reporting</span>
          </span>
        )}
        <Arrow
          aria-hidden
          className={cn(
            "size-3 shrink-0",
            coverage !== null && "hidden @md:block",
            active ? "text-foreground" : "opacity-60 group-hover:opacity-100",
          )}
        />
      </span>
      <span
        id={description}
        className="flex w-full min-w-0 flex-col gap-x-2 tabular-nums @5xl:flex-row @5xl:items-center"
      >
        {coverage === null ? null : <span className="sr-only">{coverage} reporting, </span>}
        <span
          className={cn(
            "shrink-0 text-xs font-semibold tracking-tight whitespace-nowrap @sm:text-sm desk:@xs:text-sm desk:@md:text-lg",
            label === "Network" ? "@5xl:min-w-26" : "@5xl:min-w-12",
            valueClassName,
          )}
        >
          {value}
        </span>
        <span className="sr-only text-2xs text-muted-foreground @2xl:not-sr-only @3xl:text-xs @5xl:@max-6xl:text-2xs">
          {detail}
        </span>
      </span>
    </button>
  );
}

export function PulseStrip({
  pulse,
  sort,
  onSort,
}: {
  readonly pulse: ProjectPulse;
  readonly sort: SortKey | null;
  readonly onSort: (next: SortKey | null) => void;
}) {
  const toggle = (key: SortKey) => () => onSort(sort === key ? null : key);
  const cpu = shareOf(pulse.cpu);
  const memory = shareOf(pulse.memory);
  const { rate, active, reporting, reportingRate } = pulse;
  const off = active === 0;
  const awaitingSamples = reporting === 0;
  const coverage = (count: number) =>
    count === 0 || count === active ? null : `${count}/${active}`;
  return (
    <div
      role="group"
      aria-label="Sort servers"
      className="grid grid-cols-3 phone:divide-x phone:border-b phone:bg-card/50 desk:gap-1 desk:rounded-xl desk:bg-card desk:p-1 desk:ring-1 desk:ring-foreground/10"
    >
      <Kpi
        label="CPU"
        coverage={coverage(reporting)}
        value={off ? "Off" : awaitingSamples ? "–" : percent(cpu)}
        valueClassName={usageValueTone(cpu)}
        detail={
          off
            ? null
            : awaitingSamples
              ? "Awaiting samples"
              : `${cpuFigure(pulse.cpu.used)} / ${cores(pulse.cpu.held)}`
        }
        active={sort === "cpu"}
        onClick={toggle("cpu")}
      />
      <Kpi
        label="Memory"
        coverage={coverage(reporting)}
        value={off ? "Off" : awaitingSamples ? "–" : percent(memory)}
        valueClassName={usageValueTone(memory)}
        detail={
          off
            ? null
            : awaitingSamples
              ? "Awaiting samples"
              : formatPair(formatMemory(pulse.memory.used), formatMemory(pulse.memory.held))
        }
        active={sort === "memory"}
        onClick={toggle("memory")}
      />
      <Kpi
        label="Network"
        coverage={coverage(reportingRate)}
        value={off ? "Off" : rate === null ? "–" : formatRate(totalRate(rate))}
        detail={
          off ? null : rate === null ? (
            "Awaiting samples"
          ) : (
            <span className="flex flex-wrap gap-x-1.5 font-mono whitespace-nowrap tabular-nums @5xl:flex-col">
              <span>
                <span aria-hidden>↓ </span>
                <span className="sr-only">In </span>
                {formatRate(rate.rxBytesPerSec)}
              </span>
              <span>
                <span aria-hidden>↑ </span>
                <span className="sr-only">Out </span>
                {formatRate(rate.txBytesPerSec)}
              </span>
            </span>
          )
        }
        active={sort === "network"}
        onClick={toggle("network")}
      />
    </div>
  );
}
