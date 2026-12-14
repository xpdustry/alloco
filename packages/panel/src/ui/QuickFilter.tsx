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
  value,
  onChange,
  onOpenFirst,
}: {
  readonly label: string;
  readonly placeholder?: string;
  readonly className: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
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
      if (
        input.current?.closest("[inert]") ||
        document.querySelector('[role="dialog"], [role="alertdialog"], dialog[open]')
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
    <InputGroup className={cn("pointer-coarse:min-h-10", className)}>
      <InputGroupAddon>
        <Search />
      </InputGroupAddon>
      <InputGroupInput
        ref={input}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") onOpenFirst?.();
          if (event.key === "Escape") onChange("");
        }}
        placeholder={placeholder}
        aria-label={label}
        aria-keyshortcuts="/"
        enterKeyHint={onOpenFirst ? "go" : "search"}
      />
      {value === "" ? (
        <InputGroupAddon align="inline-end" className="hidden md:flex">
          <Kbd>/</Kbd>
        </InputGroupAddon>
      ) : (
        <InputGroupAddon align="inline-end" className="py-0 pr-0.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="pointer-coarse:size-9"
            aria-label="Clear filter"
            onClick={() => {
              onChange("");
              input.current?.focus();
            }}
          >
            <X />
          </Button>
        </InputGroupAddon>
      )}
    </InputGroup>
  );
}
