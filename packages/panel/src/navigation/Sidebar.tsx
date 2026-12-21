import "./sidebarProjects.css";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
  Activity,
  ArrowUpCircle,
  Building2,
  Check,
  ChevronsUpDown,
  Globe,
  Server,
  Layers,
  KeyRound,
  LogOut,
  Pin,
  Plus,
  BookOpen,
  Settings,
  Share2,
  ShieldCheck,
  TriangleAlert,
  Users,
  Wallet,
  X,
  type LucideIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { useSignOut } from "../api/auth.ts";
import { useCapability } from "../api/capabilities.ts";
import { orgsQuery, projectsQuery, unitsQuery } from "../api/catalog.ts";
import { healthzQuery, type Schemas } from "../api/client.ts";
import { useLiveness, type Liveness } from "../api/events.ts";
import { nodeIdentityQuery } from "../api/node.ts";
import { answered, type RemoteData, remoteOf } from "../api/remote.ts";
import { orgSharesQuery } from "../api/shares.ts";
import { offeredRelease, systemUpdateQuery } from "../api/system.ts";
import { NewOrgDialog } from "../org/NewOrgDialog.tsx";
import { ORG_TAB_LABELS, useOrgTabGates, visibleTabs } from "../org/tabs.ts";
import { pinnedFirst, useProjectPins, useTogglePin } from "../pins/pins.ts";
import { type Look, lookOf } from "../projects/look.ts";
import { NewProjectDialog } from "../projects/ProjectDialogs.tsx";
import { ProjectGlyph } from "../projects/ProjectIcon.tsx";
import { ProjectMenu } from "../projects/ProjectMenu.tsx";
import { activeShares } from "../shares/shares.ts";
import { AllocoLogo } from "../ui/AllocoLogo.tsx";
import { cn } from "../ui/cn.ts";
import { useScrollEdges } from "../ui/scrollEdges.ts";
import { Avatar, AvatarFallback } from "../ui/shadcn/avatar.tsx";
import { Button } from "../ui/shadcn/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import {
  Sidebar as Frame,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "../ui/shadcn/sidebar.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { StatusDot } from "../ui/StatusDot.tsx";
import { isRunning, needsAttention } from "../units/UnitState.tsx";
import { Link } from "./Link.tsx";
import { holdsOnNode, nodeTabsOf } from "./me.ts";
import { OrgMark } from "./OrgMark.tsx";
import { navigate, paths, type OrgTab, type Route } from "./router.ts";
import { inSettings, settingsEntry, SettingsNav } from "./SettingsNav.tsx";
import { ThemeMenu } from "./ThemeMenu.tsx";

const useClose = () => {
  const { setOpenMobile } = useSidebar();
  return () => setOpenMobile(false);
};

const PLACEHOLDERS = {
  loading: { id: "", name: "Loading…" },
  failed: { id: "", name: "Organisations unavailable" },
  empty: { id: "", name: "No organisation" },
  loaded: { id: "", name: "No organisation" },
} as const satisfies Readonly<Record<RemoteData<unknown>["state"], { id: string; name: string }>>;

function OrgItem({
  each,
  current,
}: {
  readonly each: Schemas["Organisation"];
  readonly current: boolean;
}) {
  const close = useClose();
  return (
    <DropdownMenuItem
      role="menuitemradio"
      aria-checked={current}
      onClick={() => {
        close();
        navigate(paths.home(each.id));
      }}
    >
      <OrgMark id={each.id} name={each.name} size="sm" />
      <span className="truncate">{each.name}</span>
      {current ? <Check className="ml-auto" /> : null}
    </DropdownMenuItem>
  );
}

function NavItem({
  to,
  icon: Glyph,
  label,
  active,
  replace = false,
  count = 0,
}: {
  readonly to: string;
  readonly icon: LucideIcon;
  readonly label: string;
  readonly active: boolean;
  /** For a section of the screen already shown: it takes that place in history. */
  readonly replace?: boolean;
  readonly count?: number;
}) {
  const close = useClose();
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        render={
          <Link
            to={to}
            replace={replace}
            onClick={close}
            aria-current={active ? "page" : undefined}
          />
        }
        isActive={active}
        tooltip={label}
      >
        <Glyph />
        <span>{label}</span>
      </SidebarMenuButton>
      {count > 0 ? <SidebarMenuBadge>{count}</SidebarMenuBadge> : null}
    </SidebarMenuItem>
  );
}

/** Collapsed to icons, the groups lose their labels; a hairline keeps them apart. */
const DIVIDED =
  "group-data-[collapsible=icon]:before:pointer-events-none group-data-[collapsible=icon]:before:absolute group-data-[collapsible=icon]:before:inset-x-2 group-data-[collapsible=icon]:before:top-0 group-data-[collapsible=icon]:before:h-px group-data-[collapsible=icon]:before:bg-sidebar-border/70";

interface Health {
  readonly running: number;
  readonly down: number;
  readonly total: number;
}

const healthOf = (units: ReadonlyArray<Schemas["Unit"]>): Health => ({
  running: units.filter(isRunning).length,
  down: units.filter(needsAttention).length,
  total: units.length,
});

/** How many of a project's servers run. It warns when one went down by itself, not when it was stopped. */
function ProjectHealth({ health: { running, down, total } }: { readonly health: Health }) {
  const attention = down === 0 ? "" : `, ${down} ${down === 1 ? "needs" : "need"} attention`;
  return (
    <>
      {/* Apart from the drawn count, which makes way for the row's shortcuts and for the rail. */}
      <span className="sr-only">
        {total === 0 ? ", no servers" : `, ${running} of ${total} running${attention}`}
      </span>
      <span
        aria-hidden
        data-project-count=""
        className={cn(
          "flex shrink-0 items-center gap-1 text-xs tabular-nums group-data-[collapsible=icon]:hidden",
          down > 0 && "font-medium text-warning-foreground",
        )}
      >
        {/* A fixed slot each, so the marks and counts line up down the list. */}
        <span className="grid size-3 shrink-0 place-items-center">
          {down > 0 ? (
            <TriangleAlert className="size-3!" />
          ) : total > 0 ? (
            <StatusDot tone={running > 0 ? "ok" : "idle"} className="size-1.5" />
          ) : null}
        </span>
        <span className="min-w-8">{total === 0 ? total : `${running}/${total}`}</span>
      </span>
    </>
  );
}

const projectOf = (route: Route) =>
  route.page === "project" || route.page === "new-server" ? route.project : null;

function ProjectItem({
  org,
  project,
  health,
  active,
  look,
  pinned,
  onTogglePin,
}: {
  readonly org: string;
  readonly project: Schemas["Project"];
  readonly health: Health | undefined;
  readonly active: boolean;
  readonly look: Look;
  readonly pinned: boolean;
  readonly onTogglePin: () => void;
}) {
  const close = useClose();
  return (
    <SidebarMenuItem data-sidebar-project="">
      <SidebarMenuButton
        render={
          <Link
            to={paths.project(org, project.id)}
            onClick={close}
            aria-current={active ? "page" : undefined}
          />
        }
        isActive={active}
        tooltip={project.name}
      >
        <ProjectGlyph look={look} />
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="truncate">{project.name}</span>
          {pinned ? (
            <Pin
              aria-label="Pinned"
              role="img"
              className="size-3! shrink-0 text-sidebar-foreground/50"
            />
          ) : null}
        </span>
        {health === undefined ? null : <ProjectHealth health={health} />}
      </SidebarMenuButton>
      <ProjectMenu
        org={org}
        project={project}
        pinned={pinned}
        onTogglePin={onTogglePin}
        sidebar
        side="right"
        align="start"
        onNavigate={close}
        trigger={<SidebarMenuAction aria-label={`Actions for ${project.name}`} />}
      />
    </SidebarMenuItem>
  );
}

function Unread({ what, retry }: { readonly what: string; readonly retry: () => void }) {
  return (
    <p className="flex flex-wrap items-baseline gap-x-2 px-2 py-1.5 text-xs text-destructive-foreground group-data-[collapsible=icon]:hidden">
      Could not load {what}
      <button type="button" className="underline" onClick={retry}>
        Try again
      </button>
    </p>
  );
}

function OrganisationNav({ org, route }: { readonly org: string; readonly route: Route }) {
  const { isMobile } = useSidebar();
  const read = remoteOf(useQuery(projectsQuery(org)), (data) => data.projects);
  const pins = useProjectPins();
  const togglePin = useTogglePin();
  const projects = pinnedFirst(answered(read) ? read.data : [], pins, (project) => project.id);
  const healths = useQueries({
    queries: projects.map((project) => unitsQuery(project.id)),
    combine: (results) => results.map((result) => result.data && healthOf(result.data.units)),
  });
  const create = useCapability({ action: "project.create", targets: { org } });
  const [adding, setAdding] = useState(false);
  const current = projectOf(route);
  return (
    <>
      <SidebarGroup className={DIVIDED}>
        <SidebarGroupLabel>
          Projects
          {create.allowed ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <SidebarGroupAction aria-label="New project" onClick={() => setAdding(true)} />
                }
              >
                <Plus />
              </TooltipTrigger>
              <TooltipContent side="right">New project</TooltipContent>
            </Tooltip>
          ) : null}
        </SidebarGroupLabel>
        <SidebarGroupContent>
          <SidebarMenu>
            {projects.map((project, index) => (
              <ProjectItem
                key={project.id}
                org={org}
                project={project}
                health={healths[index]}
                active={current === project.id}
                look={lookOf(project)}
                pinned={pins.includes(project.id)}
                onTogglePin={() => togglePin({ projectId: project.id })}
              />
            ))}
            {read.state === "empty" ? (
              <p className="px-2 py-1.5 text-xs text-sidebar-foreground/60 group-data-[collapsible=icon]:hidden">
                No projects yet
              </p>
            ) : null}
            {read.state === "failed" ? <Unread what="projects" retry={read.retry} /> : null}
          </SidebarMenu>
        </SidebarGroupContent>
        {adding ? <NewProjectDialog org={org} onClose={() => setAdding(false)} /> : null}
      </SidebarGroup>
      {/* The project list determines the position of every organisation link. */}
      {isMobile && read.state !== "loading" ? <OrgNav org={org} route={route} /> : null}
    </>
  );
}

const ORG_TAB_ICONS: Readonly<Record<OrgTab, LucideIcon>> = {
  members: Users,
  roles: ShieldCheck,
  budget: Wallet,
  integrations: Globe,
  settings: Settings,
};

function SharedItem({ org, route }: { readonly org: string; readonly route: Route }) {
  const gate = useCapability({ action: "share.list", targets: { org } });
  const incoming = useQuery({ ...orgSharesQuery(org), enabled: gate.allowed }).data?.incoming;
  if (!gate.allowed) return null;
  return (
    <NavItem
      to={paths.shared(org)}
      icon={Share2}
      label="Shared"
      active={route.page === "shared"}
      count={incoming === undefined ? 0 : activeShares(incoming).length}
    />
  );
}

function OrgNav({ org, route }: { readonly org: string; readonly route: Route }) {
  const tabs = visibleTabs(useOrgTabGates(org));
  const current = route.page === "org" ? route.tab : null;
  return (
    <SidebarGroup className={DIVIDED}>
      <SidebarGroupLabel>Organisation</SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu>
          {tabs.map((tab) => (
            <NavItem
              key={tab}
              to={paths.org(org, tab)}
              icon={ORG_TAB_ICONS[tab]}
              label={ORG_TAB_LABELS[tab]}
              active={current === tab}
              replace={route.page === "org" && route.org === org && route.role === null}
            />
          ))}
          <SharedItem org={org} route={route} />
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}

interface Presence {
  readonly tone: "danger" | "ok" | "warn" | "busy";
  readonly label: string;
}

const PRESENCES: Readonly<Record<Liveness["state"], Presence>> = {
  live: { tone: "ok", label: "Live" },
  reconnecting: { tone: "warn", label: "Reconnecting" },
  connecting: { tone: "busy", label: "Connecting" },
  offline: { tone: "danger", label: "Offline" },
};

function PresenceLine() {
  const health = useQuery(healthzQuery);
  const live = useLiveness();
  const view = health.isError ? PRESENCES.offline : PRESENCES[live.state];
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs text-sidebar-foreground/70">
      <StatusDot tone={view.tone} className="size-1.5 shrink-0" />
      <span className="shrink-0">{view.label}</span>
    </span>
  );
}

function Release() {
  const nodeName = useQuery(nodeIdentityQuery).data?.node.name;
  const version = useQuery(healthzQuery).data?.version;
  return (
    <p className="mt-1 flex min-w-0 gap-2 border-t px-2 pt-1.5 pb-1 text-2xs text-muted-foreground">
      {nodeName === undefined || nodeName === "" ? null : (
        <span className="truncate">{nodeName}</span>
      )}
      <span className="shrink-0">
        {version === undefined || version === "" ? "alloco" : `alloco ${version}`}
      </span>
    </p>
  );
}

function SidebarDropdown({
  position,
  label,
  round = false,
  mark,
  summary,
  children,
}: {
  readonly position: "top" | "bottom";
  readonly label: string;
  /** Round the collapsed rail's button to match a round mark, like an avatar. */
  readonly round?: boolean;
  readonly mark: ReactNode;
  readonly summary: ReactNode;
  readonly children: ReactNode;
}) {
  const { isMobile, state } = useSidebar();
  const rail = state === "collapsed" && !isMobile;
  const top = position === "top";
  return (
    <SidebarMenu>
      <SidebarMenuItem
        className={cn(
          "group-data-[state=expanded]:-mx-2",
          top && "group-data-[collapsible=icon]:-mx-4",
        )}
      >
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <SidebarMenuButton
                size="lg"
                tooltip={label}
                aria-label={label}
                data-round={round ? "" : undefined}
                className="bg-background/40 inset-ring inset-ring-sidebar-border aria-expanded:bg-sidebar-accent aria-expanded:text-sidebar-accent-foreground"
              />
            }
          >
            {mark}
            <span className="grid min-w-0 flex-1 text-left leading-tight">{summary}</span>
            <ChevronsUpDown className="ml-auto opacity-60 group-data-[collapsible=icon]:hidden" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side={rail ? "right" : top ? "bottom" : "top"}
            align={rail && !top ? "end" : "start"}
            sideOffset={6}
            className={rail ? "w-60" : undefined}
          >
            {children}
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

function OrgSwitcher({ org }: { readonly org: string | null }) {
  const read = remoteOf(useQuery(orgsQuery), (data) => data.organisations);
  const orgs = answered(read) ? read.data : [];
  const current = orgs.find((each) => each.id === org) ?? PLACEHOLDERS[read.state];
  const create = useCapability({ action: "org.create", targets: {} });
  const [adding, setAdding] = useState(false);
  const close = useClose();
  return (
    <>
      <SidebarDropdown
        position="top"
        label={`Switch organisation, ${current.name}`}
        mark={
          current.id ? (
            <OrgMark id={current.id} name={current.name} />
          ) : (
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted">
              <Building2 />
            </span>
          )
        }
        summary={<span className="truncate text-sm font-medium">{current.name}</span>}
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel>Organisations</DropdownMenuLabel>
          {orgs.map((each) => (
            <OrgItem key={each.id} each={each} current={each.id === org} />
          ))}
          {read.state === "failed" ? (
            <DropdownMenuItem onClick={read.retry}>Retry loading organisations</DropdownMenuItem>
          ) : null}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onClick={() => {
            close();
            navigate(paths.orgs);
          }}
        >
          <Building2 />
          All organisations
        </DropdownMenuItem>
        {create.allowed ? (
          <DropdownMenuItem onClick={() => setAdding(true)}>
            <Plus />
            New organisation
          </DropdownMenuItem>
        ) : null}
      </SidebarDropdown>
      {adding ? (
        <NewOrgDialog
          onCreated={(made) => {
            close();
            navigate(paths.home(made.id));
          }}
          onClose={() => setAdding(false)}
        />
      ) : null}
    </>
  );
}

function AccountMenu({ me }: { readonly me: Schemas["Me"] }) {
  const signOut = useSignOut();
  const close = useClose();
  const go = (to: string) => {
    close();
    navigate(to);
  };
  const name = me.person.username;
  return (
    <SidebarDropdown
      position="bottom"
      label={`Account menu, ${name}`}
      round
      mark={
        <Avatar aria-hidden>
          <AvatarFallback className="font-semibold">{name.charAt(0).toUpperCase()}</AvatarFallback>
        </Avatar>
      }
      summary={
        <>
          <span className="truncate text-sm font-medium">{name}</span>
          <PresenceLine />
        </>
      }
    >
      <DropdownMenuItem onClick={() => go(paths.account)}>
        <KeyRound />
        Account & tokens
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        closeOnClick={false}
        disabled={signOut.isPending}
        onClick={() => signOut.mutate()}
      >
        <span className="relative grid place-items-center">
          <LogOut className={cn(signOut.isPending && "animate-grace-out")} />
          {signOut.isPending ? <Spinner className="absolute" /> : null}
        </span>
        {signOut.isPending ? "Signing out…" : "Sign out"}
      </DropdownMenuItem>
      <Release />
    </SidebarDropdown>
  );
}

/** The scrolling middle of the sidebar; its edges fade where more of the list lies beyond them. */
function NavScroll({ children }: { readonly children: ReactNode }) {
  const list = useScrollEdges("y");
  return (
    <SidebarContent ref={list.watch} onScroll={list.onScroll} className={list.fade}>
      <div className="flex min-h-full flex-col">{children}</div>
    </SidebarContent>
  );
}

/** The node's own pages, beside the account: the first of them its reader may open. */
function NodeLink({ me, route }: { readonly me: Schemas["Me"]; readonly route: Route }) {
  const [first] = nodeTabsOf(me);
  if (first === undefined) return null;
  return (
    <SidebarMenu>
      <NavItem to={paths.node(first)} icon={Server} label="Node" active={route.page === "node"} />
    </SidebarMenu>
  );
}

/** Reads the last check made by the node. Opening the sidebar never starts an update or a check. */
const useRelease = (enabled: boolean) => {
  const status = useQuery({
    ...systemUpdateQuery,
    staleTime: 60_000,
    refetchInterval: 300_000,
    enabled,
  });
  return !enabled || !status.data || status.isError ? null : offeredRelease(status.data);
};

/** The way into Settings, which takes over the sidebar's slot, and whether an update waits there. */
function SettingsLink({ to, update }: { readonly to: string; readonly update: boolean }) {
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton
          tooltip={update ? "Settings, 1 update" : "Settings"}
          render={<Link to={to} />}
        >
          <span className="relative flex shrink-0">
            <Settings />
            {update ? (
              <span className="absolute -top-0.5 -right-0.5 hidden size-2 rounded-full bg-info ring-2 ring-sidebar group-data-[collapsible=icon]:block" />
            ) : null}
          </span>
          <span className="min-w-0 flex-1 truncate">Settings</span>
          {update ? <span className="shrink-0 text-xs text-info-foreground">1 update</span> : null}
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

function UpdateLink({ release }: { readonly release: { readonly version: string } }) {
  const close = useClose();
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton
          tooltip={`Update to ${release.version}`}
          render={<Link to={paths.node("system")} onClick={close} />}
        >
          <ArrowUpCircle className="text-brand" />
          <span className="truncate">Update available</span>
          <span className="ml-auto truncate font-mono text-2xs text-muted-foreground">
            {release.version}
          </span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

export function Sidebar({
  me,
  org,
  route,
}: {
  readonly me: Schemas["Me"];
  readonly org: string | null;
  readonly route: Route;
}) {
  const { isMobile, state, setOpenMobile } = useSidebar();
  const release = useRelease(holdsOnNode(me, "node.settings"));
  const app = (
    <>
      {/* pl-1 puts the A's centre over the nav icons' (16 px in), open or collapsed. */}
      <SidebarHeader>
        {isMobile ? (
          <div className="grid grid-cols-label-value items-center gap-1">
            <ThemeMenu>
              <AllocoLogo open className="[&_svg]:size-full!" />
            </ThemeMenu>
            <Button
              variant="ghost"
              size="icon"
              className="size-11 shrink-0"
              aria-label="Close sidebar"
              onClick={() => setOpenMobile(false)}
            >
              <X />
            </Button>
          </div>
        ) : (
          <div className="flex h-8 items-center pl-1">
            <AllocoLogo open={state === "expanded"} />
          </div>
        )}
        <OrgSwitcher org={org} />
      </SidebarHeader>
      <NavScroll>
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              {org === null ? null : (
                <NavItem
                  to={paths.home(org)}
                  icon={Layers}
                  label="Fleet"
                  active={route.page === "home" || route.page === "root"}
                />
              )}
              {org === null ? null : (
                <NavItem
                  to={paths.history(org)}
                  icon={Activity}
                  label="Activity"
                  active={route.page === "history"}
                />
              )}
              <NavItem
                to={paths.recipes}
                icon={BookOpen}
                label="Recipes"
                active={
                  route.page === "recipes" || route.page === "recipe" || route.page === "new-recipe"
                }
              />
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        {org === null ? null : <OrganisationNav org={org} route={route} />}
      </NavScroll>
      <SidebarFooter
        className={cn(
          !isMobile &&
            "border-t border-transparent group-data-[state=expanded]:border-sidebar-border",
        )}
      >
        {isMobile ? (
          <>
            {release === null ? null : <UpdateLink release={release} />}
            <NodeLink me={me} route={route} />
          </>
        ) : (
          <SettingsLink to={settingsEntry(me, org)} update={release !== null} />
        )}
        <AccountMenu me={me} />
      </SidebarFooter>
    </>
  );
  // The phone's drawer still lists every page itself.
  if (isMobile) return <Frame variant="inset">{app}</Frame>;
  const settings = inSettings(route);
  return (
    <Frame variant="inset" collapsible={settings ? "offcanvas" : "icon"}>
      <div
        data-sidebar-panel="app"
        data-shown={settings ? undefined : ""}
        inert={settings}
        className="flex min-h-0 w-full flex-1 flex-col"
      >
        {app}
      </div>
      <div
        data-sidebar-panel="settings"
        data-shown={settings ? "" : undefined}
        inert={!settings || state === "collapsed"}
        className="absolute inset-y-2 left-2 z-1 flex w-60 flex-col rounded-xl bg-background shadow-sm ring-1 ring-foreground/6"
      >
        <SettingsNav me={me} org={org} route={route} open={settings} update={release !== null} />
      </div>
    </Frame>
  );
}
