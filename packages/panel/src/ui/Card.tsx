import type { ComponentProps } from "react";

import { cn } from "./cn.ts";
import { Card as Primitive, CardContent } from "./shadcn/card.tsx";

/** Rows and nothing else. What they are about stands above, in a `Group`. */
export function Card({ className, ...props }: ComponentProps<typeof Primitive>) {
  return <Primitive className={cn("gap-0 overflow-clip py-0", className)} {...props} />;
}

/** A tool that fills its card: a console, logs, files, an editor. A phone gives it the whole width. */
export function Pane({ className, ...props }: ComponentProps<typeof Primitive>) {
  return <Card className={cn("phone:in-[[data-panel-page]]:pane-bleed", className)} {...props} />;
}

/**
 * A pane's controls, in one bar across its top. The space beside the outer controls is the space
 * above them, on every pane, so it takes no padding from its caller.
 */
export function PaneBar({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="pane-bar"
      className={cn(
        "header-bar flex shrink-0 items-center gap-2 border-b desk:pointer-coarse:gap-y-3",
        className,
      )}
      {...props}
    />
  );
}

export function CardBody({ className, ...props }: ComponentProps<"div">) {
  return <CardContent className={cn("py-4", className)} {...props} />;
}
