import { ArrowLeft } from "lucide-react";

import { ImprimeZero } from "../ui/Imprime.tsx";
import { ScreenHeading } from "../ui/Page.tsx";
import { Link } from "./Link.tsx";

export function Gone({
  what,
  name,
  back,
}: {
  readonly what: string;
  readonly name: string | undefined;
  readonly back: { readonly to: string; readonly label: string };
}) {
  return (
    <div className="flex min-h-svh flex-1 flex-col items-center justify-center py-8 text-center in-[main]:min-h-0">
      <div
        aria-hidden
        className="text-7xl font-extrabold font-heading tracking-tighter text-brand sm:text-8xl"
      >
        4<ImprimeZero />
        <span className="hidden forced-colors:inline">0</span>4
      </div>
      <div className="mt-4 max-w-md px-6">
        <ScreenHeading className="text-xl wrap-anywhere">
          {name === undefined ? `${what} not found` : `${name} is no longer available`}
        </ScreenHeading>
        <p className="mt-2 text-sm text-muted-foreground">
          {name === undefined
            ? "Check the link or ask the owner if you have access."
            : "It was deleted, or your access changed."}
        </p>
        <Link
          to={back.to}
          up
          className="mt-6 inline-flex min-h-10 items-center gap-2 rounded-lg bg-secondary px-4 text-sm font-medium focus-ring hover:bg-accent"
        >
          <ArrowLeft aria-hidden className="size-4" />
          {back.label}
        </Link>
      </div>
    </div>
  );
}
