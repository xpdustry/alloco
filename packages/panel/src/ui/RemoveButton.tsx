import type { ComponentProps } from "react";

import { GatedButton } from "./GatedButton.tsx";
import { Icon } from "./Icons.tsx";

const OPEN = { allowed: true, reason: null };

/**
 * The bin that takes a row off its list, whatever the act is called there: `label` says so to a
 * screen reader and on hover. `className` places it among its siblings.
 */
export function RemoveButton({
  label,
  gate = OPEN,
  size = "icon-sm",
  className,
  ...props
}: Omit<
  ComponentProps<typeof GatedButton>,
  "aria-label" | "children" | "className" | "gate" | "size" | "tip" | "variant" | "wrapper"
> & {
  readonly label: string;
  readonly gate?: ComponentProps<typeof GatedButton>["gate"];
  readonly className?: string;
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
          : "ends-row text-muted-foreground hover:text-destructive"
      }
      {...props}
    >
      <Icon name="trash" />
    </GatedButton>
  );
}
