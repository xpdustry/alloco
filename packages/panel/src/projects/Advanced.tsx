import { Collapsible } from "@base-ui/react/collapsible";
import { useState, type ReactNode } from "react";

import { cn } from "../ui/cn.ts";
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
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Collapsible.Root
      open={open || invalid}
      onOpenChange={setOpen}
      className={cn("flex min-w-0 flex-col gap-3", className)}
    >
      <Collapsible.Trigger className="group touch-target flex min-h-8 w-full items-center gap-2 rounded-md text-left text-xs text-muted-foreground focus-ring hover:text-foreground max-md:min-h-10">
        <Icon
          name="chevronRight"
          className="size-3.5 shrink-0 transition-transform group-data-[panel-open]:rotate-90"
        />
        <span className="font-medium">Advanced</span>
        <span className="min-w-0 truncate font-mono text-muted-foreground">{summary}</span>
      </Collapsible.Trigger>
      <Collapsible.Panel className="grid gap-4 sm:grid-cols-3">{children}</Collapsible.Panel>
    </Collapsible.Root>
  );
}
