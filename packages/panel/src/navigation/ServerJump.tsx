import { Activity, ArrowLeftRight, BookOpen, Check, Layers, Search } from "lucide-react";
import { createContext, useContext, useState, type ReactNode } from "react";

import { failureOf } from "../api/remote.ts";
import { useOrgUnits } from "../projects/orgUnits.ts";
import { cn } from "../ui/cn.ts";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "../ui/shadcn/sheet.tsx";
import { KindTile, needsAttention, StateBadge } from "../units/UnitState.tsx";
import { Link } from "./Link.tsx";
import { setPalette } from "./palette.ts";
import { navigate, paths, type Route } from "./router.ts";

const JumpContext = createContext<() => void>(() => {});
export const useServerJump = () => useContext(JumpContext);

interface Location {
  readonly org: string;
  readonly route: Route;
}

function JumpList({ org, route, close }: Location & { readonly close: () => void }) {
  const { projectsRead, rows } = useOrgUnits(org);
  const [query, setQuery] = useState("");
  const reads = [projectsRead, ...rows.map((row) => row.read)];
  const failure = failureOf(reads);
  const loading = reads.some((read) => read.state === "loading");
  const needle = query.trim().toLowerCase();
  const servers = rows
    .flatMap(({ project, units }) =>
      (units ?? [])
        .filter(
          (unit) =>
            unit.name.toLowerCase().includes(needle) || project.name.toLowerCase().includes(needle),
        )
        .map((unit) => ({ unit, project })),
    )
    .sort((a, b) => Number(needsAttention(b.unit)) - Number(needsAttention(a.unit)));
  // A run or file query belongs to the old server. Only take the section along.
  const destination = (id: string) =>
    paths.server(org, id, route.page === "server" ? route.tab : "overview");
  const openFirst = () => {
    const [first] = servers;
    if (!first || !needle) return;
    close();
    if (route.page !== "server" || first.unit.id !== route.unit)
      navigate(destination(first.unit.id));
  };
  return (
    <>
      <SheetHeader className="shrink-0 gap-3 pb-3">
        <SheetTitle>Jump to server</SheetTitle>
        <QuickFilter
          label="Find a server or project"
          value={query}
          onChange={setQuery}
          onOpenFirst={openFirst}
          className="h-11 [&_button]:size-10"
        />
      </SheetHeader>
      <ScrollArea className="flex-1 border-t">
        {failure ? (
          <ProblemBanner
            className="m-3"
            title="Some servers could not be loaded"
            error={failure.error}
            onRetry={failure.retry}
          />
        ) : null}
        <ul className="divide-y">
          {servers.map(({ unit, project }) => {
            const current = route.page === "server" && route.unit === unit.id;
            return (
              <li key={unit.id}>
                <Link
                  to={destination(unit.id)}
                  onClick={(event) => {
                    if (current) event.preventDefault();
                    close();
                  }}
                  aria-current={current ? "page" : undefined}
                  className={cn(
                    "flex min-h-15 items-center gap-3 px-4 py-2 focus-ring-inset active:bg-accent",
                    needsAttention(unit) && "bg-warning/5",
                  )}
                >
                  <KindTile unit={unit} />
                  <div className="min-w-0 flex-1 wrap-anywhere">
                    <div className="font-medium">{unit.name}</div>
                    <div className="text-xs text-muted-foreground">{project.name}</div>
                  </div>
                  {current ? (
                    <Check aria-label="Current server" className="size-4 shrink-0 text-brand" />
                  ) : null}
                  <StateBadge unit={unit} />
                </Link>
              </li>
            );
          })}
        </ul>
        {loading || (!failure && !servers.length) ? (
          <p role="status" className="p-4 text-center text-muted-foreground">
            {loading ? "Loading servers…" : needle ? "No matching servers" : "No servers yet"}
          </p>
        ) : null}
      </ScrollArea>
      <Button
        variant="ghost"
        className="h-12 shrink-0 justify-start rounded-none border-t px-4 text-muted-foreground"
        onClick={() => {
          close();
          setPalette(true);
        }}
      >
        <Search />
        Search all organisations
      </Button>
    </>
  );
}

// Some keyboards resize only the visual viewport, leaving dvh unchanged.
const fitJumpSheet = (sheet: HTMLElement | null) => {
  const view = window.visualViewport;
  if (!sheet || !view) return;
  const fit = () => {
    const zoomed = view.scale !== 1;
    const inset = Math.max(0, window.innerHeight - view.height - view.offsetTop);
    sheet.style.bottom = zoomed ? "" : `${inset}px`;
    const height = zoomed ? "" : `${view.height * 0.85}px`;
    sheet.style.minHeight = height;
    sheet.style.maxHeight = height;
  };
  fit();
  view.addEventListener("resize", fit);
  view.addEventListener("scroll", fit);
  return () => {
    view.removeEventListener("resize", fit);
    view.removeEventListener("scroll", fit);
  };
};

export function ServerJump({
  org,
  route,
  path,
  children,
}: {
  readonly path: string;
  readonly org: string | null;
  readonly route: Route;
  readonly children: ReactNode;
}) {
  const [opened, setOpened] = useState<string | null>(null);
  if (opened !== null && (opened !== path || org === null)) setOpened(null);
  return (
    <JumpContext value={() => setOpened(path)}>
      {children}
      {org === null ? null : (
        <Sheet open={opened === path} onOpenChange={(open) => setOpened(open ? path : null)}>
          <SheetContent
            ref={fitJumpSheet}
            side="bottom"
            className="mobile-sheet jump-height gap-0 rounded-t-2xl [&_[data-slot=sheet-close]]:top-2 [&_[data-slot=sheet-close]]:right-2 [&_[data-slot=sheet-close]]:size-10"
          >
            <JumpList org={org} route={route} close={() => setOpened(null)} />
          </SheetContent>
        </Sheet>
      )}
    </JumpContext>
  );
}

const slot =
  "flex min-h-11 flex-1 flex-col items-center justify-center gap-1 text-xs font-medium text-muted-foreground focus-ring-inset aria-[current=page]:text-brand [&_svg]:size-5";

export function MobileNavigation({
  org,
  route,
}: Omit<Location, "org"> & {
  /** `null` until the first visit finds an organisation: the bar shows, its links wait. */
  readonly org: string | null;
}) {
  const jump = useServerJump();
  const home = route.page === "root" || route.page === "home" || route.page === "project";
  if (!home && route.page !== "history" && route.page !== "recipes") return null;
  return (
    <nav
      aria-label="Main"
      inert={org === null}
      className="flex shrink-0 border-t bg-card px-1 mobile-dock"
    >
      <Link
        className={slot}
        aria-current={home ? "page" : undefined}
        to={org === null ? "/" : paths.home(org)}
      >
        <Layers />
        Fleet
      </Link>
      <Link
        className={slot}
        aria-current={route.page === "recipes" ? "page" : undefined}
        to={paths.recipes}
      >
        <BookOpen />
        Recipes
      </Link>
      <Link
        className={slot}
        aria-current={route.page === "history" ? "page" : undefined}
        to={org === null ? "/" : paths.history(org)}
      >
        <Activity />
        Activity
      </Link>
      <button type="button" className={slot} onClick={jump} aria-haspopup="dialog">
        <ArrowLeftRight />
        Jump
      </button>
    </nav>
  );
}
