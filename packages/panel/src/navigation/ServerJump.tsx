import { Activity, Check, Layers, Search } from "lucide-react";
import { createContext, useContext, useState, type ReactNode } from "react";

import { failureOf } from "../api/remote.ts";
import { useOrgUnits } from "../projects/orgUnits.ts";
import { cn } from "../ui/cn.ts";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "../ui/shadcn/sheet.tsx";
import { cardOf } from "../units/card.ts";
import { KindTile, needsAttention, StatePill } from "../units/UnitState.tsx";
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
  // Freeze each status at first sight for sorting only. A slower project can still
  // contribute an incident, but a crash or recovery won't move a visible target.
  const [priority, setPriority] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const all = rows.flatMap(({ project, units }) =>
    (units ?? []).map((unit) => ({ unit, project })),
  );
  const arrivals = all.filter(({ unit }) => !priority.has(unit.id));
  if (arrivals.length > 0) {
    const next = new Map(priority);
    for (const { unit } of arrivals) next.set(unit.id, needsAttention(unit));
    setPriority(next);
  }
  const servers = all
    .filter(
      ({ unit, project }) =>
        unit.name.toLowerCase().includes(needle) || project.name.toLowerCase().includes(needle),
    )
    .sort(
      (a, b) => Number(priority.get(b.unit.id) === true) - Number(priority.get(a.unit.id) === true),
    );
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
                    cardOf(unit).highlight,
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
                  <StatePill unit={unit} />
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

export function MobileNavigation({
  org,
  route,
}: Omit<Location, "org"> & {
  /** `null` until the first visit finds an organisation: the bar shows, its links wait. */
  readonly org: string | null;
}) {
  const home = route.page === "root" || route.page === "home";
  if (!home && route.page !== "history" && route.page !== "recipes") return null;
  return (
    <WorkspaceDock org={org} active={home ? "home" : route.page === "history" ? "history" : null} />
  );
}

export function WorkspaceDock({
  org,
  active,
}: {
  readonly org: string | null;
  readonly active: "home" | "history" | null;
}) {
  return (
    <nav aria-label="Main" inert={org === null} data-phone-dock="">
      <div data-destinations="">
        <Link
          className="focus-ring-inset"
          aria-current={active === "home" ? "page" : undefined}
          to={org === null ? "/" : paths.home(org)}
        >
          <Layers />
          Fleet
        </Link>
        <Link
          className="focus-ring-inset"
          aria-current={active === "history" ? "page" : undefined}
          to={org === null ? "/" : paths.history(org)}
        >
          <Activity />
          Activity
        </Link>
      </div>
      <JumpButton />
    </nav>
  );
}

export function JumpButton() {
  const jump = useServerJump();
  return (
    <button
      type="button"
      className="focus-ring"
      aria-label="Jump to server"
      onClick={jump}
      aria-haspopup="dialog"
    >
      <Search />
    </button>
  );
}
