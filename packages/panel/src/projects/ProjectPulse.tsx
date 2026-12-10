import { Bytes } from "@alloco/contract/pure";
import { ArrowDown } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "../ui/cn.ts";
import { Bar, cores, cpuFigure, SplitBar, usageValueTone } from "../ui/Usage.tsx";
import { Throughput } from "../units/ServerCard.tsx";
import {
  formatPair,
  formatRate,
  shareOf,
  type ProjectPulse,
  type SortKey,
} from "../units/telemetry.ts";

const percent = (part: number) => `${Math.round(part * 100)}%`;

function Kpi({
  label,
  value,
  valueClassName,
  bar,
  sub,
  active,
  onClick,
}: {
  readonly label: string;
  readonly value: string;
  readonly valueClassName?: string | undefined;
  readonly bar: ReactNode;
  readonly sub: ReactNode;
  readonly active: boolean;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "flex min-w-0 cursor-pointer flex-col gap-2 rounded-xl bg-card px-4 py-3 text-left focus-ring ring-1 ring-foreground/10 transition hover:ring-foreground/20",
        active && "ring-foreground/60 hover:ring-foreground/70",
      )}
    >
      <span className="flex min-w-0 items-baseline justify-between gap-3">
        <span className="flex items-center gap-1 text-xs font-medium text-muted-foreground">
          {label}
          {active ? <ArrowDown aria-hidden className="size-3 text-foreground" /> : null}
        </span>
        <span
          className={cn(
            "truncate font-mono text-base font-semibold tracking-tight tabular-nums",
            valueClassName,
          )}
        >
          {value}
        </span>
      </span>
      {bar}
      <span className="truncate font-mono text-2xs text-muted-foreground tabular-nums">{sub}</span>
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
  const { rxBytesPerSec, txBytesPerSec } = pulse.rate;
  return (
    <div className="@container" role="group" aria-label="Sort servers">
      <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-3">
        <Kpi
          label="Project CPU"
          value={percent(cpu)}
          valueClassName={usageValueTone(cpu)}
          bar={<Bar part={cpu} className="h-2" />}
          sub={`${cpuFigure(pulse.cpu.used)} / ${cores(pulse.cpu.held)}`}
          active={sort === "cpu"}
          onClick={toggle("cpu")}
        />
        <Kpi
          label="Project memory"
          value={percent(memory)}
          valueClassName={usageValueTone(memory)}
          bar={<Bar part={memory} className="h-2" />}
          sub={formatPair(Bytes.format(pulse.memory.used), Bytes.format(pulse.memory.held))}
          active={sort === "memory"}
          onClick={toggle("memory")}
        />
        <Kpi
          label="Network I/O"
          value={formatRate(rxBytesPerSec + txBytesPerSec)}
          bar={<SplitBar first={rxBytesPerSec} second={txBytesPerSec} className="h-2" />}
          sub={<Throughput rate={pulse.rate} />}
          active={sort === "network"}
          onClick={toggle("network")}
        />
      </div>
    </div>
  );
}
