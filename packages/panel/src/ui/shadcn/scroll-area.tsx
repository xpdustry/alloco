"use client";

import { ScrollArea as ScrollAreaPrimitive } from "@base-ui/react/scroll-area";

import { cn } from "../cn.ts";

function ScrollBar({
  className,
  orientation = "vertical",
  ...props
}: ScrollAreaPrimitive.Scrollbar.Props) {
  return (
    <ScrollAreaPrimitive.Scrollbar
      data-slot="scroll-area-scrollbar"
      data-orientation={orientation}
      orientation={orientation}
      className={cn(
        "flex touch-none select-none motion-safe:transition-opacity pointer-coarse:pointer-events-none pointer-coarse:opacity-0 pointer-coarse:data-scrolling:opacity-100 data-horizontal:h-(--scroll-target) data-horizontal:flex-col data-vertical:h-full data-vertical:w-(--scroll-target)",
        className,
      )}
      {...props}
    >
      <ScrollAreaPrimitive.Thumb
        data-slot="scroll-area-thumb"
        className="relative flex-1 motion-safe:transition-colors"
      />
    </ScrollAreaPrimitive.Scrollbar>
  );
}

export { ScrollBar };
