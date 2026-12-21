import { cn } from "./cn.ts";
import { Icon } from "./Icons.tsx";

/**
 * Points down on what is shut, and up on what is open. It ends a row that folds, or stands just
 * before the control the row ends in, and takes its turn from the `group` it is in.
 */
export function FoldGlyph({ className }: { readonly className?: string }) {
  return (
    <Icon
      name="chevronDown"
      className={cn(
        "shrink-0 text-muted-foreground duration-200 ease-panel group-data-[panel-open]:rotate-180 motion-safe:transition-transform",
        className,
      )}
    />
  );
}
