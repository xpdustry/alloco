import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

import { Link } from "./Link.tsx";

/** Leads from a group's head to the screen that has the rest: "View all", "Open". */
export function GroupLink({
  to,
  about,
  children,
}: {
  readonly to: string;
  /** What it leads to, for a screen reader that hears the link alone. */
  readonly about: string;
  readonly children: ReactNode;
}) {
  return (
    <Link
      to={to}
      className="group/more touch-target -mr-1.5 inline-flex h-8 items-center gap-0.5 rounded-md pr-0.5 pl-2 text-xs font-medium text-muted-foreground focus-ring transition-colors hover:bg-muted hover:text-foreground"
    >
      {children}
      <span className="sr-only"> {about}</span>
      <ChevronRight
        aria-hidden
        className="size-4 group-hover/more:translate-x-0.5 motion-safe:transition-transform"
      />
    </Link>
  );
}
