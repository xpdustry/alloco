import { useState, type ReactNode } from "react";

import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { Icon } from "../ui/Icons.tsx";

export function Advanced({
  summary,
  className,
  defaultOpen = false,
  invalid = false,
  children,
}: {
  readonly summary: string;
  readonly className?: string | undefined;
  readonly defaultOpen?: boolean;
  /** A field inside has an error: the panel stays open so it is never hidden. */
  readonly invalid?: boolean;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen || invalid);
  return (
    <Disclosure.Root
      open={open || invalid}
      onOpenChange={(next) => {
        if (next || !invalid) setOpen(next);
      }}
      className={cn("flex min-w-0 flex-col", className)}
    >
      <Disclosure.Trigger className="group touch-target flex min-h-8 w-full items-center gap-2 rounded-md text-left text-xs text-muted-foreground focus-ring hover:text-foreground pointer-coarse:min-h-11">
        <Icon
          name="chevronRight"
          className="size-3.5 shrink-0 duration-200 ease-panel group-data-[panel-open]:rotate-90 motion-safe:transition-transform"
        />
        <span className="font-medium">Advanced</span>
        <span className="min-w-0 truncate font-mono text-muted-foreground">{summary}</span>
      </Disclosure.Trigger>
      <Disclosure.Panel>
        <div className="grid gap-4 pt-3 pb-1 sm:grid-cols-3">{children}</div>
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}
