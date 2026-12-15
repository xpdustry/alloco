/**
 * A full-height reader for one log, sliding in from the side (the whole screen on a phone). Forms
 * use `BottomSheet`; a log keeps the height to read in and the side panel's scroll position.
 */
import { useRef, type ReactNode } from "react";

import { cn } from "./cn.ts";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "./shadcn/sheet.tsx";

export function LogSheet({
  open,
  onOpenChange,
  title,
  status,
  description,
  footer,
  children,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: ReactNode;
  /** A badge beside the title, kept whole while a long title truncates. */
  readonly status?: ReactNode;
  /** Under the title, holding a `LogSheetDescription`; stays through the closing slide. */
  readonly description: ReactNode;
  /** Actions for this log, docked at the bottom. */
  readonly footer?: ReactNode;
  readonly children: ReactNode;
}) {
  // Focus the sheet itself: a focused toolbar button opens its tooltip, which takes the first
  // Escape, and on a phone a focus ring on Find reads like the keyboard is about to open.
  const sheet = useRef<HTMLDivElement>(null);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        ref={sheet}
        initialFocus={sheet}
        className="gap-0 outline-none data-[side=right]:w-full data-[side=right]:sm:max-w-3xl"
      >
        <SheetHeader className="shrink-0 pt-3 pr-12 pb-1">
          <SheetTitle className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate">{title}</span>
            {status}
          </SheetTitle>
        </SheetHeader>
        {description}
        {children}
        {footer !== undefined ? (
          <SheetFooter className="shrink-0 flex-row flex-wrap justify-end border-t max-md:mobile-dock md:py-3 max-md:[&_button]:min-h-11">
            {footer}
          </SheetFooter>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

/** The sheet's description, read with its title. Wraps on a phone; `className` adds a scroll cap. */
export function LogSheetDescription({
  className,
  children,
}: {
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <SheetDescription
      render={<div />}
      className={cn("flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs", className)}
    >
      {children}
    </SheetDescription>
  );
}

/** A line above the log about what it leaves out, such as earlier output that was cut. */
export function LogNotice({ children }: { readonly children: ReactNode }) {
  return <p className="shrink-0 border-b px-4 py-1 text-xs text-muted-foreground">{children}</p>;
}
