/** Wraps the trigger in a <span>: disabled children ignore pointer events, so the span takes the hover, and focus on a child bubbles to it. */
import type { ReactNode } from "react";

import { cn } from "./cn.ts";
import { Tooltip as Root, TooltipContent, TooltipTrigger } from "./shadcn/tooltip.tsx";

const isEmpty = (content: ReactNode) => content === null || content === undefined || content === "";

export function Tooltip({
  content,
  children,
  className,
}: {
  readonly content: ReactNode;
  readonly children: ReactNode;
  readonly className?: string | undefined;
}) {
  if (isEmpty(content)) return children;
  return (
    <Root>
      <TooltipTrigger render={<span className={cn("inline-flex", className)} />}>
        {children}
      </TooltipTrigger>
      <TooltipContent>{content}</TooltipContent>
    </Root>
  );
}
