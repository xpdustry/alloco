import { useQueries, useQuery } from "@tanstack/react-query";
import {
  Activity,
  Building2,
  Check,
  ChevronsUpDown,
  Palette,
  Globe,
  History,
  House,
  KeyRound,
  LogOut,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  ScrollText,
  Server,
  Settings,
  Share2,
  ShieldCheck,
  Users,
  Wallet,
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
import { NewOrgDialog } from "../org/NewOrgDialog.tsx";
import { ORG_TAB_LABELS, useOrgTabGates, visibleTabs } from "../org/tabs.ts";
import { togglePin, usePins } from "../pins/pins.ts";
import { IconPicker } from "../projects/IconPicker.tsx";
import { type Look, lookOf, useLooks } from "../projects/look.ts";
import { NewProjectDialog } from "../projects/ProjectDialogs.tsx";
import { ProjectGlyph } from "../projects/ProjectIcon.tsx";
import { activeShares } from "../shares/shares.ts";
import { AllocoLogo } from "../ui/AllocoLogo.tsx";
import { cn } from "../ui/cn.ts";
import { useScrollEdges } from "../ui/scrollEdges.ts";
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
import { Link } from "./Link.tsx";
import { holdsOnNode } from "./me.ts";
import { OrgMark } from "./OrgMark.tsx";
import { navigate, paths, type OrgTab, type Route } from "./router.ts";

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
  count = 0,
}: {
  readonly to: string;
  readonly icon: LucideIcon;
  readonly label: string;
  readonly active: boolean;
  readonly count?: number;
}) {
  const close = useClose();
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        render={<Link to={to} onClick={close} aria-current={active ? "page" : undefined} />}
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

const projectOf = (route: Route) =>
  route.page === "project" || route.page === "new-server" ? route.project : null;

function ProjectItem({
  org,
  project,
  units,
  active,
  look,
  pinned,
  onTogglePin,
}: {
  readonly org: string;
  readonly project: Schemas["Project"];
  readonly units: number | undefined;
  readonly active: boolean;
  readonly look: Look;
  readonly pinned: boolean;
  readonly onTogglePin: () => void;
}) {
  const close = useClose();
  const create = useCapability({ action: "unit.create", targets: { project: project.id } });
  const [picking, setPicking] = useState(false);
  const go = (to: string) => {
    close();
    navigate(to);
  };
  return (
    <SidebarMenuItem>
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
        <span>{project.name}</span>
      </SidebarMenuButton>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <SidebarMenuAction
              showOnHover
              className="md:group-focus-within/menu-item:opacity-100! md:group-hover/menu-item:opacity-100! md:aria-expanded:opacity-100!"
              aria-label={`Actions for ${project.name}`}
            />
          }
        >
          <MoreHorizontal />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="start" className="w-auto min-w-44">
          <DropdownMenuItem onClick={onTogglePin}>
            {pinned ? <PinOff /> : <Pin />}
            {pinned ? "Unpin from sidebar" : "Pin to sidebar"}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => go(paths.project(org, project.id))}>
            <Server />
            Servers
          </DropdownMenuItem>
          {create.allowed ? (
            <DropdownMenuItem onClick={() => go(paths.newServer(org, project.id))}>
              <Plus />
              New server
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => setPicking(true)}>
            <Palette />
            Change icon…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {/* ! overrides shadcn's md:opacity-0 regardless of Tailwind output order. */}
      {units === undefined ? null : (
        <SidebarMenuBadge className="max-md:right-8 md:group-focus-within/menu-item:opacity-0! md:group-hover/menu-item:opacity-0! md:group-has-[[aria-expanded=true]]/menu-item:opacity-0!">
          {units}
        </SidebarMenuBadge>
      )}
      {picking ? (
        <IconPicker
          project={project.id}
          name={project.name}
          look={look}
          onClose={() => setPicking(false)}
        />
      ) : null}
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

/** Pinned projects first, in the order they were pinned, then the rest as listed. */
const pinnedFirst = <T extends { readonly id: string }>(
  projects: ReadonlyArray<T>,
  pins: ReadonlyArray<string>,
): ReadonlyArray<T> => [
  ...pins.flatMap((pin) => projects.filter((project) => project.id === pin)),
  ...projects.filter((project) => !pins.includes(project.id)),
];

function ProjectNav({
  org,
  person,
  route,
}: {
  readonly org: string;
  readonly person: string;
  readonly route: Route;
}) {
  const read = remoteOf(useQuery(projectsQuery(org)), (data) => data.projects);
  const pins = usePins(person);
  const looks = useLooks();
  const projects = pinnedFirst(answered(read) ? read.data : [], pins);
  const counts = useQueries({
    queries: projects.map((project) => unitsQuery(project.id)),
    combine: (results) => results.map((result) => result.data?.units.length),
  });
  const create = useCapability({ action: "project.create", targets: { org } });
  const [adding, setAdding] = useState(false);
  const close = useClose();
  const current = projectOf(route);
  return (
    <SidebarGroup>
      <SidebarGroupLabel
        render={<Link to={paths.projects(org)} onClick={close} />}
        className={cn(
          "transition-colors hover:bg-sidebar-accent/60 hover:text-sidebar-foreground",
          route.page === "projects" && "bg-sidebar-accent text-sidebar-foreground",
        )}
      >
        Projects
      </SidebarGroupLabel>
      {create.allowed ? (
        <Tooltip>
          <TooltipTrigger
            render={<SidebarGroupAction aria-label="New project" onClick={() => setAdding(true)} />}
          >
            <Plus />
          </TooltipTrigger>
          <TooltipContent side="right">New project</TooltipContent>
        </Tooltip>
      ) : null}
      <SidebarGroupContent>
        <SidebarMenu>
          {projects.map((project, index) => (
            <ProjectItem
              key={project.id}
              org={org}
              project={project}
              units={counts[index]}
              active={current === project.id}
              look={lookOf(looks, project.id)}
              pinned={pins.includes(project.id)}
              onTogglePin={() => togglePin(person, project.id)}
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
    <SidebarGroup>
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

/** `<username> · <dot> Live`: who is signed in, and whether the node's stream is live. */
function PresenceLine({ name }: { readonly name: string }) {
  const health = useQuery(healthzQuery);
  const live = useLiveness();
  const view = health.isError ? PRESENCES.offline : PRESENCES[live.state];
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs text-sidebar-foreground/70">
      <span className="truncate">{name}</span>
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

/**
 * The one card at the bottom (variant 7C): the organisation and who is signed in. It opens the
 * organisation switcher, the node, the account and sign-out in one menu at the sidebar's width.
 */
function ContextCard({ me, org }: { readonly me: Schemas["Me"]; readonly org: string | null }) {
  const read = remoteOf(useQuery(orgsQuery), (data) => data.organisations);
  const orgs = answered(read) ? read.data : [];
  const current = orgs.find((each) => each.id === org) ?? PLACEHOLDERS[read.state];
  const create = useCapability({ action: "org.create", targets: {} });
  const signOut = useSignOut();
  const [adding, setAdding] = useState(false);
  const { isMobile, state } = useSidebar();
  const rail = state === "collapsed" && !isMobile;
  const close = useClose();
  const go = (to: string) => {
    close();
    navigate(to);
  };
  const name = me.person.username;
  const node = holdsOnNode(me, "node", "read");
  const people = holdsOnNode(me, "access", "read");
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <SidebarMenuButton
                size="lg"
                tooltip={current.name}
                aria-label={`${current.name} as ${name}: organisations, node and account`}
                className="border border-sidebar-border bg-background/40 group-data-[collapsible=icon]:border-transparent group-data-[collapsible=icon]:bg-transparent aria-expanded:bg-sidebar-accent aria-expanded:text-sidebar-accent-foreground"
              />
            }
          >
            <OrgMark id={current.id} name={current.name} />
            <span className="grid min-w-0 flex-1 text-left leading-tight">
              <span className="truncate text-sm font-medium">{current.name}</span>
              <PresenceLine name={name} />
            </span>
            <ChevronsUpDown className="ml-auto opacity-60" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side={rail ? "right" : "top"}
            align={rail ? "end" : "start"}
            sideOffset={6}
            className={rail ? "w-60" : undefined}
          >
            <DropdownMenuGroup>
              <DropdownMenuLabel>Organisations</DropdownMenuLabel>
              {orgs.map((each) => (
                <OrgItem key={each.id} each={each} current={each.id === org} />
              ))}
              <DropdownMenuItem onClick={() => go(paths.orgs)}>
                <Building2 />
                All organisations
              </DropdownMenuItem>
              {create.allowed ? (
                <DropdownMenuItem onClick={() => setAdding(true)}>
                  <Plus />
                  New organisation
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuGroup>
            {node || people ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => go(node ? paths.node() : paths.node("people"))}>
                  <Activity />
                  Node
                </DropdownMenuItem>
              </>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => go(paths.account)}>
              <KeyRound />
              Account & tokens
            </DropdownMenuItem>
            <DropdownMenuItem
              closeOnClick={false}
              disabled={signOut.isPending}
              onClick={() => signOut.mutate()}
            >
              {signOut.isPending ? <Spinner /> : <LogOut />}
              {signOut.isPending ? "Signing out..." : "Sign out"}
            </DropdownMenuItem>
            <Release />
          </DropdownMenuContent>
        </DropdownMenu>
        {adding ? (
          <NewOrgDialog
            onCreated={(made) => {
              close();
              navigate(paths.home(made.id));
            }}
            onClose={() => setAdding(false)}
          />
        ) : null}
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

const FADES = {
  none: "",
  above: "fade-above",
  below: "fade-below",
  both: "fade-both",
} as const;

/** The scrolling middle of the sidebar; its edges fade where more of the list lies beyond them. */
function NavScroll({ children }: { readonly children: ReactNode }) {
  const list = useScrollEdges("y");
  const { start, end } = list.beyond;
  const fade = start ? (end ? "both" : "above") : end ? "below" : "none";
  return (
    <SidebarContent ref={list.watch} onScroll={list.onScroll} className={FADES[fade]}>
      <div className="flex min-h-full flex-col">{children}</div>
    </SidebarContent>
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
  const { isMobile, state } = useSidebar();
  return (
    <Frame variant="inset" collapsible="icon">
      {/* pl-1 puts the A's centre over the nav icons' (16 px in), open or collapsed. */}
      <SidebarHeader>
        <div className="flex h-8 items-center pl-1">
          <AllocoLogo open={isMobile || state === "expanded"} />
        </div>
      </SidebarHeader>
      <NavScroll>
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              {org === null ? null : (
                <NavItem
                  to={paths.home(org)}
                  icon={House}
                  label="Home"
                  active={route.page === "home" || route.page === "root"}
                />
              )}
              {org === null ? null : (
                <NavItem
                  to={paths.history(org)}
                  icon={History}
                  label="History"
                  active={route.page === "history"}
                />
              )}
              <NavItem
                to={paths.recipes}
                icon={ScrollText}
                label="Recipes"
                active={route.page === "recipes" || route.page === "recipe"}
              />
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        {org === null ? null : <ProjectNav org={org} person={me.person.id} route={route} />}
        {org === null ? null : <OrgNav org={org} route={route} />}
      </NavScroll>
      <SidebarFooter>
        <ContextCard me={me} org={org} />
      </SidebarFooter>
    </Frame>
  );
}
