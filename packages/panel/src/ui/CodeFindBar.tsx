import { CaseSensitive, ChevronDown, ChevronRight, ChevronUp, Regex, X } from "lucide-react";
import type { KeyboardEvent, ReactNode } from "react";

import { Button } from "./Button.tsx";
import { cn } from "./cn.ts";
import { findKeyAction, type FindAction } from "./codeSearch.ts";
import { Input } from "./Field.tsx";
import { Kbd } from "./shadcn/kbd.tsx";
import { Tooltip } from "./Tooltip.tsx";

export interface Find {
  readonly search: string;
  readonly replace: string;
  readonly caseSensitive: boolean;
  readonly regexp: boolean;
  readonly replacing: boolean;
}

export const NO_FIND: Find = {
  search: "",
  replace: "",
  caseSensitive: false,
  regexp: false,
  replacing: false,
};

const FIELD = "h-6 px-2 font-mono text-xs md:text-xs";

function BarButton({
  label,
  hint,
  pressed,
  onClick,
  children,
}: {
  readonly label: string;
  readonly hint?: string;
  readonly pressed?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip
      content={
        <span className="flex items-center gap-1.5">
          {label}
          {hint === undefined ? null : <Kbd>{hint}</Kbd>}
        </span>
      }
    >
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={label}
        aria-pressed={pressed}
        className="text-muted-foreground hover:text-foreground aria-pressed:border-ring/60 aria-pressed:bg-accent aria-pressed:text-foreground"
        // Keep focus in the find input so pressing Enter continues stepping through matches.
        onMouseDown={(event) => event.preventDefault()}
        onClick={onClick}
      >
        {children}
      </Button>
    </Tooltip>
  );
}

export function CodeFindBar({
  find,
  status,
  readOnly,
  focusKey,
  onFind,
  onAction,
}: {
  readonly find: Find;
  readonly status: { readonly text: string; readonly invalid: boolean } | null;
  readonly readOnly: boolean;
  readonly focusKey: number;
  readonly onFind: (find: Find) => void;
  readonly onAction: (action: FindAction) => void;
}) {
  const replacing = find.replacing && !readOnly;
  const keyDown = (field: "find" | "replace") => (event: KeyboardEvent<HTMLInputElement>) => {
    const action = findKeyAction(event, field);
    if (action === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (action === "select") event.currentTarget.select();
    else onAction(action);
  };
  return (
    <div
      role="search"
      aria-label="Find in text"
      className="absolute top-1.5 right-3 left-1.5 z-10 flex flex-col gap-1 rounded-lg border border-input/80 bg-popover p-1 font-sans text-popover-foreground shadow-lg @lg:left-auto @lg:w-md"
    >
      <div className="flex items-center gap-0.5">
        {readOnly ? null : (
          <BarButton
            label={replacing ? "Hide replace" : "Show replace"}
            hint="Ctrl+H"
            onClick={() => onAction("toggleReplace")}
          >
            <ChevronRight
              className={cn("motion-safe:transition-transform", replacing && "rotate-90")}
            />
          </BarButton>
        )}
        <div className="relative min-w-0 flex-1">
          <Input
            key={focusKey}
            autoFocus
            aria-label="Find"
            placeholder="Find"
            spellCheck={false}
            autoComplete="off"
            className={cn(FIELD, "pr-18")}
            value={find.search}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => onFind({ ...find, search: event.target.value })}
            onKeyDown={keyDown("find")}
          />
          {status === null ? null : (
            <span
              aria-live="polite"
              className={cn(
                "pointer-events-none absolute inset-y-0 right-2 flex items-center text-2xs text-muted-foreground tabular-nums",
                status.invalid && "text-destructive-foreground",
              )}
            >
              {status.text}
            </span>
          )}
        </div>
        <BarButton
          label="Match case"
          hint="Alt+C"
          pressed={find.caseSensitive}
          onClick={() => onAction("toggleCase")}
        >
          <CaseSensitive />
        </BarButton>
        <BarButton
          label="Regular expression"
          hint="Alt+R"
          pressed={find.regexp}
          onClick={() => onAction("toggleRegexp")}
        >
          <Regex />
        </BarButton>
        <BarButton label="Previous match" hint="Shift+Enter" onClick={() => onAction("previous")}>
          <ChevronUp />
        </BarButton>
        <BarButton label="Next match" hint="Enter" onClick={() => onAction("next")}>
          <ChevronDown />
        </BarButton>
        <BarButton label="Close" hint="Esc" onClick={() => onAction("close")}>
          <X />
        </BarButton>
      </div>
      {replacing ? (
        <div className="flex items-center gap-0.5 pl-6.5">
          <Input
            aria-label="Replace"
            placeholder="Replace"
            spellCheck={false}
            autoComplete="off"
            className={cn(FIELD, "flex-1")}
            value={find.replace}
            onChange={(event) => onFind({ ...find, replace: event.target.value })}
            onKeyDown={keyDown("replace")}
          />
          <Button variant="ghost" size="xs" onClick={() => onAction("replace")}>
            Replace
          </Button>
          <Button variant="ghost" size="xs" onClick={() => onAction("replaceAll")}>
            All
          </Button>
        </div>
      ) : null}
    </div>
  );
}
