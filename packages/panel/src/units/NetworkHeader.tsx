import { useState, type ReactNode } from "react";

import { Badge } from "../ui/Badge.tsx";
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
    <div className={cn("px-3 py-2 max-md:bg-card/60 max-md:px-4", count !== 0 && "border-b")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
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
      </div>
      {count === 0 && expanded ? (
        <p className="mt-1 mb-1 text-xs text-muted-foreground">
          <span>No {title.toLowerCase()} yet</span>. {empty}
        </p>
      ) : null}
    </div>
  );
}
