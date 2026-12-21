import type { ComponentProps } from "react";

import { cn } from "./cn.ts";
import { GatedButton } from "./GatedButton.tsx";
import { Icon } from "./Icons.tsx";

const OPEN = { allowed: true, reason: null };

/**
 * The bin that takes a row off its list, whatever the act is called there: `label` says so to a
 * screen reader and on hover. `className` places it among its siblings. In a tile of its own rather
 * than at the end of a card's row, `inset` keeps its whole box inside.
 */
export function RemoveButton({
  label,
  gate = OPEN,
  size = "icon-sm",
  inset = false,
  className,
  ...props
}: Omit<
  ComponentProps<typeof GatedButton>,
  "aria-label" | "children" | "className" | "gate" | "size" | "tip" | "variant" | "wrapper"
> & {
  readonly label: string;
  readonly gate?: ComponentProps<typeof GatedButton>["gate"];
  readonly className?: string;
  readonly inset?: boolean;
  readonly size?: "icon-sm" | "icon-xs" | "toolbar-icon";
}) {
  return (
    <GatedButton
      gate={gate}
      size={size}
      variant="ghost"
      aria-label={label}
      tip={label}
      wrapper={className}
      className={
        size === "toolbar-icon"
          ? undefined
          : cn("text-muted-foreground hover:text-destructive", !inset && "ends-row")
      }
      {...props}
    >
      <Icon name="trash" />
    </GatedButton>
  );
}
