import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type UIEvent } from "react";

import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { findKeyAction, formatMatches } from "../ui/codeSearch.ts";
import { observeScrollArea } from "../ui/scrollEdges.ts";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/shadcn/input-group.tsx";
import { Kbd } from "../ui/shadcn/kbd.tsx";
import { Tooltip as Hint, TooltipTrigger, TooltipContent } from "../ui/shadcn/tooltip.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { useDisplayed } from "../ui/useDisplayed.ts";
import { findLogs, indexOfMatch, type LogEntry, type Match } from "./logSearch.ts";
import { atBottom } from "./LogView.tsx";

export const useLogSearch = (lines: ReadonlyArray<LogEntry>) => {
  const [query, setQuery] = useState<string | null>(null);
  const [selected, select] = useState<Match>();
  const { hits, byLine, more } = findLogs(lines, query ?? "");
  const index = indexOfMatch(hits, selected);
  const current = hits[index];
  // Hold the same occurrence as lines arrive, including backfills before the current hit.
  if (current?.seq !== selected?.seq || current?.from !== selected?.from) select(current);
  return {
    query,
    byLine,
    current,
    caption: formatMatches({ total: hits.length, current: index + 1, more }),
    change: (value: string | null) => {
      setQuery(value);
      select(undefined);
    },
    step: (delta: number) => {
      if (hits.length) select(hits[(index + delta + hits.length) % hits.length]);
    },
  };
};

export type LogSearch = ReturnType<typeof useLogSearch>;

const reveal = (box: HTMLElement) => {
  const mark = box.querySelector("mark[aria-current]");
  if (mark === null) return;
  const target = mark.getBoundingClientRect();
  const area = box.getBoundingClientRect();
  box.scrollBy({
    top: target.top - area.top - (area.height - target.height) / 2,
    left: target.left < area.left || target.right > area.right ? target.left - area.left - 24 : 0,
  });
};

/**
 * Follow the tail until the reader scrolls away. A search temporarily owns the viewport.
 */
export const useLogViewport = (
  follow: boolean,
  onFollow: (follow: boolean) => void,
  search?: LogSearch,
  anchorNone = false,
) => {
  const viewportRef = useRef<HTMLDivElement>(null);
  const hit = search?.current;
  const searching = hit !== undefined;
  const pin = follow && !searching;
  const targetKey = hit === undefined ? null : `${hit.seq}/${hit.from}/${hit.to}`;
  const pinnedAt = useRef<number | null>(null);
  const lastHeight = useRef<number | null>(null);
  // A pinned log at its line cap drops a line for each it adds: scroll anchoring would hold the
  // oldest visible line in place and creep the view up, so it only anchors while the reader reads.
  const unanchored = anchorNone || pin;
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- disable browser scroll anchoring on mobile console and while pinned, so keyboard resize and tail pinning stay predictable.
  useLayoutEffect(() => {
    const box = viewportRef.current;
    if (box === null || !unanchored) return;
    box.style.overflowAnchor = "none";
    return () => {
      box.style.overflowAnchor = "";
    };
  }, [unanchored]);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- scroll before paint on resize and when a new line or search hit arrives.
  useLayoutEffect(() => {
    const box = viewportRef.current;
    if (box === null) return;
    if (targetKey !== null) {
      reveal(box);
      return observeScrollArea(box, () => reveal(box), false);
    }
    if (!pin) return;
    const pinToBottom = () => {
      box.scrollTop = box.scrollHeight;
      pinnedAt.current = box.scrollTop;
      lastHeight.current = box.clientHeight;
    };
    pinToBottom();
    return observeScrollArea(box, pinToBottom);
  }, [pin, targetKey]);
  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const box = event.currentTarget;
    if (pin && lastHeight.current !== null && box.clientHeight !== lastHeight.current) {
      box.scrollTop = box.scrollHeight;
      pinnedAt.current = box.scrollTop;
      lastHeight.current = box.clientHeight;
      return;
    }
    lastHeight.current = box.clientHeight;
    if (pin && box.scrollTop === pinnedAt.current) return;
    const bottom = atBottom(box);
    if (bottom !== follow) onFollow(bottom);
  };
  return { viewportRef, onScroll, searching };
};

export function LogFind({ search }: { readonly search: LogSearch }) {
  const caption = useDisplayed();
  const button = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const open = search.query !== null;
  const wasOpen = useRef(false);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- restore focus before the containing sheet handles the removed input.
  useLayoutEffect(() => {
    if (wasOpen.current && !open) button.current?.focus({ preventScroll: true });
    wasOpen.current = open;
  }, [open]);
  const close = () => search.change(null);
  const shortcut = useEffectEvent((event: KeyboardEvent) => {
    const target = event.target;
    if (
      event.defaultPrevented ||
      event.isComposing ||
      !(target instanceof HTMLElement) ||
      target.closest("[role=menu],[role=combobox]") ||
      target.closest("[role=dialog]") !== button.current?.closest("[role=dialog]")
    )
      return;
    const slash =
      event.key === "/" &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !target.isContentEditable &&
      !target.closest("input,textarea,select");
    const action = findKeyAction(event, "find");
    if (slash || action === "select") {
      if (open) {
        input.current?.focus();
        input.current?.select();
      } else search.change("");
    } else if (open && action === "close") {
      close();
    } else if (open && (action === "previous" || action === "next")) {
      if (event.key === "Enter" && target !== input.current) return;
      search.step(action === "previous" ? -1 : 1);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  });
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- handle Find inside the active log surface before Escape dismisses its sheet.
  useEffect(() => {
    const handle = (event: KeyboardEvent) => shortcut(event);
    globalThis.addEventListener("keydown", handle, true);
    return () => globalThis.removeEventListener("keydown", handle, true);
  }, []);
  return (
    <>
      <Hint disabled={open || caption.displayed}>
        <TooltipTrigger
          render={
            <Button
              ref={button}
              aria-label="Find in logs"
              aria-keyshortcuts="/ Control+f Meta+f"
              variant="ghost"
              size="toolbar-icon"
              className={cn(
                "text-muted-foreground @md/log:mx-0 @md/log:w-44 @md/log:justify-start @md/log:border-border @md/log:bg-background/50 @md/log:px-2 @md/log:text-xs @md/log:[&>span]:w-full @md/log:[&>span]:gap-2",
                open && "hidden",
              )}
              onClick={() => search.change("")}
            />
          }
        >
          <Search className="size-3.5" />
          <span ref={caption.ref} className="mr-auto hidden @md/log:inline">
            Find in logs
          </span>
          <Kbd className="hidden @md/log:inline-flex">/</Kbd>
        </TooltipTrigger>
        <TooltipContent>Find in logs</TooltipContent>
      </Hint>
      {open ? (
        <div
          className="flex min-w-0 flex-1 items-center gap-0.5 max-md:gap-0 @2xl/log:max-w-96 pointer-coarse:gap-0"
          role="search"
          aria-label="Log search"
        >
          <InputGroup className="h-8 min-w-0 flex-1">
            <InputGroupAddon className="max-sm:hidden">
              <Search />
            </InputGroupAddon>
            <InputGroupInput
              className="max-md:h-11 pointer-coarse:h-11"
              ref={input}
              autoFocus
              value={search.query ?? ""}
              placeholder="Find in logs"
              aria-label="Find in logs"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              enterKeyHint="search"
              onChange={(event) => search.change(event.target.value)}
            />
            {search.query ? (
              <InputGroupAddon
                align="inline-end"
                role="status"
                className="text-2xs whitespace-nowrap tabular-nums"
              >
                {search.caption}
              </InputGroupAddon>
            ) : null}
          </InputGroup>
          {([-1, 1] as const).map((delta) => {
            const label = delta < 0 ? "Previous match" : "Next match";
            return (
              <Tooltip
                key={delta}
                content={delta < 0 ? "Previous match (Shift+Enter)" : "Next match (Enter)"}
              >
                <Button
                  size="toolbar-icon"
                  variant="ghost"
                  aria-label={label}
                  disabled={!search.current}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => search.step(delta)}
                >
                  {delta < 0 ? <ChevronUp /> : <ChevronDown />}
                </Button>
              </Tooltip>
            );
          })}
          <Tooltip content="Close search (Esc)" className="ml-0.5 max-md:ml-0 pointer-coarse:ml-0">
            <Button size="toolbar-icon" variant="ghost" aria-label="Close search" onClick={close}>
              <X />
            </Button>
          </Tooltip>
        </div>
      ) : null}
    </>
  );
}
