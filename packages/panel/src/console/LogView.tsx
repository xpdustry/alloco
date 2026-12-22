/**
 * What every console-like view shares: the wrap and timestamp toggles (remembered per browser),
 * the scroll area and the monospace line.
 */
import { Clock as ClockIcon } from "lucide-react";
import type { ReactNode, RefObject, UIEventHandler } from "react";

import type { Schemas } from "../api/client.ts";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { Clock } from "../ui/Time.tsx";
import { useFlag } from "../ui/useFlag.ts";
import { consoleOf } from "./interactive.ts";

const KEYS = {
  wrap: "alloco_console_wrap",
  stamps: "alloco_console_timestamps",
} as const;

export const useConsolePin = (unit: Schemas["Unit"]) =>
  useFlag(`alloco_console_overview_${unit.id}`, consoleOf(unit).canType);

export interface LogLook {
  readonly wrap: boolean;
  readonly stamps: boolean;
  readonly toggleWrap: () => void;
  readonly toggleStamps: () => void;
}

/** Start with unwrapped lines and visible timestamps. Explicit preferences apply across log views. */
export const useLogLook = (): LogLook => {
  const [wrap, toggleWrap] = useFlag(KEYS.wrap, false);
  const [stamps, toggleStamps] = useFlag(KEYS.stamps, true);
  return { wrap, stamps, toggleWrap, toggleStamps };
};

export function ViewToggle({
  pressed,
  label,
  onToggle,
  children,
}: {
  readonly pressed: boolean;
  readonly label: string;
  readonly onToggle: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="toolbar-icon"
            variant={pressed ? "secondary" : "ghost"}
            aria-label={label}
            aria-pressed={pressed}
            onClick={onToggle}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/** The wrap toggle, and the timestamp toggle where lines carry a time. */
export function LogToggles({
  look,
  stamps = true,
}: {
  readonly look: LogLook;
  readonly stamps?: boolean;
}) {
  return (
    <>
      <ViewToggle pressed={look.wrap} label="Wrap long lines" onToggle={look.toggleWrap}>
        <Icon name="wrap" />
      </ViewToggle>
      {stamps ? (
        <ViewToggle pressed={look.stamps} label="Show timestamps" onToggle={look.toggleStamps}>
          <ClockIcon />
        </ViewToggle>
      ) : null}
    </>
  );
}

/** Px from the bottom that still counts as reading the newest line. */
const NEAR_BOTTOM_PX = 24;

export const atBottom = (box: HTMLElement) =>
  box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_BOTTOM_PX;

/**
 * A log's scroll area, fading out towards lines beyond it. Not wrapping, long lines scroll
 * sideways. `onLatest` floats a button over the faded end that jumps back to the newest line.
 */
export function LogArea({
  compact = false,
  wrap,
  label,
  viewportRef,
  onScroll,
  onLatest,
  className,
  children,
}: {
  readonly compact?: boolean;
  readonly wrap: boolean;
  readonly label: string;
  readonly viewportRef?: RefObject<HTMLDivElement | null>;
  readonly onScroll?: UIEventHandler<HTMLDivElement>;
  readonly onLatest?: (() => void) | null;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className={cn("relative flex min-h-0 flex-col", className)}>
      <ScrollArea
        axis={wrap ? "y" : "both"}
        viewportRef={viewportRef}
        role="log"
        aria-live="off"
        aria-label={label}
        tabIndex={0}
        onScroll={onScroll}
        className="min-h-0 flex-1"
        viewportClassName={cn(
          "fade-scroll py-3 font-mono text-xs leading-relaxed outline-none sm:px-4",
          compact ? "px-3" : "px-2.5",
        )}
      >
        {children}
      </ScrollArea>
      {onLatest === null || onLatest === undefined ? null : (
        <div className="pointer-events-none absolute inset-x-0 bottom-2 flex animate-in justify-center duration-200 fade-in slide-in-from-bottom-2 motion-reduce:animate-none">
          <Button
            size="xs"
            variant="secondary"
            className="pointer-events-auto rounded-full shadow-lg shadow-black/60 pointer-coarse:px-3"
            onClick={onLatest}
          >
            <Icon name="arrowDown" />
            Jump to latest
          </Button>
        </div>
      )}
    </div>
  );
}

/** One monospace log line: its time when it has one and timestamps show, then its text. */
export function LogLine({
  at,
  seq,
  wrap,
  stamps,
  className,
  children,
}: {
  readonly at?: string | undefined;
  /** Lets a view find the line again, e.g. to hold it in place as older lines load above. */
  readonly seq?: number | undefined;
  readonly wrap: boolean;
  readonly stamps: boolean;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <div data-seq={seq} className="flex min-h-lh gap-2 sm:gap-3">
      {stamps && at !== undefined ? (
        <Clock at={at} precision="seconds" className="shrink-0 text-muted-foreground select-none" />
      ) : null}
      <span
        className={cn(
          wrap ? "min-w-0 wrap-anywhere whitespace-pre-wrap" : "shrink-0 whitespace-pre",
          className,
        )}
      >
        {children}
      </span>
    </div>
  );
}
