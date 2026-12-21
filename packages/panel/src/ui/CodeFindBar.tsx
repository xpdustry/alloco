import { ArrowDown, ArrowUp, CaseSensitive, ChevronRight, Regex, X } from "lucide-react";
import type { KeyboardEvent, ReactElement, ReactNode } from "react";

import { Button } from "./Button.tsx";
import { cn } from "./cn.ts";
import { findKeyAction, type FindAction } from "./codeSearch.ts";
import { Disclosure } from "./Disclosure.tsx";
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

// 16px on phones: iOS zooms the page into a smaller field.
const FIELD = "h-8 px-2 font-mono text-base desk:text-xs";

function BarButton({
  label,
  hint,
  pressed,
  className,
  children,
  ...action
}: {
  readonly label: string;
  readonly hint?: string;
  readonly pressed?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
} & ({ readonly onClick: () => void } | { readonly render: ReactElement })) {
  return (
    <Tooltip
      className={className}
      content={
        <span className="flex items-center gap-1.5">
          {label}
          {hint === undefined ? null : <Kbd>{hint}</Kbd>}
        </span>
      }
    >
      <Button
        variant="ghost"
        size="toolbar-icon"
        aria-label={label}
        aria-pressed={pressed}
        className="text-muted-foreground hover:text-foreground aria-pressed:border-ring/60 aria-pressed:bg-accent aria-pressed:text-foreground"
        // Keep focus in the find input so pressing Enter continues stepping through matches.
        onMouseDown={(event) => event.preventDefault()}
        {...action}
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
    if (action === null || (readOnly && action === "toggleReplace")) return;
    event.preventDefault();
    event.stopPropagation();
    if (action === "select") event.currentTarget.select();
    else onAction(action);
  };
  // The fields handle their own keys. From a button, Ctrl+R must not reload the page either.
  const barKeyDown = (event: KeyboardEvent) => {
    if (readOnly || findKeyAction(event, "find") !== "toggleReplace") return;
    event.preventDefault();
    event.stopPropagation();
    onAction("toggleReplace");
  };
  return (
    <Disclosure.Root
      open={replacing}
      onOpenChange={(next) => {
        if (next !== replacing) onAction("toggleReplace");
      }}
      onKeyDown={barKeyDown}
      role="search"
      aria-label="Find in text"
      // Always sits above the editor's first lines so it never hides a selected match. Where the
      // page scrolls a tall editor (phones), it sticks to the top and matches scroll in below it.
      className="order-first flex shrink-0 flex-col border-b bg-popover p-1.5 font-sans text-popover-foreground phone:sticky phone:top-screen phone:z-10"
    >
      <div className="flex flex-wrap items-center gap-1 phone:gap-x-0">
        <div className="relative min-w-0 flex-1 @max-md:basis-full">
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
        <div className="flex shrink-0 toolbar-icons items-center @max-md:w-full">
          {readOnly ? null : (
            <BarButton
              label={replacing ? "Hide replace" : "Show replace"}
              hint="Ctrl+R"
              render={<Disclosure.Trigger />}
            >
              <ChevronRight
                className={cn(
                  "duration-200 ease-panel motion-safe:transition-transform",
                  replacing && "rotate-90",
                )}
              />
            </BarButton>
          )}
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
          <BarButton
            label="Previous match"
            hint="Shift+Enter"
            className="@max-md:ml-auto"
            onClick={() => onAction("previous")}
          >
            <ArrowUp />
          </BarButton>
          <BarButton label="Next match" hint="Enter" onClick={() => onAction("next")}>
            <ArrowDown />
          </BarButton>
          <BarButton label="Close" hint="Esc" onClick={() => onAction("close")}>
            <X />
          </BarButton>
        </div>
      </div>
      <Disclosure.Panel>
        <div className="flex items-center gap-1 py-1">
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
          <Button variant="ghost" size="toolbar" onClick={() => onAction("replace")}>
            Replace
          </Button>
          <Button variant="ghost" size="toolbar" onClick={() => onAction("replaceAll")}>
            All
          </Button>
        </div>
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}
