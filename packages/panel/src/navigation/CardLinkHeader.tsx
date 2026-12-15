import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

import { Link } from "./Link.tsx";

export function CardLinkHeader({
  to,
  children,
}: {
  readonly to: string;
  readonly children: ReactNode;
}) {
  return (
    <Link
      to={to}
      data-slot="card-header"
      className="group/head flex header-bar items-center gap-1 border-b px-3 focus-ring-inset transition-colors hover:bg-muted/50"
    >
      <h2 className="mr-auto text-sm font-medium">{children}</h2>
      <span className="text-xs font-medium text-muted-foreground group-hover/head:text-foreground">
        View all
      </span>
      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground group-hover/head:translate-x-0.5 group-hover/head:text-foreground motion-safe:transition-transform" />
    </Link>
  );
}
