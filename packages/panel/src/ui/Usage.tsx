import type { CSSProperties } from "react";

import { cn } from "./cn.ts";

const HATCH: CSSProperties = {
  backgroundImage:
    "repeating-linear-gradient(135deg, color-mix(in oklab, var(--muted-foreground) 30%, transparent) 0 1px, transparent 1px 4px)",
};

const usageBarTone = (part: number) => {
  if (part >= 0.9) return "bg-destructive";
  if (part >= 0.75) return "bg-warning";
  return "bg-success";
};

export const usageValueTone = (part: number) => {
  if (part >= 0.9) return "text-destructive-foreground";
  if (part >= 0.75) return "text-warning-foreground";
  return undefined;
};

export function Bar({ part, className }: { readonly part: number; readonly className?: string }) {
  return (
    <span
      className={cn("relative block h-1.5 overflow-hidden rounded-full bg-muted/40", className)}
      style={HATCH}
      aria-hidden
    >
      <span
        className={cn("absolute inset-y-0 left-0 rounded-full", usageBarTone(part))}
        style={{ width: `${Math.min(100, Math.max(0, part) * 100)}%` }}
      />
    </span>
  );
}

/** Two-way proportion bar on the same hatched track, e.g. inbound vs outbound throughput. */
export function SplitBar({
  first,
  second,
  firstClassName = "bg-chart-4",
  secondClassName = "bg-chart-5",
  className,
}: {
  readonly first: number;
  readonly second: number;
  readonly firstClassName?: string;
  readonly secondClassName?: string;
  readonly className?: string;
}) {
  const total = first + second;
  const firstPct = total > 0 ? (first / total) * 100 : 0;
  const secondPct = total > 0 ? (second / total) * 100 : 0;
  return (
    <span
      className={cn(
        "relative flex h-1.5 gap-0.5 overflow-hidden rounded-full bg-muted/40",
        className,
      )}
      style={HATCH}
      aria-hidden
    >
      {firstPct > 0 ? (
        <span
          className={cn(
            "h-full rounded-l-full",
            secondPct === 0 && "rounded-r-full",
            firstClassName,
          )}
          style={{ width: `${firstPct}%` }}
        />
      ) : null}
      {secondPct > 0 ? (
        <span
          className={cn(
            "h-full rounded-r-full",
            firstPct === 0 && "rounded-l-full",
            secondClassName,
          )}
          style={{ width: `${secondPct}%` }}
        />
      ) : null}
    </span>
  );
}

export const cpuFigure = (cores: number) => `${Number(cores.toFixed(1))}`;

export function Total({
  label,
  used,
  held,
  format,
}: {
  readonly label: string;
  readonly used: number;
  readonly held: number;
  readonly format: (value: number) => string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 font-mono text-2xs tabular-nums">
      <span className="flex justify-between gap-2 whitespace-nowrap">
        <span className="text-muted-foreground">{label}</span>
        <span className="truncate">
          {held > 0 ? (
            <>
              {format(used)}
              <span className="text-muted-foreground"> / {format(held)}</span>
            </>
          ) : (
            <span className="text-muted-foreground">Off</span>
          )}
        </span>
      </span>
      <Bar part={held > 0 ? used / held : 0} className="h-2" />
    </div>
  );
}

const coreCount = (value: number) => String(Number(value.toFixed(2)));

export const cores = (value: number) => {
  const count = coreCount(value);
  return `${count} ${count === "1" ? "core" : "cores"}`;
};
