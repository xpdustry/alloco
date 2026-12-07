import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

import { CardTitle } from "../ui/shadcn/card.tsx";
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
      className="group/head flex min-h-14 items-center gap-2 border-b px-4 py-3 transition-colors outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <CardTitle className="flex min-w-0 items-center gap-2 text-sm">{children}</CardTitle>
      <ChevronRight className="ml-auto size-4 shrink-0 text-muted-foreground transition-transform group-hover/head:translate-x-0.5 group-hover/head:text-foreground" />
    </Link>
  );
}
