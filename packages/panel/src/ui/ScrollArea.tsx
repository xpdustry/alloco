import { ScrollArea as Primitive } from "@base-ui/react/scroll-area";
import type { CSSProperties, ReactNode, RefObject, UIEventHandler } from "react";

import { cn } from "./cn.ts";
import { ScrollBar } from "./shadcn/scroll-area.tsx";

type ScrollAxis = "y" | "x" | "both";

const VIEWPORT_OVERFLOW: Readonly<Record<ScrollAxis, string>> = {
  y: "overflow-x-hidden!",
  x: "overflow-y-hidden!",
  both: "",
};

const CONTENT_LAYOUT: Readonly<Record<ScrollAxis, string>> = {
  y: "min-h-full min-w-0",
  x: "w-fit min-w-full",
  both: "min-h-full w-fit min-w-full",
};

export function ScrollArea({
  axis = "y",
  className,
  viewportClassName,
  viewportRef,
  role,
  "aria-label": ariaLabel,
  "aria-live": ariaLive,
  tabIndex,
  style,
  onScroll,
  children,
}: {
  readonly axis?: ScrollAxis;
  readonly className?: string;
  readonly viewportClassName?: string;
  readonly viewportRef?: RefObject<HTMLDivElement | null> | undefined;
  readonly role?: string;
  readonly "aria-label"?: string;
  readonly "aria-live"?: "off" | "polite" | "assertive";
  readonly tabIndex?: number;
  readonly style?: CSSProperties;
  readonly onScroll?: UIEventHandler<HTMLDivElement> | undefined;
  readonly children: ReactNode;
}) {
  return (
    <Primitive.Root
      data-slot="scroll-area"
      style={style}
      className={cn("relative flex min-h-0 min-w-0 flex-col overflow-hidden", className)}
    >
      <Primitive.Viewport
        ref={viewportRef}
        data-slot="scroll-area-viewport"
        role={role}
        aria-label={ariaLabel}
        aria-live={ariaLive}
        tabIndex={tabIndex}
        onScroll={onScroll}
        className={cn(
          // Keep sticky headers below the draggable thumbs, including at the top of a long list.
          "isolate min-h-0 w-full flex-1 focus-ring-inset",
          VIEWPORT_OVERFLOW[axis],
          viewportClassName,
        )}
      >
        {/* Base UI's Content part observes its own size so scrollbars track shrinking content; override its inline min-width: fit-content. */}
        <Primitive.Content className={CONTENT_LAYOUT[axis]} style={{ minWidth: undefined }}>
          {children}
        </Primitive.Content>
      </Primitive.Viewport>
      {axis === "x" ? null : <ScrollBar orientation="vertical" />}
      {axis === "y" ? null : <ScrollBar orientation="horizontal" />}
      <Primitive.Corner />
    </Primitive.Root>
  );
}
