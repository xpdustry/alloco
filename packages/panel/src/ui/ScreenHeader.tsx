import { ChevronLeft, Search } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { AlertsBell } from "../alerts/AlertsBell.tsx";
import { isNotFound } from "../api/problem.ts";
import { Link } from "../navigation/Link.tsx";
import { useShownOrg } from "../navigation/me.ts";
import { setPalette } from "../navigation/palette.ts";
import { useRoute } from "../navigation/router.ts";
import { metaOf, type Up } from "../navigation/routes.ts";
import { useShell } from "../navigation/shell.ts";
import { cn } from "./cn.ts";
import { Imprime } from "./Imprime.tsx";
import { Button } from "./shadcn/button.tsx";
import { SidebarTrigger } from "./shadcn/sidebar.tsx";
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

/** What a screen with nowhere to go up to offers: the alerts, and the search unless the dock has it. */
function TopActions({ search }: { readonly search: boolean }) {
  const org = useShownOrg();
  const docked = metaOf(useRoute()).root !== null;
  return (
    <>
      {docked || !search ? null : (
        <Button
          variant="ghost"
          size="icon"
          className={ROUND}
          aria-label="Search all organisations"
          aria-haspopup="dialog"
          data-search-trigger=""
          onClick={() => setPalette(true)}
        >
          <Search />
        </Button>
      )}
      {org === null ? null : (
        <span className={cn(ROUND, "[&_button]:size-full!")}>
          <AlertsBell org={org} />
        </span>
      )}
    </>
  );
}

export interface ScreenHeaderProps {
  /** `undefined` while it loads. */
  readonly title: ReactNode;
  /** One line under the title: whose it is, how it is doing. */
  readonly meta?: ReactNode;
  readonly artwork?: Artwork;
  /** The screen above. Without one the menu takes its place. */
  readonly up?: Up | null | undefined;
  /** At most two round controls, or one where the alerts bell shows. */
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
          ) : (
            <SidebarTrigger className={ROUND} />
          )}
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
          <div data-screen-actions="">
            {actions}
            {/* A header that is still loading gives way to the screen's own, mid-tap if need be. */}
            {up || title === undefined ? null : <TopActions search={!actions} />}
          </div>
        </div>
      </Imprime>
      {nav}
    </header>
  );
}

/** Holds the header's place on a phone while a screen loads or fails, so there is always a way out. */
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
      artwork={null}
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
}: {
  readonly query: { readonly data: unknown; readonly error: unknown };
  readonly label: string;
  readonly up?: Up | null;
}) {
  if (query.data !== undefined || isNotFound(query.error)) return null;
  return <PendingHeader up={up} label={query.error === null ? undefined : label} />;
}
