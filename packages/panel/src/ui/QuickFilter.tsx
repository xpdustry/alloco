import { Search, X } from "lucide-react";
import { useEffect, useRef } from "react";

import { cn } from "./cn.ts";
import { Button } from "./shadcn/button.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./shadcn/input-group.tsx";
import { Kbd } from "./shadcn/kbd.tsx";

export function QuickFilter({
  label,
  placeholder = label,
  className,
  size = "default",
  value,
  onChange,
  initialFocus,
  onOpenFirst,
}: {
  readonly label: string;
  readonly placeholder?: string;
  readonly className?: string;
  readonly size?: "default" | "lg";
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly initialFocus?: boolean;
  readonly onOpenFirst?: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);

  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- binds the page's filter shortcut outside the input.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key !== "/" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey
      )
        return;
      const dialog = '[role="dialog"], [role="alertdialog"], dialog[open]';
      if (
        input.current?.closest("[inert]") ||
        (document.querySelector(dialog) && !input.current?.closest(dialog))
      )
        return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.closest(
            'input,textarea,select,[role="textbox"],[role="searchbox"],[role="menu"],[role="combobox"]',
          ))
      )
        return;
      event.preventDefault();
      input.current?.focus();
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, []);

  return (
    <InputGroup data-quick-filter={size} className={cn(size === "lg" ? "h-11" : "", className)}>
      <InputGroupAddon>
        <Search />
      </InputGroupAddon>
      <InputGroupInput
        // A filter in a compact toolbar keeps its 32px frame; the field takes the taps around it.
        className="h-full pointer-coarse:min-h-11"
        ref={input}
        data-autofocus={initialFocus || undefined}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") onOpenFirst?.();
          if (event.key === "Escape" && value !== "") {
            event.preventDefault();
            event.stopPropagation();
            onChange("");
          }
        }}
        placeholder={placeholder}
        aria-label={label}
        aria-keyshortcuts="/"
        enterKeyHint={onOpenFirst ? "go" : "search"}
      />
      <InputGroupAddon
        align="inline-end"
        className={cn(
          "w-8 shrink-0 justify-center p-0 has-[>button]:mr-0 has-[>kbd]:mr-0",
          value === "" ? "max-md:hidden" : "pointer-coarse:w-11",
        )}
      >
        {value === "" ? (
          <Kbd>/</Kbd>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="touch-target"
            aria-label="Clear filter"
            onClick={() => {
              onChange("");
              input.current?.focus();
            }}
          >
            <X />
          </Button>
        )}
      </InputGroupAddon>
    </InputGroup>
  );
}
