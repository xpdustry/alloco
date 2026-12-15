import { useState, type ReactNode } from "react";

import { Badge } from "../ui/Badge.tsx";
import { HeaderBar } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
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
    <div className="max-md:bg-card/60">
      <HeaderBar className={cn("flex-wrap justify-between", count === 0 && "border-b-0")}>
        <h2 className="flex items-center gap-2 text-sm font-medium">
          {count === 0 ? (
            <button
              type="button"
              className="flex h-8 items-center gap-1 rounded-sm focus-ring max-md:h-10"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              <Icon name={expanded ? "chevronDown" : "chevronRight"} />
              {title}
            </button>
          ) : (
            title
          )}
          {count === undefined ? null : <Badge size="sm">{count}</Badge>}
        </h2>
        {actions}
      </HeaderBar>
      {count === 0 && expanded ? (
        <p className="px-3 pb-3 text-xs text-muted-foreground max-md:px-4">
          <span>No {title.toLowerCase()} yet</span>. {empty}
        </p>
      ) : null}
    </div>
  );
}
