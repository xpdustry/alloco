import { useQuery } from "@tanstack/react-query";
import { Command } from "lucide-react";
import {
  Fragment,
  lazy,
  Suspense,
  useDeferredValue,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { AlertsBell } from "../alerts/AlertsBell.tsx";
import { linkQuery, orgQuery, orgsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { useAwaitedStream, useLiveness } from "../api/events.ts";
import { refused } from "../api/problem.ts";
import { whileFailing } from "../api/queryClient.ts";
import { Home } from "../home/Home.tsx";
import { FleetLanding } from "../home/MobileFleet.tsx";
import { ORG_TAB_LABELS } from "../org/tabs.ts";
import { ProjectPage } from "../projects/ProjectPage.tsx";
import { Announcer } from "../ui/Announcer.tsx";
import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { PANEL_EASE } from "../ui/motion.ts";
import { focusPageHeading, Page } from "../ui/Page.tsx";
import { PendingHeader } from "../ui/ScreenHeader.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "../ui/shadcn/breadcrumb.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import { Kbd } from "../ui/shadcn/kbd.tsx";
import { Separator } from "../ui/shadcn/separator.tsx";
import { SidebarInset, SidebarProvider, SidebarTrigger } from "../ui/shadcn/sidebar.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { StatusDot } from "../ui/StatusDot.tsx";
import { formatRelative, useNow } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { UnsavedPill } from "../ui/UnsavedPill.tsx";
import { usePlaceCrumbs, type Crumb } from "./crumbs.ts";
import { Dock } from "./Dock.tsx";
import { readEntry, writeEntry } from "./entryState.ts";
import { Gone } from "./Gone.tsx";
import { orgOr, rememberOrg, useLastOrg } from "./lastOrg.ts";
import { Link } from "./Link.tsx";
import { expandLink, shortLink, type ShortLink } from "./links.ts";
import { MeContext, nodeTabsOf } from "./me.ts";
import { setPalette } from "./palette.ts";
import { Palette } from "./Palette.tsx";
import {
  currentEntry,
  onLeave,
  parseRoute,
  paths,
  resolvePath,
  screenKey,
  useBackPasses,
  useRoutePath,
  useRouteSearch,
  type Route,
} from "./router.ts";
import { metaOf } from "./routes.ts";
import { ServerJump } from "./ServerJump.tsx";
import { SettingsHub } from "./SettingsHub.tsx";
import { inSettings, isHub, settingsScopeLabel } from "./SettingsNav.tsx";
import { useShell } from "./shell.ts";
import { ShellDialogs } from "./ShellDialogs.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { Stream } from "./Stream.tsx";
import { ThemeMenu } from "./ThemeMenu.tsx";
import { ViewingBanner } from "./ViewingBanner.tsx";

const Account = lazy(() =>
  import("../auth/Account.tsx").then((module) => ({ default: module.Account })),
);
const ConnectPage = lazy(() =>
  import("../auth/ConnectPage.tsx").then((module) => ({ default: module.ConnectPage })),
);
const TokenPage = lazy(() =>
  import("../auth/TokenPage.tsx").then((module) => ({ default: module.TokenPage })),
);
const NodePage = lazy(() =>
  import("../node/NodePage.tsx").then((module) => ({ default: module.NodePage })),
);
const OrgPage = lazy(() =>
  import("../org/OrgPage.tsx").then((module) => ({ default: module.OrgPage })),
);
const OrgsPage = lazy(() =>
  import("../org/OrgsPage.tsx").then((module) => ({ default: module.OrgsPage })),
);
const OrgHistory = lazy(() =>
  import("../history/OrgHistory.tsx").then((module) => ({ default: module.OrgHistory })),
);
const RecipesPage = lazy(() =>
  import("../recipes/RecipesPage.tsx").then((module) => ({ default: module.RecipesPage })),
);
const RecipeDetailPage = lazy(() =>
  import("../recipes/RecipeDetailPage.tsx").then((module) => ({
    default: module.RecipeDetailPage,
  })),
);
const NewRecipePage = lazy(() =>
  import("../recipes/NewRecipePage.tsx").then((module) => ({ default: module.NewRecipePage })),
);
const NewServer = lazy(() =>
  import("../projects/NewServer.tsx").then((module) => ({ default: module.NewServer })),
);
const AcceptInvite = lazy(() =>
  import("../auth/Invite.tsx").then((module) => ({ default: module.AcceptInvite })),
);
const AlreadySetUp = lazy(() =>
  import("../auth/Bootstrap.tsx").then((module) => ({ default: module.AlreadySetUp })),
);
const SharedPage = lazy(() =>
  import("../shares/SharedPage.tsx").then((module) => ({ default: module.SharedPage })),
);
const ServerPage = lazy(() =>
  import("../units/ServerPage.tsx").then((module) => ({ default: module.ServerPage })),
);

const LOADING_SCREEN = (
  <div className="grid flex-1 place-items-center py-24">
    <Spinner className="text-muted-foreground" />
  </div>
);

function AwaitedStream({ scope, failed }: { readonly scope: string; readonly failed: boolean }) {
  useAwaitedStream(scope, failed ? "down" : "connecting");
  return null;
}

function OrgStream({ org }: { readonly org: string }) {
  const snapshot = useQuery({ ...orgQuery(org), refetchInterval: whileFailing });
  const scope = `org:${org}`;
  if (snapshot.data !== undefined) return <Stream scope={scope} cursor={snapshot.data.cursor} />;
  if (snapshot.isError && refused(snapshot.error)) return null;
  return <AwaitedStream scope={scope} failed={snapshot.isError} />;
}

function Root({ org }: { readonly org: string | null }) {
  const orgs = useQuery(orgsQuery);
  const mobile = useShell() === "phone";
  // The organisation visited last shows before the list confirms it, and stays mounted once it does.
  if (org !== null && (orgs.data !== undefined || (mobile && orgs.isPending)))
    return <Home key={org} org={org} />;
  if (mobile && orgs.isPending) return <FleetLanding />;
  if (orgs.data !== undefined)
    return (
      <Page title="Fleet" artwork="workspace">
        <EmptyState icon="folder" title="You're not in an organisation yet" className="py-24">
          Ask an organisation owner for an invite link to get started.
        </EmptyState>
      </Page>
    );
  return (
    <>
      <PendingHeader label="Fleet" />
      <Loaded query={orgs} className="m-6">
        {() => null}
      </Loaded>
    </>
  );
}

function NotFound({ org }: { readonly org: string | null }) {
  return (
    <>
      <PendingHeader label="Not found" />
      <Gone
        what="Page"
        name={undefined}
        back={{ to: org === null ? "/" : paths.home(org), label: "Go home" }}
      />
    </>
  );
}

interface Frame {
  readonly me: Schemas["Me"];
  readonly org: string | null;
}

type RouteOf = { readonly [R in Route as R["page"]]: R };

const SCREENS: { readonly [P in keyof RouteOf]: (route: RouteOf[P], frame: Frame) => ReactNode } = {
  root: (_route, { org }) => <Root org={org} />,
  home: (route) => <Home key={route.org} org={route.org} />,
  history: (route) => <OrgHistory org={route.org} />,
  project: (route) => (
    <ProjectPage key={route.project} org={route.org} project={route.project} tab={route.tab} />
  ),
  "new-server": (route) => (
    <NewServer key={route.project} org={route.org} project={route.project} />
  ),
  server: (route) => (
    <ServerPage key={route.unit} org={route.org} unit={route.unit} tab={route.tab} />
  ),
  org: (route, { me }) => (
    <OrgPage key={route.org} org={route.org} me={me} tab={route.tab} role={route.role} />
  ),
  shared: (route) => <SharedPage key={route.org} org={route.org} />,
  account: (_route, { me, org }) => <Account me={me} org={org} />,
  token: (route) => <TokenPage key={route.token} token={route.token} />,
  connect: (_route, { org }) => <ConnectPage org={org} />,
  settings: (_route, { me, org }) => <SettingsHub me={me} org={org} />,
  orgs: (_route, { org }) => <OrgsPage current={org} />,
  recipes: (_route, { me, org }) => <RecipesPage me={me} org={org} />,
  "new-recipe": () => <NewRecipePage />,
  recipe: (route, { me, org }) => (
    <RecipeDetailPage key={route.recipe} me={me} org={org} recipe={route.recipe} />
  ),
  node: (route, { me, org }) =>
    nodeTabsOf(me).length > 0 ? (
      <NodePage me={me.person.id} tab={route.tab} role={route.role} />
    ) : (
      <NotFound org={org} />
    ),
  bootstrap: (_route, { org }) => (
    <>
      <PendingHeader label="Setup" />
      <AlreadySetUp org={org} />
    </>
  ),
  invite: () => (
    <>
      <PendingHeader label="Invite" />
      <AcceptInvite />
    </>
  ),
  "not-found": (_route, { org }) => <NotFound org={org} />,
};

const screenOf = <P extends keyof RouteOf>(page: P, route: RouteOf[P], frame: Frame) =>
  SCREENS[page](route, frame);

const SECTIONS: { readonly [P in keyof RouteOf]: (route: RouteOf[P]) => string } = {
  root: () => "Fleet",
  home: () => "Fleet",
  history: () => "Activity",
  project: () => "Projects",
  "new-server": () => "New server",
  server: () => "Servers",
  org: (route) => ORG_TAB_LABELS[route.tab],
  shared: () => "Shared",
  account: () => "Account",
  token: () => "Account",
  connect: () => "Connect an agent",
  settings: () => "Settings",
  orgs: () => "Organisations",
  recipes: () => "Recipes",
  "new-recipe": () => "New recipe",
  recipe: () => "Recipe",
  node: () => "Node",
  bootstrap: () => "Setup",
  invite: () => "Invite",
  "not-found": () => "Not found",
};

const sectionOf = <P extends keyof RouteOf>(page: P, route: RouteOf[P]) => SECTIONS[page](route);

/** A place the phone showed: which screen, what is on below its header, and its entry in history. */
interface Shown extends Pick<ReturnType<typeof metaOf>, "depth" | "root"> {
  readonly key: string;
  readonly path: string;
  /** A recipe's section, which its address keeps in the query. */
  readonly section: string;
  /** The folder or file open in Files, empty at the top of the first volume. */
  readonly folder: string;
  /** Whether that is a file, which has the header to itself. */
  readonly file: boolean;
  readonly idx: number;
}

const samePlace = (from: Shown, to: Shown) =>
  from.path === to.path && from.section === to.section && from.folder === to.folder;

const foldersDeep = (folder: string) => Math.max(1, folder.split("/").filter(Boolean).length);

/**
 * Which way a phone's next place comes in: 1 from the right, going deeper, -1 from the left, coming
 * back, 0 in place. Another root has no direction, unless it is a step back to where this was opened.
 */
const directionOf = (from: Shown, to: Shown) => {
  const steps = to.idx - from.idx;
  const deeper =
    from.path === to.path
      ? foldersDeep(to.folder) - foldersDeep(from.folder)
      : to.depth - from.depth;
  if (deeper > 0 && steps >= 0) return 1;
  if (deeper < 0 && (to.root === from.root || steps === -1)) return -1;
  return 0;
};

const BELOW_HEADER = "[data-screen-header] ~ *";
const ALL_BUT_PRINT = `[data-screen-title], [data-screen-header] [data-section-nav], ${BELOW_HEADER}`;

/**
 * Moves a phone's new place in under the header's print, which stays put like the dock. A section or
 * a folder changes only what is below the header, a file its title too. A page that loads meanwhile takes over from its
 * placeholder midway. It takes taps from its first frame, which a view transition would swallow until
 * it ends. Returns what stops it.
 */
const moveIn = (screen: HTMLElement, from: Shown, to: Shown) => {
  if (globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const direction = directionOf(from, to);
  const titled = from.key !== to.key || from.file || to.file;
  const moving = new Map<Element, Animation>();
  let latest: Animation | undefined;
  const join = () => {
    if (latest?.playState === "finished") {
      observer.disconnect();
      return;
    }
    const reached = latest?.currentTime ?? 0;
    for (const part of screen.querySelectorAll(titled ? ALL_BUT_PRINT : BELOW_HEADER)) {
      if (moving.has(part)) continue;
      latest = part.animate(
        {
          opacity: [0, 1],
          ...(direction === 0 ? {} : { translate: [`${direction * 3}rem 0`, "0 0"] }),
        },
        { duration: direction === 0 ? 180 : 260, easing: PANEL_EASE },
      );
      latest.currentTime = reached;
      moving.set(part, latest);
    }
  };
  const observer = new MutationObserver(join);
  observer.observe(screen, { childList: true, subtree: true });
  join();
  return () => {
    observer.disconnect();
    for (const animation of moving.values()) animation.cancel();
  };
};

const PENDING_LINE = (
  <div
    aria-hidden
    className="pointer-events-none absolute inset-x-0 -bottom-px z-30 h-0.5 animate-in bg-primary/70 delay-150 duration-300 fill-mode-both fade-in motion-reduce:duration-0"
  />
);

const LIVENESS_WORDS = {
  offline: "Offline",
  reconnecting: "Reconnecting",
  connecting: "Connecting",
  updating: "Updating…",
};

function LivePill({
  state,
  since,
}: {
  readonly state: keyof typeof LIVENESS_WORDS;
  readonly since: number | null;
}) {
  const now = useNow();
  const updating = state === "updating";
  const detail = updating
    ? "alloco is updating. This page reconnects, and reloads if the panel changed, on its own."
    : since === null
      ? undefined
      : `Disconnected ${formatRelative(new Date(since).toISOString(), now)}`;
  return (
    <Tooltip content={detail} className="min-w-0 shrink phone:shrink-0">
      <span
        role="status"
        className={cn(
          "flex min-w-0 shrink animate-in items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs whitespace-nowrap duration-300 fill-mode-both fade-in motion-reduce:duration-0 phone:w-full phone:justify-center phone:rounded-none phone:border-x-0 phone:border-t-0",
          updating
            ? "border-info-border bg-info-surface text-info-foreground"
            : "border-warning-border bg-warning-surface text-warning-foreground desk:delay-1000",
        )}
      >
        <StatusDot
          tone={updating ? "busy" : state === "offline" ? "danger" : "warn"}
          className="size-1.5 shrink-0"
        />
        <span className="truncate">{LIVENESS_WORDS[state]}</span>
      </span>
    </Tooltip>
  );
}

function LiveNotice() {
  const live = useLiveness();
  if (live.state === "live" || (live.state === "connecting" && live.since === null)) return null;
  return <LivePill state={live.state} since={live.since} />;
}

/** A stream that opens within this needs no notice. */
const QUICK_MS = 1_000;

/** The phone's strip takes a line of its own, so it waits out a quick reconnect before opening. */
function MobileLiveNotice() {
  const live = useLiveness();
  const cut = live.state !== "live" && !(live.state === "connecting" && live.since === null);
  const [shown, setShown] = useState(false);
  if (!cut && shown) setShown(false);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- times how long the connection has been cut, which nothing else on the page re-renders for.
  useEffect(() => {
    if (!cut) return;
    const timer = setTimeout(() => setShown(true), QUICK_MS);
    return () => clearTimeout(timer);
  }, [cut]);
  // Keeps its last words while it slides shut.
  const [last, setLast] = useState(live);
  if (cut && last !== live) setLast(live);
  return (
    <Disclosure.Root open={cut && shown} className="shrink-0 tight:hidden">
      <Disclosure.Panel className="flex flex-col">
        {last.state === "live" ? null : <LivePill state={last.state} since={last.since} />}
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}

function CrumbLabel({ crumb, last }: { readonly crumb: Crumb; readonly last: boolean }) {
  if (last) return <BreadcrumbPage className="truncate">{crumb.label}</BreadcrumbPage>;
  return crumb.to === undefined ? (
    <span className="truncate">{crumb.label}</span>
  ) : (
    <BreadcrumbLink render={<Link to={crumb.to} up />} className="truncate">
      {crumb.label}
    </BreadcrumbLink>
  );
}

/** The bar over a desktop's screens. A phone's draw their own header, under what the shell has to say. */
function TopBar({
  route,
  org,
  pending,
}: {
  readonly route: Route;
  readonly org: string | null;
  readonly pending: boolean;
}) {
  const mobile = useShell() === "phone";
  const place = usePlaceCrumbs(route);
  // More levels than a narrow bar holds: the first is what the sidebar is already about.
  const deep = place.length > 3;
  const orgs = useQuery(orgsQuery);
  const name = orgs.data?.organisations.find((each) => each.id === org)?.name;
  const label = place.at(-1)?.label ?? sectionOf(route.page, route);
  const current = inSettings(route) ? `${label} - ${settingsScopeLabel(route)}` : label;
  const title = <title>{`${current} - alloco`}</title>;
  if (mobile)
    return (
      <>
        {title}
        <MobileLiveNotice />
        {pending ? <div className="relative">{PENDING_LINE}</div> : null}
      </>
    );
  return (
    <header
      data-chrome-bar=""
      className="@container/bar relative z-20 flex h-12 shrink-0 items-center gap-2 border-b bg-background/95 px-4 backdrop-blur pointer-coarse:h-14 desk:rounded-t-xl"
    >
      {title}
      <SidebarTrigger className="-ml-1" />
      <Separator
        orientation="vertical"
        className="mr-1 data-vertical:h-4 data-vertical:self-center"
      />
      <Breadcrumb
        className={cn("min-w-0 flex-1", route.page === "project" && orgs.isPending && "invisible")}
      >
        <BreadcrumbList className="flex-nowrap">
          {org === null || name === undefined || !("org" in route) || inSettings(route) ? null : (
            <>
              <BreadcrumbItem className="hidden min-w-0 desk:inline-flex">
                <BreadcrumbLink render={<Link up to={paths.home(org)} />} className="truncate">
                  {name}
                </BreadcrumbLink>
              </BreadcrumbItem>
              <BreadcrumbSeparator className="hidden desk:flex" />
            </>
          )}
          {place.length === 0 ? (
            <BreadcrumbItem className="min-w-0">
              <BreadcrumbPage className="truncate">{current}</BreadcrumbPage>
            </BreadcrumbItem>
          ) : (
            place.map((crumb, index) => (
              <Fragment key={crumb.label}>
                {index > 0 ? (
                  <BreadcrumbSeparator
                    className={cn("hidden desk:flex", index === 1 && deep && "@max-xl/bar:hidden!")}
                  />
                ) : null}
                <BreadcrumbItem
                  // The page's own name gives way first: its title says it in full.
                  className={
                    index < place.length - 1
                      ? cn(
                          "hidden min-w-0 desk:inline-flex",
                          index === 0 && deep && "@max-xl/bar:hidden!",
                        )
                      : "min-w-10 shrink-999"
                  }
                >
                  <CrumbLabel crumb={crumb} last={index === place.length - 1} />
                </BreadcrumbItem>
              </Fragment>
            ))
          )}
        </BreadcrumbList>
      </Breadcrumb>
      <LiveNotice />
      <Button
        variant="outline"
        size="sm"
        className="hidden gap-2 pr-1 text-muted-foreground desk:inline-flex"
        aria-haspopup="dialog"
        aria-keyshortcuts="Control+k Meta+k"
        data-search-trigger=""
        onClick={() => setPalette(true)}
      >
        <Command />
        <span className="@max-xl/bar:sr-only">Search…</span>
        <Kbd className="@xl/bar:ml-4">
          {/Mac|iPhone|iPad/u.test(navigator.platform) ? "⌘ K" : "Ctrl K"}
        </Kbd>
      </Button>
      <ThemeMenu />
      {org === null ? null : <AlertsBell org={org} />}
      {pending ? PENDING_LINE : null}
    </header>
  );
}

function SkipLink() {
  return (
    <a
      href="#main"
      className="fixed -top-12 left-2 z-50 rounded-md border bg-background px-3 py-2 text-sm font-medium outline-none focus:top-2 focus:border-ring focus:ring-3 focus:ring-ring/35"
      onClick={(event) => {
        event.preventDefault();
        document.getElementById("main")?.focus();
      }}
    >
      Skip to content
    </a>
  );
}

/** Outside the shell, so without the header its other missing pages keep: it has no menu to offer. */
const LINK_GONE = <Gone what="Page" name={undefined} back={{ to: "/", label: "Go home" }} />;

function ResolveLink({ path, link }: { readonly path: string; readonly link: ShortLink }) {
  const query = useQuery({ ...linkQuery(link.kind, link.code), refetchInterval: whileFailing });
  const expanded = query.data === undefined ? null : expandLink(link, query.data);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- records the resolved path in the current browser history entry.
  useEffect(() => {
    if (expanded !== null) resolvePath(path, expanded);
  }, [path, expanded]);
  return (
    <Loaded query={query} className="mx-6 py-6" gone={LINK_GONE}>
      {() => LOADING_SCREEN}
    </Loaded>
  );
}

export function Shell({ me }: { readonly me: Schemas["Me"] }) {
  const path = useRoutePath();
  const link = shortLink(path);
  return link === null ? <Panel me={me} path={path} /> : <ResolveLink path={path} link={link} />;
}

/** Scrolls to `top`, waiting a second at most for content that is still loading to grow tall enough. */
const restoreScroll = (view: HTMLElement, top: number) => {
  view.scrollTop = top;
  let frame = 0;
  let tries = 60;
  const retry = () => {
    if (view.scrollTop >= top - 1 || --tries === 0) return;
    view.scrollTop = top;
    frame = requestAnimationFrame(retry);
  };
  const stop = () => cancelAnimationFrame(frame);
  // Whoever scrolls first wins.
  view.addEventListener("wheel", stop, { once: true, passive: true });
  view.addEventListener("touchstart", stop, { once: true, passive: true });
  if (top > 0) frame = requestAnimationFrame(retry);
  return () => {
    stop();
    view.removeEventListener("wheel", stop);
    view.removeEventListener("touchstart", stop);
  };
};

/** Scrolls a phone's screen back to its top, as tapping the dock's current destination asks for. */
const scrollToTop = (view: HTMLElement | null) => {
  const still = globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches;
  view?.scrollTo({ top: 0, behavior: still ? "instant" : "smooth" });
};

/** Moves focus and scrolling from the outgoing screen to `shown`, which moves in on a phone. */
const useScreen = (
  me: Schemas["Me"],
  shown: Route,
  shownPath: string,
  { pending, leaving, mobile }: Readonly<Record<"pending" | "leaving" | "mobile", boolean>>,
) => {
  const shownKey = screenKey(shown);
  const search = useRouteSearch();
  const query = new URLSearchParams(search);
  const section = query.get("tab") ?? "";
  const file = query.has("file");
  const folder = query.get("file") ?? query.get("path") ?? "";
  const screen = useRef<HTMLDivElement>(null);
  const focusedKey = useRef(shownKey);
  const { depth, root } = metaOf(shown);
  const last = useRef<Shown | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const readScroll = useEffectEvent((id: string) => readEntry(me, id, "scroll"));
  const keepScroll = useEffectEvent((id: string) => {
    // Left before it loaded: what is scrolled here is still the screen before it.
    if (pending || viewport.current === null) return;
    writeEntry(me, id, "scroll", viewport.current.scrollTop);
  });
  const enter = useEffectEvent((place: Omit<Shown, "idx">) => {
    const { idx, animated } = currentEntry();
    const from = last.current;
    const to = { ...place, idx };
    // Safari already slid an edge swipe's screen in: a second slide would replay it.
    if (pending || animated || from === null || screen.current === null) return;
    return samePlace(from, to) ? undefined : moveIn(screen.current, from, to);
  });
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- drops focus from the outgoing screen as it turns inert, before it paints.
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (leaving && focused instanceof HTMLElement && screen.current?.contains(focused) === true)
      focused.blur();
  }, [leaving]);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- remembers how far down each history entry was scrolled as the router leaves it, outside React.
  useEffect(() => onLeave((id) => keepScroll(id)), []);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- once the new screen commits, before it paints: Back returns to where it was left, anything else starts at the top.
  useLayoutEffect(() => {
    const view = viewport.current;
    if (shownPath === "" || view === null) return;
    const { id, kind } = currentEntry();
    const saved = kind === "pop" ? readScroll(id) : 0;
    return restoreScroll(view, typeof saved === "number" ? saved : 0);
  }, [shownPath]);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- hands focus to the new screen's heading once it commits, never on first load.
  useLayoutEffect(() => {
    if (focusedKey.current === shownKey || screen.current === null) return;
    focusedKey.current = shownKey;
    focusPageHeading(screen.current);
  }, [shownKey, focusedKey]);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- animates the new place in once it commits, before it paints.
  useLayoutEffect(() => {
    if (!mobile) return;
    return enter({ key: shownKey, path: shownPath, section, folder, file, depth, root });
  }, [shownKey, shownPath, section, folder, file, depth, root, mobile]);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- after the motion has read the last place, notes the one now on show and its history entry, which can change alone.
  useLayoutEffect(() => {
    if (pending) return;
    const { idx } = currentEntry();
    last.current = { key: shownKey, path: shownPath, section, folder, file, depth, root, idx };
  });
  return { screen, viewport };
};

/** A project's own screens wear its print, which is not known yet; the rest wear the workspace's. */
function LoadingScreen({ route }: { readonly route: Route }) {
  return (
    <>
      <PendingHeader
        up={metaOf(route).parent}
        artwork={"project" in route || "unit" in route ? null : undefined}
      />
      {LOADING_SCREEN}
    </>
  );
}

function Panel({ me, path }: { readonly me: Schemas["Me"]; readonly path: string }) {
  const mobile = useShell() === "phone";
  const shownPath = useDeferredValue(path);
  const route = parseRoute(path);
  const shown = parseRoute(shownPath);
  const orgs = useQuery(orgsQuery);
  const lastOrg = useLastOrg();
  const visited = "org" in route ? route.org : null;
  // Someone else's organisation is remembered only while the panel is seen as them.
  const viewing = Boolean(me.viewing);
  const [viewed, setViewed] = useState(visited);
  if (visited !== null && visited !== viewed) setViewed(visited);
  // Start from the organisation visited last rather than waiting for the list to confirm it. It was
  // visited by the session's own person, so not while they see the node as someone else.
  const last = viewing ? viewed : lastOrg;
  const fallback = orgs.isPending ? (viewing ? null : last) : orgOr(orgs.data?.organisations, last);
  const org = visited ?? fallback;
  const shownOrg = "org" in shown ? shown.org : fallback;
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- records the organisation being visited in localStorage, outside React, for pages without one in their path.
  useEffect(() => {
    if (visited !== null && !viewing) rememberOrg(visited);
  }, [visited, viewing]);
  const pending = shownPath !== path;
  const shownKey = screenKey(shown);
  const leaving = shownKey !== screenKey(route);
  // The desktop has no hub: a Back from a page opened there on a phone goes on to what is beneath.
  useBackPasses(!mobile, isHub);
  const { screen, viewport } = useScreen(me, shown, shownPath, { pending, leaving, mobile });
  return (
    <MeContext value={me}>
      <ShellDialogs>
        <SidebarProvider
          drilled={inSettings(route)}
          className="visible-frame min-h-0 overflow-hidden phone:bg-background phone:px-safe"
        >
          <SkipLink />
          <Stream key="me" scope="me" cursor={me.cursor} />
          {org === null ? null : <OrgStream key={org} org={org} />}
          {mobile ? null : <Sidebar me={me} org={org} route={route} />}
          <ServerJump org={shownOrg} route={shown} path={shownPath}>
            <SidebarInset className="min-h-0 min-w-0 overflow-hidden">
              <ViewingBanner />
              <TopBar route={shown} org={shownOrg} pending={pending} />
              <main
                id="main"
                tabIndex={-1}
                className="relative flex min-h-0 flex-1 flex-col outline-none"
              >
                <ScrollArea
                  className="flex-1"
                  viewportClassName="*:flex *:flex-col"
                  viewportRef={viewport}
                >
                  <div
                    ref={screen}
                    data-screen=""
                    inert={leaving}
                    className={cn("flex min-w-0 flex-1 flex-col", leaving && "pointer-events-none")}
                  >
                    <Suspense fallback={<LoadingScreen route={shown} />}>
                      {screenOf(shown.page, shown, { me, org: shownOrg })}
                    </Suspense>
                  </div>
                </ScrollArea>
                <UnsavedPill />
              </main>
              {mobile ? (
                <Dock
                  me={me}
                  org={org}
                  route={route}
                  waiting={orgs.isPending}
                  onTop={() => scrollToTop(viewport.current)}
                />
              ) : null}
            </SidebarInset>
          </ServerJump>
          <Palette org={org} />
          <Announcer />
        </SidebarProvider>
      </ShellDialogs>
    </MeContext>
  );
}
