import type { ReactNode } from "react";

import { cn } from "./cn.ts";
import { Tooltip } from "./Tooltip.tsx";

/** One icon in a `radiogroup` of them: a radio drawn as its icon, named by its tooltip. */
export function IconRadio({
  name,
  label,
  checked,
  onPick,
  className,
  children,
}: {
  /** The group's name, shared by its radios. */
  readonly name: string;
  readonly label: string;
  readonly checked: boolean;
  readonly onPick: () => void;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip content={label}>
      <label className={cn("relative h-9 w-full pointer-coarse:h-11", className)}>
        <input
          type="radio"
          name={name}
          aria-label={label}
          className="peer sr-only"
          checked={checked}
          onChange={onPick}
        />
        {/* Focus draws an outline so it sits outside the checked ring instead of replacing it. */}
        <span className="flex size-full cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors peer-checked:bg-muted peer-checked:text-foreground peer-checked:ring-2 peer-checked:ring-foreground peer-focus-visible:outline-3 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring/35 peer-disabled:cursor-default hover:bg-muted hover:text-foreground peer-disabled:hover:bg-transparent">
          {children}
        </span>
      </label>
    </Tooltip>
  );
}
