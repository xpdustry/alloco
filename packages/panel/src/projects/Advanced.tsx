import { Collapsible } from "@base-ui/react/collapsible";
import type { ReactNode } from "react";

import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.tsx";

export function Advanced({
  summary,
  className,
  defaultOpen = false,
  children,
}: {
  readonly summary: string;
  readonly className?: string | undefined;
  readonly defaultOpen?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <Collapsible.Root defaultOpen={defaultOpen} className={cn("flex flex-col gap-3", className)}>
      <Collapsible.Trigger className="group flex w-fit items-center gap-2 rounded-md text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring">
        <Icon
          name="chevronRight"
          className="size-3.5 transition-transform group-data-[panel-open]:rotate-90"
        />
        <span className="font-medium">Advanced</span>
        <span className="font-mono text-muted-foreground">{summary}</span>
      </Collapsible.Trigger>
      <Collapsible.Panel className="grid gap-4 sm:grid-cols-3">{children}</Collapsible.Panel>
    </Collapsible.Root>
  );
}
