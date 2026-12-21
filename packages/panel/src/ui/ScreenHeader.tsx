import { ChevronLeft } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { isNotFound } from "../api/problem.ts";
import { Link } from "../navigation/Link.tsx";
import type { Up } from "../navigation/routes.ts";
import { useShell } from "../navigation/shell.ts";
import { Imprime } from "./Imprime.tsx";
import { Skeleton } from "./shadcn/skeleton.tsx";

import "./screenHeader.css";

/** A project's print, the workspace's own, or `null` while a screen has yet to learn which. */
export type Artwork = ComponentProps<typeof Imprime>["project"];

/** A round button over the header's print. Every control in a phone's header wears it. */
export const ROUND =
  "touch-target relative inline-flex size-9 shrink-0 items-center justify-center rounded-full border border-white/20 bg-sidebar/85 p-0 text-foreground shadow-sm backdrop-blur-xl focus-ring hover:bg-sidebar active:bg-accent dark:border-white/20 dark:bg-sidebar/85 dark:hover:bg-sidebar [&_svg]:size-4.5";

/** What a title's detail line lists, set apart by dots: "4 projects · 12 servers". */
export function FactLine({ children }: { readonly children: ReactNode }) {
  return <span data-facts="">{children}</span>;
}

export interface ScreenHeaderProps {
  /** `undefined` while it loads. */
  readonly title: ReactNode;
  /** One line under the title: whose it is, how it is doing. */
  readonly meta?: ReactNode;
  readonly artwork?: Artwork;
  /** The screen above. A dock destination has none. */
  readonly up?: Up | null | undefined;
  /** At most two round controls. */
  readonly actions?: ReactNode;
  /** The screen's sections, as a `SectionNav`. */
  readonly nav?: ReactNode;
}

/**
 * The phone's one header: back, title, up to two round actions over the print, then the sections.
 * It sticks to the top of the screen's scroller. `--screen-top` tells what sticks below it where to
 * stop. A phone on its side has no height to spare, so the print goes and all of it shares one row.
 */
export function ScreenHeader({ title, meta, artwork, up, actions, nav }: ScreenHeaderProps) {
  return (
    <header data-screen-header="" data-chrome-bar="">
      <Imprime project={artwork}>
        <div data-screen-bar="">
          {up ? (
            <Link to={up.to} up aria-label={`Back to ${up.label}`} className={ROUND}>
              <ChevronLeft aria-hidden />
            </Link>
          ) : null}
          <div data-screen-title="">
            {title === undefined ? (
              <Skeleton className="my-1 h-5 w-32 max-w-full bg-foreground/15" />
            ) : (
              title
            )}
            {meta === undefined || meta === null ? null : (
              <div className="flex h-4 min-w-0 items-center gap-1.5 overflow-hidden text-xs whitespace-nowrap text-foreground/85 tabular-nums">
                {meta}
              </div>
            )}
          </div>
          {actions ? <div data-screen-actions="">{actions}</div> : null}
        </div>
      </Imprime>
      {nav}
    </header>
  );
}

/**
 * Holds the header's place on a phone while a screen loads or fails, with its way back. It wears the
 * workspace's print; a screen that wears its project's passes `artwork={null}` until it knows it.
 */
export function PendingHeader({
  label,
  ...header
}: Omit<ScreenHeaderProps, "title"> & {
  /** Said in place of a title that will not come. */
  readonly label?: string | undefined;
}) {
  if (useShell() !== "phone") return null;
  return (
    <ScreenHeader
      {...header}
      title={
        label === undefined ? undefined : (
          <p className="truncate text-xl leading-6 font-heading tracking-heading">{label}</p>
        )
      }
    />
  );
}

/** The header of a screen `Loaded` is still waiting for, or could not read. A missing one says so itself. */
export function PendingFor({
  query,
  label,
  up,
  artwork,
}: {
  readonly query: { readonly data: unknown; readonly error: unknown };
  readonly label: string;
  readonly up?: Up | null;
  readonly artwork?: Artwork;
}) {
  if (query.data !== undefined || isNotFound(query.error)) return null;
  return (
    <PendingHeader up={up} label={query.error === null ? undefined : label} artwork={artwork} />
  );
}
