/**
 * What every console-like view shares: the wrap and timestamp toggles (remembered per browser),
 * the follow toggle, the scroll area and the monospace line.
 */
import { Clock as ClockIcon } from "lucide-react";
import { useSyncExternalStore, type ReactNode, type RefObject, type UIEventHandler } from "react";

import type { Schemas } from "../api/client.ts";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { Clock } from "../ui/Time.tsx";

const KEYS = {
  wrap: "alloco:console:wrap",
  stamps: "alloco:console:timestamps",
} as const;

/** This session's toggles: they hold even when the browser refuses to save them. */
const unsaved = new Map<string, boolean>();

const stored = (key: string, fallback: boolean) => {
  const session = unsaved.get(key);
  if (session !== undefined) return session;
  try {
    const value = globalThis.localStorage.getItem(key);
    return value === null ? fallback : value === "on";
  } catch {
    return fallback;
  }
};

const listeners = new Set<() => void>();

const subscribe = (change: () => void) => {
  // Another tab saved a toggle: what it saved wins over this session's copy.
  const synced = (event: StorageEvent) => {
    if (event.key === null) unsaved.clear();
    else unsaved.delete(event.key);
    change();
  };
  listeners.add(change);
  globalThis.addEventListener("storage", synced);
  return () => {
    listeners.delete(change);
    globalThis.removeEventListener("storage", synced);
  };
};

const store = (key: string, on: boolean) => {
  unsaved.set(key, on);
  try {
    globalThis.localStorage.setItem(key, on ? "on" : "off");
  } catch {}
  for (const change of listeners) change();
};

const useFlag = (key: string, fallback: boolean) => {
  const on = useSyncExternalStore(
    subscribe,
    () => stored(key, fallback),
    () => fallback,
  );
  return [on, () => store(key, !on)] as const;
};

export const interactive = (unit: Schemas["Unit"]) =>
  unit.runtime.console ?? unit.config?.process?.console ?? unit.kind === "game";

export const useConsolePin = (unit: Schemas["Unit"]) =>
  useFlag(`alloco:console:overview:${unit.id}`, interactive(unit));

export interface LogLook {
  readonly wrap: boolean;
  readonly stamps: boolean;
  readonly toggleWrap: () => void;
  readonly toggleStamps: () => void;
}

/** Long lines wrap and timestamps show unless turned off, in every log view at once. */
export const useLogLook = (): LogLook => {
  const [wrap, toggleWrap] = useFlag(KEYS.wrap, true);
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
            size="icon-sm"
            className="pointer-coarse:size-10"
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

/** Same size either way: both labels share one grid cell, so pressing it moves nothing. */
export function FollowToggle({
  follow,
  onFollow,
}: {
  readonly follow: boolean;
  readonly onFollow: (follow: boolean) => void;
}) {
  return (
    <Button
      size="sm"
      variant={follow ? "secondary" : "ghost"}
      aria-pressed={follow}
      onClick={() => onFollow(!follow)}
    >
      <Icon name="arrowDown" />
      <span className="grid text-left">
        <span className={cn("col-start-1 row-start-1", !follow && "invisible")}>Following</span>
        <span className={cn("col-start-1 row-start-1", follow && "invisible")}>Follow</span>
      </span>
    </Button>
  );
}

/** Px from the bottom that still counts as reading the newest line. */
const NEAR_BOTTOM_PX = 24;

export const atBottom = (box: HTMLElement) =>
  box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_BOTTOM_PX;

/**
 * A log's scroll area. Not wrapping, long lines scroll sideways. `onLatest` adds a strip under
 * the lines with a button that jumps back to the newest one, so it never covers a line.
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
    <div className={cn("flex min-h-0 flex-col", compact && "py-2.5 sm:py-3", className)}>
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
          "font-mono text-xs leading-relaxed outline-none",
          compact ? "px-3 sm:px-4" : "px-2.5 py-3 sm:px-4",
        )}
      >
        {children}
      </ScrollArea>
      {onLatest === null || onLatest === undefined ? null : (
        <div className="flex shrink-0 justify-center border-t border-border/60 py-1">
          <Button
            size="xs"
            variant="secondary"
            className="rounded-full pointer-coarse:h-10 pointer-coarse:px-3"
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
  wrap,
  stamps,
  className,
  children,
}: {
  readonly at?: string | undefined;
  readonly wrap: boolean;
  readonly stamps: boolean;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-h-lh gap-2 sm:gap-3">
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
