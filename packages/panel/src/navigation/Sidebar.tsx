import "./sidebarProjects.css";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
  Activity,
  ChevronsUpDown,
  Layers,
  KeyRound,
  LogOut,
  Pin,
  Plus,
  BookOpen,
  Settings,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { useSignOut } from "../api/auth.ts";
import { useCapability } from "../api/capabilities.ts";
import { projectsQuery, unitsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { answered, remoteOf } from "../api/remote.ts";
import { useOfferedRelease } from "../api/system.ts";
import { pinnedFirst, useProjectPins, useTogglePin } from "../pins/pins.ts";
import { type Look, lookOf } from "../projects/look.ts";
import { ProjectGlyph } from "../projects/ProjectIcon.tsx";
import { ProjectMenu } from "../projects/ProjectMenu.tsx";
import { AllocoLogo } from "../ui/AllocoLogo.tsx";
import { cn } from "../ui/cn.ts";
import { useScrollEdges } from "../ui/scrollEdges.ts";
import { Avatar, AvatarFallback } from "../ui/shadcn/avatar.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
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
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "../ui/shadcn/sidebar.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { StatusDot } from "../ui/StatusDot.tsx";
import { isRunning, needsAttention } from "../units/UnitState.tsx";
import { Link } from "./Link.tsx";
import { holdsOnNode } from "./me.ts";
import { PresenceLine, Release } from "./NodeStatus.tsx";
import { OrgChoices, useShownOrgMark } from "./OrgChoices.tsx";
import { navigate, paths, type Route } from "./router.ts";
import { inSettings, settingsEntry, SettingsNav } from "./SettingsNav.tsx";
import { useShellDialog } from "./ShellDialogs.tsx";

function NavItem({
  to,
  icon: Glyph,
  label,
  active,
}: {
  readonly to: string;
  readonly icon: LucideIcon;
  readonly label: string;
  readonly active: boolean;
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        render={<Link to={to} aria-current={active ? "page" : undefined} />}
        isActive={active}
        tooltip={label}
      >
        <Glyph />
        <span>{label}</span>
      </SidebarMenuButton>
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
  return (
    <SidebarMenuItem data-sidebar-project="">
      <SidebarMenuButton
        render={
          <Link to={paths.project(org, project.id)} aria-current={active ? "page" : undefined} />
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
  const read = remoteOf(useQuery(projectsQuery(org)), (data) => data.projects);
  const pins = useProjectPins();
  const togglePin = useTogglePin();
  const projects = pinnedFirst(answered(read) ? read.data : [], pins, (project) => project.id);
  const healths = useQueries({
    queries: projects.map((project) => unitsQuery(project.id)),
    combine: (results) => results.map((result) => result.data && healthOf(result.data.units)),
  });
  const create = useCapability({ action: "project.create", targets: { org } });
  const openDialog = useShellDialog();
  const current = projectOf(route);
  return (
    <SidebarGroup className={DIVIDED}>
      <SidebarGroupLabel>
        Projects
        {create.allowed ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <SidebarGroupAction
                  aria-label="New project"
                  onClick={() => openDialog({ kind: "new-project", org })}
                />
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
    </SidebarGroup>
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
  const rail = useSidebar().state === "collapsed";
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
  const { name, mark } = useShownOrgMark(org);
  return (
    <SidebarDropdown
      position="top"
      label={`Switch organisation, ${name}`}
      mark={mark}
      summary={<span className="truncate text-sm font-medium">{name}</span>}
    >
      <OrgChoices org={org} />
    </SidebarDropdown>
  );
}

function AccountMenu({ me }: { readonly me: Schemas["Me"] }) {
  const signOut = useSignOut();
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
      <DropdownMenuItem onClick={() => navigate(paths.account)}>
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
      <p className="mt-1 flex min-w-0 gap-2 border-t px-2 pt-1.5 pb-1 text-2xs text-muted-foreground">
        <Release />
      </p>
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

/** The desktop's navigation. A phone has the dock (Dock.tsx) and the Settings hub instead. */
export function Sidebar({
  me,
  org,
  route,
}: {
  readonly me: Schemas["Me"];
  readonly org: string | null;
  readonly route: Route;
}) {
  const { state } = useSidebar();
  const release = useOfferedRelease(holdsOnNode(me, "node.settings"));
  const app = (
    <>
      {/* pl-1 puts the A's centre over the nav icons' (16 px in), open or collapsed. */}
      <SidebarHeader>
        <div className="flex h-8 items-center pl-1">
          <AllocoLogo open={state === "expanded"} />
        </div>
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
      <SidebarFooter className="border-t border-transparent group-data-[state=expanded]:border-sidebar-border">
        <SettingsLink to={settingsEntry(me, org)} update={release !== null} />
        <AccountMenu me={me} />
      </SidebarFooter>
    </>
  );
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
