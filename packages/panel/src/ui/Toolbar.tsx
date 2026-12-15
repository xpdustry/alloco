import type { ReactNode } from "react";

import { cn } from "./cn.ts";

/** Layout for independently focusable actions. Mixed controls keep a gap even on touch. */
export function Toolbar({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <div data-compact-toolbar="" className={cn("flex min-h-11 items-center gap-1", className)}>
      {children}
    </div>
  );
}
