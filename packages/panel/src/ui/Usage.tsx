import type { CSSProperties } from "react";

import { cn } from "./cn.ts";

const HATCH: CSSProperties = {
  backgroundImage:
    "repeating-linear-gradient(135deg, color-mix(in oklab, var(--muted-foreground) 30%, transparent) 0 1px, transparent 1px 4px)",
};

const usageBarTone = (part: number, quiet: boolean) => {
  if (part >= 0.9) return "bg-destructive";
  if (part >= 0.75) return "bg-warning";
  return quiet ? "bg-foreground/65" : "bg-success";
};

export const usageValueTone = (part: number) => {
  if (part >= 0.9) return "text-destructive-foreground";
  if (part >= 0.75) return "text-warning-foreground";
  return undefined;
};

export function Bar({
  part,
  className,
  quiet = false,
  fill,
}: {
  readonly part: number;
  /** One colour however full, where full is no alarm. */
  readonly fill?: string;
  readonly className?: string;
  readonly quiet?: boolean;
}) {
  // Avoid animating bar fill every 2 s across dozens of rows; snapping keeps the bar in sync with
  // its numeric label and avoids continuous compositor/layout churn in Firefox.
  const clamped = Number.isFinite(part) ? Math.min(1, Math.max(0, part)) : 0;
  const fillPercent = Math.round(clamped * 200) / 2;
  return (
    <span
      className={cn("relative block h-1.5 overflow-hidden rounded-full bg-muted/40", className)}
      data-usage-bar=""
      style={quiet ? undefined : HATCH}
      aria-hidden
    >
      <span
        className={cn(
          "absolute inset-0 rounded-full transition-colors",
          fill ?? usageBarTone(part, quiet),
        )}
        style={{ transform: `translateX(${fillPercent - 100}%)` }}
      />
    </span>
  );
}

export const cpuFigure = (cores: number) => `${Number(cores.toFixed(1))}`;

export function Total({
  label,
  used,
  held,
  detail,
}: {
  readonly label: string;
  readonly used: number;
  readonly held: number;
  readonly detail: string;
}) {
  const part = held > 0 ? used / held : 0;
  return (
    <div className="flex min-w-0 flex-col gap-1 text-xs tabular-nums">
      <span className="flex items-center justify-between gap-1">
        <span className="text-muted-foreground">{label}</span>
        <span className={cn("font-mono", usageValueTone(part))}>
          {held > 0 ? `${Math.round(part * 100)}%` : "Off"}
        </span>
      </span>
      <Bar part={part} quiet className="h-1 bg-foreground/15" />
      {held > 0 ? <span className="text-2xs text-muted-foreground">{detail}</span> : null}
    </div>
  );
}

const coreCount = (value: number) => String(Number(value.toFixed(2)));

export const cores = (value: number) => {
  const count = coreCount(value);
  return `${count} ${count === "1" ? "core" : "cores"}`;
};
