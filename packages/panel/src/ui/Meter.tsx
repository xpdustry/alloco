import { cn } from "./cn.ts";

export function Meter({
  value,
  max,
  label,
  className,
}: {
  readonly value: number;
  readonly max: number;
  readonly label: string;
  readonly className?: string | undefined;
}) {
  const ratio = max > 0 ? Math.min(Math.max(value / max, 0), 1) : 0;
  const tone = ratio >= 0.95 ? "bg-destructive" : ratio >= 0.8 ? "bg-warning" : "bg-foreground/60";
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={value}
      className={cn("h-1.5 w-full overflow-hidden rounded-full bg-muted", className)}
    >
      <div
        className={cn("h-full rounded-full motion-safe:transition-all", tone)}
        style={{ width: `${ratio * 100}%` }}
      />
    </div>
  );
}
