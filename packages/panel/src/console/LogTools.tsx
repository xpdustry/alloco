import {
  ArrowDownToLine,
  Check,
  Clock,
  Copy,
  Ellipsis,
  Eraser,
  Pause,
  Pin,
  PinOff,
  WrapText,
} from "lucide-react";
import type { ReactNode } from "react";

import type { Schemas } from "../api/client.ts";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { copy } from "../ui/CopyButton.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { useDisplayed } from "../ui/useDisplayed.ts";
import { logsText } from "../units/runs.ts";
import { LogFind, type LogSearch } from "./LogFind.tsx";
import { LogToggles, ViewToggle, type LogLook } from "./LogView.tsx";

interface LiveControls {
  readonly follow: boolean;
  readonly onFollow: (follow: boolean) => void;
  readonly onClear: () => void;
  readonly pinned: boolean;
  readonly togglePin: () => void;
}

function Options({
  compact,
  look,
  lines,
  live,
}: {
  readonly compact: boolean;
  readonly look: LogLook;
  readonly lines: ReadonlyArray<Schemas["ConsoleLine"]>;
  readonly live: LiveControls | undefined;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            className="pointer-coarse:size-10"
            aria-label="Log options"
          />
        }
      >
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-48 pointer-coarse:[&>[data-slot=dropdown-menu-item]]:min-h-10"
      >
        {compact ? (
          <>
            <DropdownMenuItem
              role="menuitemcheckbox"
              aria-checked={look.wrap}
              onClick={look.toggleWrap}
            >
              <WrapText /> Wrap long lines {look.wrap ? <Check className="ml-auto" /> : null}
            </DropdownMenuItem>
            <DropdownMenuItem
              role="menuitemcheckbox"
              aria-checked={look.stamps}
              onClick={look.toggleStamps}
            >
              <Clock /> Show timestamps {look.stamps ? <Check className="ml-auto" /> : null}
            </DropdownMenuItem>
          </>
        ) : null}
        {live === undefined ? null : (
          <DropdownMenuItem onClick={live.togglePin}>
            {live.pinned ? (
              <>
                <PinOff /> Unpin from overview
              </>
            ) : (
              <>
                <Pin /> Pin to overview
              </>
            )}
          </DropdownMenuItem>
        )}
        {compact || live !== undefined ? <DropdownMenuSeparator /> : null}
        <DropdownMenuItem
          disabled={lines.length === 0}
          onClick={() => void copy(logsText(lines), "Logs", () => {})}
        >
          <Copy /> Copy logs
        </DropdownMenuItem>
        {live === undefined ? null : (
          <DropdownMenuItem disabled={lines.length === 0} onClick={live.onClear}>
            <Eraser /> Clear view
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function LogTools({
  look,
  search,
  lines,
  live,
  children,
}: {
  readonly look: LogLook;
  readonly search: LogSearch;
  readonly lines: ReadonlyArray<Schemas["ConsoleLine"]>;
  readonly live?: LiveControls;
  readonly children: ReactNode;
}) {
  const toggles = useDisplayed();
  const hide = search.query !== null && "@max-2xl/log:hidden";
  return (
    <div className="@container/log shrink-0 border-b">
      <div className="flex min-h-11 items-center gap-1 px-2 py-1.5">
        <div className={cn("mr-auto flex min-w-0 items-center gap-1", hide)}>{children}</div>
        <LogFind search={search} />
        <div className={cn("flex items-center gap-1", hide)}>
          {live === undefined || search.query !== null ? null : (
            <ViewToggle
              pressed={!live.follow}
              label={live.follow ? "Pause scrolling" : "Follow output"}
              onToggle={() => live.onFollow(!live.follow)}
            >
              {live.follow ? <Pause /> : <ArrowDownToLine />}
            </ViewToggle>
          )}
          <div ref={toggles.ref} className="hidden items-center gap-1 @2xl/log:flex">
            <span className="mx-1 h-4 w-px bg-border" />
            <LogToggles look={look} />
          </div>
          <Options compact={!toggles.displayed} look={look} lines={lines} live={live} />
        </div>
      </div>
    </div>
  );
}
