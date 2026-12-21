import type { ReactNode } from "react";

import { cn } from "./cn.ts";

/** An icon on a tint of its own ink: `--tile`, which a settings page sets to its scope's colour. */
export function Tile({
  className,
  children,
}: {
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <span
      aria-hidden
      data-slot="tile"
      className={cn(
        "grid size-8 shrink-0 place-items-center rounded-lg tile-ink [&_svg]:size-4.5",
        className,
      )}
    >
      {children}
    </span>
  );
}
