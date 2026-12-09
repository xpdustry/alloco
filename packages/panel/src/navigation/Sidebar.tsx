import { useQueries, useQuery } from "@tanstack/react-query";
import {
  Activity,
  Building2,
  Check,
  ChevronsUpDown,
  Folder,
  Globe,
  History,
  House,
  Inbox,
  KeyRound,
  LogOut,
  MoreHorizontal,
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

import { requestsQuery, useSignOut } from "../api/auth.ts";
import { useCapability } from "../api/capabilities.ts";
import { orgsQuery, projectsQuery, unitsQuery } from "../api/catalog.ts";
import { healthzQuery, type Schemas } from "../api/client.ts";
import { useLiveness, type Liveness } from "../api/events.ts";
import { nodeIdentityQuery } from "../api/node.ts";
import { answered, type RemoteData, remoteOf } from "../api/remote.ts";
import { orgSharesQuery } from "../api/shares.ts";
import { NewOrgDialog } from "../org/NewOrgDialog.tsx";
import { ORG_TAB_LABELS, useOrgTabGates, visibleTabs } from "../org/tabs.ts";
import { NewProjectDialog } from "../projects/ProjectDialogs.tsx";
import { activeShares } from "../shares/shares.ts";
import { cn } from "../ui/cn.ts";
import { Badge } from "../ui/reui/badge.tsx";
import { useScrollEdges } from "../ui/scrollEdges.ts";
import { Avatar, AvatarFallback } from "../ui/shadcn/avatar.tsx";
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

function OrgSwitcher({ org }: { readonly org: string | null }) {
  const read = remoteOf(useQuery(orgsQuery), (data) => data.organisations);
  const orgs = answered(read) ? read.data : [];
  const nodeName = useQuery(nodeIdentityQuery).data?.node.name;
  const current = orgs.find((each) => each.id === org) ?? PLACEHOLDERS[read.state];
  const create = useCapability({ action: "org.create", targets: {} });
  const [adding, setAdding] = useState(false);
  const { isMobile } = useSidebar();
  const close = useClose();
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <SidebarMenuButton
                size="lg"
                aria-label="Switch organisation"
                className="aria-expanded:bg-sidebar-accent aria-expanded:text-sidebar-accent-foreground"
              />
            }
          >
            <OrgMark id={current.id} name={current.name} />
            <span className="grid min-w-0 flex-1 text-left leading-tight">
              <span className="truncate text-sm font-medium">{current.name}</span>
              <span className="truncate text-xs text-sidebar-foreground/70">
                {nodeName || "alloco"}
              </span>
            </span>
            <ChevronsUpDown className="ml-auto opacity-60" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side={isMobile ? "bottom" : "right"}
            align="start"
            className="w-auto min-w-56"
          >
            <DropdownMenuGroup>
              <DropdownMenuLabel>Organisations</DropdownMenuLabel>
              {orgs.map((each) => (
                <OrgItem key={each.id} each={each} current={each.id === org} />
              ))}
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

function NavItem({
  to,
  icon: Glyph,
  label,
  active,
  badge = 0,
  count = 0,
}: {
  readonly to: string;
  readonly icon: LucideIcon;
  readonly label: string;
  readonly active: boolean;
  readonly badge?: number;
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
      {badge > 0 ? (
        <SidebarMenuBadge>
          <Badge size="sm" radius="full" className="tabular-nums">
            {badge}
          </Badge>
        </SidebarMenuBadge>
      ) : null}
      {badge === 0 && count > 0 ? <SidebarMenuBadge>{count}</SidebarMenuBadge> : null}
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
}: {
  readonly org: string;
  readonly project: Schemas["Project"];
  readonly units: number | undefined;
  readonly active: boolean;
}) {
  const close = useClose();
  const create = useCapability({ action: "unit.create", targets: { project: project.id } });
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
        <Folder />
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
          <DropdownMenuItem onClick={() => go(paths.project(org, project.id))}>
            <Server />
            Servers
          </DropdownMenuItem>
          {create.allowed ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => go(paths.newServer(org, project.id))}>
                <Plus />
                New server
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {/* ! overrides shadcn's md:opacity-0 regardless of Tailwind output order. */}
      {units === undefined ? null : (
        <SidebarMenuBadge className="max-md:right-8 md:group-focus-within/menu-item:opacity-0! md:group-hover/menu-item:opacity-0! md:group-has-[[aria-expanded=true]]/menu-item:opacity-0!">
          {units}
        </SidebarMenuBadge>
      )}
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

function ProjectNav({ org, route }: { readonly org: string; readonly route: Route }) {
  const read = remoteOf(useQuery(projectsQuery(org)), (data) => data.projects);
  const projects = answered(read) ? read.data : [];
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

function NodeNav({ route }: { readonly route: Route }) {
  return (
    <SidebarGroup>
      <SidebarGroupLabel>Node</SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu>
          <NavItem
            to={paths.recipes}
            icon={ScrollText}
            label="Recipes"
            active={route.page === "recipes" || route.page === "recipe"}
          />
          <NavItem to={paths.node()} icon={Activity} label="Node" active={route.page === "node"} />
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}

interface StatusView {
  readonly tone: "danger" | "ok" | "warn" | "busy";
  readonly label: string;
}

const UNREACHABLE: StatusView = { tone: "danger", label: "Node unreachable" };

const LIVENESS_VIEWS: Readonly<Record<Liveness["state"], (version: string) => StatusView>> = {
  live: (version) => ({
    tone: "ok",
    label: version === "" ? "Connected" : `Live, alloco ${version}`,
  }),
  reconnecting: () => ({ tone: "warn", label: "Reconnecting..." }),
  connecting: () => ({ tone: "busy", label: "Connecting..." }),
  offline: () => ({ tone: "danger", label: "Offline" }),
};

function NodeStatus() {
  const health = useQuery(healthzQuery);
  const live = useLiveness();
  const view =
    health.isError && live.state !== "offline"
      ? UNREACHABLE
      : // oxlint-disable-next-line alloco/no-empty-query-fallback -- a live stream without the version yet reads "Connected"; a node that does not answer reads "Node unreachable" above.
        LIVENESS_VIEWS[live.state](health.data?.version ?? "");
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs text-sidebar-foreground/70">
      <StatusDot tone={view.tone} className="size-1.5" />
      <span className="truncate">{view.label}</span>
    </span>
  );
}

function AccountMenu({ me }: { readonly me: Schemas["Me"] }) {
  const signOut = useSignOut();
  const { isMobile } = useSidebar();
  const close = useClose();
  const go = (to: string) => {
    close();
    navigate(to);
  };
  const name = me.person.username;
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <SidebarMenuButton
                size="lg"
                className="aria-expanded:bg-sidebar-accent aria-expanded:text-sidebar-accent-foreground"
              />
            }
          >
            <Avatar>
              <AvatarFallback>{name.slice(0, 2).toUpperCase()}</AvatarFallback>
            </Avatar>
            <span className="grid min-w-0 flex-1 text-left leading-tight">
              <span className="truncate text-sm font-medium">{name}</span>
              <NodeStatus />
            </span>
            <MoreHorizontal className="ml-auto opacity-60" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side={isMobile ? "top" : "right"}
            align="end"
            className="w-auto min-w-60"
          >
            <DropdownMenuGroup>
              <DropdownMenuItem onClick={() => go(paths.account)}>
                <KeyRound />
                Account and tokens
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              closeOnClick={false}
              disabled={signOut.isPending}
              onClick={() => signOut.mutate()}
            >
              {signOut.isPending ? <Spinner /> : <LogOut />}
              {signOut.isPending ? "Signing out..." : "Sign out"}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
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

const askedOf = (list: Schemas["RequestList"] | undefined) =>
  (list?.requests ?? []).filter((request) => request.state === "asked").length;

export function Sidebar({
  me,
  org,
  route,
}: {
  readonly me: Schemas["Me"];
  readonly org: string | null;
  readonly route: Route;
}) {
  const asked = askedOf(useQuery(requestsQuery).data);
  return (
    <Frame variant="inset" collapsible="icon">
      <SidebarHeader>
        <OrgSwitcher org={org} />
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
              <NavItem
                to={paths.approvals}
                icon={Inbox}
                label="Requests"
                active={route.page === "approvals"}
                badge={asked}
              />
              {org === null ? null : (
                <NavItem
                  to={paths.history(org)}
                  icon={History}
                  label="History"
                  active={route.page === "history"}
                />
              )}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        {org === null ? null : <ProjectNav org={org} route={route} />}
        <div className="mt-auto">
          {org === null ? null : <OrgNav org={org} route={route} />}
          {me.person.nodeAdmin ? <NodeNav route={route} /> : null}
        </div>
      </NavScroll>
      <SidebarFooter>
        <AccountMenu me={me} />
      </SidebarFooter>
    </Frame>
  );
}
