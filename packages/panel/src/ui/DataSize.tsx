import { Bytes } from "@alloco/contract/pure";

import { cn } from "./cn.ts";
import { Tooltip } from "./Tooltip.tsx";

/** Like Time, show a compact reading with the exact value on hover. */
export function DataSize({
  bytes,
  className,
}: {
  readonly bytes: number;
  readonly className?: string;
}) {
  const rounded = bytes >= Bytes.KiB;
  return (
    <Tooltip content={rounded ? `${bytes.toLocaleString("en")} bytes` : null}>
      <span
        className={cn(
          "whitespace-nowrap tabular-nums",
          rounded &&
            "cursor-help underline decoration-muted-foreground/50 decoration-dotted underline-offset-4",
          className,
        )}
      >
        {Bytes.format(bytes)}
      </span>
    </Tooltip>
  );
}
