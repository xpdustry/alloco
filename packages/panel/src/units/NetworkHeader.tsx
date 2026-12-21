import { useState, type ReactNode } from "react";

import { Badge } from "../ui/Badge.tsx";
import { HeaderBar } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { Icon } from "../ui/Icons.tsx";

export function NetworkHeader({
  title,
  count,
  empty,
  actions,
}: {
  readonly title: "Ports" | "Domains";
  readonly count: number | undefined;
  readonly empty: string;
  readonly actions: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <Disclosure.Root open={expanded} onOpenChange={setExpanded} className="max-md:bg-card/60">
      <HeaderBar className={cn("flex-wrap justify-between", count === 0 && "border-b-0")}>
        <h2 className="flex items-center gap-2 text-sm font-medium">
          {count === 0 ? (
            <Disclosure.Trigger className="flex h-8 items-center gap-1 rounded-sm focus-ring pointer-coarse:h-11">
              <Icon
                name="chevronRight"
                className={cn("motion-safe:transition-transform", expanded && "rotate-90")}
              />
              {title}
            </Disclosure.Trigger>
          ) : (
            title
          )}
          {count === undefined ? null : <Badge size="sm">{count}</Badge>}
        </h2>
        {actions}
      </HeaderBar>
      {count === 0 ? (
        <Disclosure.Panel>
          <p className="px-3 pb-3 text-xs text-muted-foreground max-md:px-4">
            <span>No {title.toLowerCase()} yet</span>. {empty}
          </p>
        </Disclosure.Panel>
      ) : null}
    </Disclosure.Root>
  );
}
