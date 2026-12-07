import type { CSSProperties } from "react";

import { cn } from "./cn.ts";

const HATCH: CSSProperties = {
  backgroundImage:
    "repeating-linear-gradient(135deg, color-mix(in oklab, var(--muted-foreground) 30%, transparent) 0 1px, transparent 1px 4px)",
};

export function Bar({ part, className }: { readonly part: number; readonly className?: string }) {
  return (
    <span
      className={cn("relative block h-1.5 overflow-hidden rounded-full bg-muted/40", className)}
      style={HATCH}
      aria-hidden
    >
      <span
        className={cn(
          "absolute inset-y-0 left-0 rounded-full",
          part > 0.8 ? "bg-warning" : "bg-foreground/80",
        )}
        style={{ width: `${Math.min(100, part * 100)}%` }}
      />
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
