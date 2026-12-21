import "./settingsNav.css";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  HeartPulse,
  History,
  KeyRound,
  Plug,
  Settings,
  Share2,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  User,
  Users,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useState, type ReactNode } from "react";

import { rolesQuery } from "../api/auth.ts";
import { useCapabilities } from "../api/capabilities.ts";
import { orgsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { nodeIdentityQuery } from "../api/node.ts";
import { membershipsQuery } from "../api/orgAdmin.ts";
import { peopleQuery } from "../api/people.ts";
import { orgSharesQuery } from "../api/shares.ts";
import { ORG_TAB_LABELS, orgTabChecks } from "../org/tabs.ts";
import { activeShares } from "../shares/shares.ts";
import { cn } from "../ui/cn.ts";
import { useScrollEdges } from "../ui/scrollEdges.ts";
import { Kbd } from "../ui/shadcn/kbd.tsx";
import {
  SidebarContent,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "../ui/shadcn/sidebar.tsx";
import { Link } from "./Link.tsx";
import { nodeTabFor, nodeTabsOf } from "./me.ts";
import {
  leave as leavePlaces,
  NODE_TAB_LABELS,
  parseRoute,
  pathOf,
  paths,
  type NodeTab,
  type OrgTab,
  type Route,
} from "./router.ts";

export type Scope = "org" | "node" | "you";
type ItemId = `org.${OrgTab | "shared"}` | `node.${NodeTab}` | "you.account";

export interface SettingsItem {
  readonly id: ItemId;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly to: string;
  /** What the node must allow before the item shows. Null once `me` already settles it. */
  readonly needs: Schemas["Check"] | null;
}

interface SettingsScope {
  readonly scope: Scope;
  readonly items: ReadonlyArray<SettingsItem>;
}

const ORG_ORDER = ["settings", "members", "roles", "budget", "integrations"] as const;

export const ORG_SETTINGS_LABELS: Readonly<Record<OrgTab, string>> = {
  ...ORG_TAB_LABELS,
  settings: "General",
};

const ORG_ICONS: Readonly<Record<OrgTab, LucideIcon>> = {
  settings: Settings,
  members: Users,
  roles: ShieldCheck,
  budget: Wallet,
  integrations: Plug,
};

const NODE_ICONS: Readonly<Record<NodeTab, LucideIcon>> = {
  health: HeartPulse,
  people: User,
  roles: ShieldCheck,
  system: SlidersHorizontal,
  logs: Terminal,
  history: History,
};

const SHARED_LABEL = "Shared servers";
const ACCOUNT_LABEL = "Account & tokens";

/** Every setting, grouped by whose it is: the desktop draws it in the sidebar, a phone as the hub. */
const settingsNav = (me: Schemas["Me"], org: string | null): ReadonlyArray<SettingsScope> => {
  const groups: ReadonlyArray<SettingsScope> = [
    { scope: "org", items: org === null ? [] : orgItems(org) },
    {
      scope: "node",
      items: nodeTabsOf(me).map((tab) => ({
        id: `node.${tab}`,
        label: NODE_TAB_LABELS[tab],
        icon: NODE_ICONS[tab],
        to: paths.node(tab),
        needs: null,
      })),
    },
    {
      scope: "you",
      items: [
        {
          id: "you.account",
          label: ACCOUNT_LABEL,
          icon: KeyRound,
          to: paths.account,
          needs: null,
        },
      ],
    },
  ];
  return groups.filter((group) => group.items.length > 0);
};

const orgItems = (org: string): ReadonlyArray<SettingsItem> => {
  const checks = orgTabChecks(org);
  return [
    ...ORG_ORDER.map((tab) => ({
      id: `org.${tab}` as const,
      label: ORG_SETTINGS_LABELS[tab],
      icon: ORG_ICONS[tab],
      to: paths.org(org, tab),
      needs: checks[tab],
    })),
    {
      id: "org.shared",
      label: SHARED_LABEL,
      icon: Share2,
      to: paths.shared(org),
      needs: { action: "share.list", targets: { org } },
    },
  ];
};

/**
 * What of `settingsNav` the person may open, or null until every permission is known, so no row
 * shows and then goes. A check that failed keeps its row: the page it opens says so and retries.
 */
const usePermitted = (
  me: Schemas["Me"],
  org: string | null,
): ReadonlyArray<SettingsScope> | null => {
  const groups = settingsNav(me, org);
  const checks = groups.flatMap((group) =>
    group.items.flatMap((item) => (item.needs === null ? [] : [item.needs])),
  );
  const gates = useCapabilities(checks);
  if (gates.some((gate) => gate.state === "checking")) return null;
  const denied = new Set(checks.filter((_, index) => gates[index]?.state === "denied"));
  return groups.map((group) => ({
    ...group,
    items: group.items.filter((item) => item.needs === null || !denied.has(item.needs)),
  }));
};

/** Where the Settings entry leads: the first page open to the person without asking the node. */
export const settingsEntry = (me: Schemas["Me"], org: string | null) =>
  settingsNav(me, org)
    .flatMap((group) => group.items)
    .find((item) => item.needs === null)?.to ?? paths.account;

type SettingsRoute = Extract<
  Route,
  { readonly page: "org" | "shared" | "node" | "account" | "token" | "connect" }
>;

export const inSettings = (route: Route): route is SettingsRoute =>
  route.page === "org" ||
  route.page === "shared" ||
  route.page === "node" ||
  route.page === "account" ||
  route.page === "token" ||
  route.page === "connect";

/** The row of the page that shows, which for the node is one `me` may open. */
const itemOf = (me: Schemas["Me"], route: SettingsRoute): ItemId => {
  if (route.page === "org") return `org.${route.tab}`;
  if (route.page === "node") return `node.${nodeTabFor(me, route.tab) ?? route.tab}`;
  return route.page === "shared" ? "org.shared" : "you.account";
};

const labelOf = (route: SettingsRoute): string => {
  if (route.page === "org") return ORG_SETTINGS_LABELS[route.tab];
  if (route.page === "node") return NODE_TAB_LABELS[route.tab];
  if (route.page === "connect") return "Connect an agent";
  return route.page === "shared" ? SHARED_LABEL : ACCOUNT_LABEL;
};

/** `/settings` itself: a phone's hub, and on the desktop a stop on the way to the first page. */
export const isHub = (location: string) => parseRoute(pathOf(location)).page === "settings";

const isSettings = (place: string) => inSettings(parseRoute(pathOf(place))) || isHub(place);

const TYPED =
  "input:not([type=range],[type=checkbox],[type=radio]),textarea,[contenteditable=true]";
const FILTER = "[data-quick-filter],[role=search]";

/** What `event` may have changed on the page and Escape could lose, filters aside. */
const editedBy = ({ type, target }: Event) => {
  if (!(target instanceof Element) || target.closest("main") === null) return null;
  const form = target.closest("form");
  if (target.closest(FILTER) !== null || (form?.querySelector(FILTER) ?? null) !== null)
    return null;
  if (type === "input") return form ?? target;
  // Sliders and selects change without an input event, so pressing one in a form counts.
  return target.closest(TYPED) === null ? form : null;
};

/**
 * Escape leaves Settings once nothing nearer wants it: a filter or an open popup keeps it to itself,
 * and a field only lets go of focus.
 */
const useEscape = (active: boolean, leave: () => void) => {
  const onEscape = useEffectEvent(leave);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- listens for Escape on the window, after the page, while Settings is open.
  useEffect(() => {
    if (!active) return;
    // The settings-pages layer removes this: until every form uses useUnsaved, Escape stays on an edited page.
    const edited = new Set<Element>();
    const onEdit = (event: Event) => {
      if (event instanceof KeyboardEvent && ["Escape", "Tab", "Shift"].includes(event.key)) return;
      const at = editedBy(event);
      if (at !== null) edited.add(at);
    };
    const atRisk = () =>
      document.querySelector("[data-unsaved-pill]:not([inert])") === null &&
      [...edited].some((at) => at.isConnected && at.closest("[data-unsaved]") === null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat)
        return;
      // Used here: left alone, it would also close the unsaved-changes prompt that leaving can open.
      event.preventDefault();
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && focused.matches(TYPED)) focused.blur();
      else if (!atRisk()) onEscape();
    };
    const edits = ["input", "pointerdown", "keydown"];
    for (const type of edits) globalThis.addEventListener(type, onEdit, true);
    globalThis.addEventListener("keydown", onKey);
    return () => {
      for (const type of edits) globalThis.removeEventListener(type, onEdit, true);
      globalThis.removeEventListener("keydown", onKey);
    };
  }, [active]);
};

const SCOPES: Readonly<Record<Scope, { readonly label: string; readonly tint: string }>> = {
  org: { label: "Organisation", tint: "text-scope-org" },
  node: { label: "Node", tint: "text-scope-node" },
  you: { label: "You", tint: "text-scope-you" },
};

const scopeOf = (route: SettingsRoute): Scope => {
  if (route.page === "node") return "node";
  return route.page === "org" || route.page === "shared" ? "org" : "you";
};

export const settingsScopeLabel = (route: SettingsRoute) => SCOPES[scopeOf(route)].label;

/** Settings, whose, then the page: an organisation and the node each have Roles. */
export const settingsCrumbs = (
  route: SettingsRoute,
  token: string | undefined,
): ReadonlyArray<{ readonly label: string; readonly to?: string }> => {
  const above = [{ label: "Settings" }, { label: settingsScopeLabel(route) }];
  if (route.page !== "token") return [...above, { label: labelOf(route) }];
  return [...above, { label: ACCOUNT_LABEL, to: paths.account }, { label: token ?? "Agent token" }];
};

/** Whose settings these are, above a group in the sidebar and above the page's title. */
export function ScopeLabel({
  scope,
  name,
}: {
  readonly scope: Scope;
  readonly name: string | undefined;
}) {
  return (
    <>
      <span className={cn("shrink-0 font-semibold", SCOPES[scope].tint)}>
        {SCOPES[scope].label}
      </span>
      {name === undefined || name === "" ? null : <span className="truncate">{name}</span>}
    </>
  );
}

/** What stands beside some rows: how many there are, once it is known. */
const useAsides = (
  groups: ReadonlyArray<SettingsScope> | null,
  org: string,
  open: boolean,
): Partial<Record<ItemId, number>> => {
  const has = (id: ItemId) =>
    open && (groups ?? []).some((group) => group.items.some((item) => item.id === id));
  const members = useQuery({ ...membershipsQuery(`org:${org}`), enabled: has("org.members") }).data;
  const roles = useQuery({ ...rolesQuery(org), enabled: has("org.roles") }).data;
  const shares = useQuery({ ...orgSharesQuery(org), enabled: has("org.shared") }).data;
  const people = useQuery({ ...peopleQuery, enabled: has("node.people") }).data;
  const counts: Partial<Record<ItemId, number>> = {};
  if (members) counts["org.members"] = new Set(members.memberships.map((m) => m.person.id)).size;
  if (roles) counts["org.roles"] = roles.roles.length;
  if (shares) counts["org.shared"] = activeShares(shares.incoming).length;
  if (people) counts["node.people"] = people.people.length;
  return counts;
};

/**
 * What the sidebar and the hub list: the groups, once every permission is known, how many some rows
 * hold, and whose each group is. Counts and the node's name are read only while `open`.
 */
export const useSettingsNav = (me: Schemas["Me"], org: string | null, open: boolean) => {
  const groups = usePermitted(me, org);
  const counts = useAsides(groups, org ?? "", open);
  const orgs = useQuery(orgsQuery).data?.organisations;
  const node = useQuery({ ...nodeIdentityQuery, enabled: open }).data?.node.name;
  const names: Readonly<Record<Scope, string | undefined>> = {
    org: orgs?.find((each) => each.id === org)?.name,
    node,
    you: me.person.username,
  };
  return { groups, counts, names };
};

/** A short screen can open Settings with its page's row below the fold. */
const intoReach = (row: HTMLLIElement | null) => row?.scrollIntoView({ block: "nearest" });

function Item({
  item,
  active,
  children,
}: {
  readonly item: SettingsItem;
  readonly active: boolean;
  readonly children: ReactNode;
}) {
  const Glyph = item.icon;
  return (
    <SidebarMenuItem ref={active ? intoReach : undefined} className="scroll-my-8">
      <SidebarMenuButton
        render={<Link replace to={item.to} aria-current={active ? "page" : undefined} />}
        isActive={active}
        className="data-active:font-medium [&>svg]:text-muted-foreground hover:[&>svg]:text-current data-active:[&>svg]:text-current"
      >
        <Glyph />
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
        {children}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/** Settings in the sidebar's slot. Moving between its pages swaps them in place, so one Back leaves. */
export function SettingsNav({
  me,
  org,
  route,
  open,
  update,
}: {
  readonly me: Schemas["Me"];
  readonly org: string | null;
  readonly route: Route;
  readonly open: boolean;
  /** Whether the node has a checked release to install. */
  readonly update: boolean;
}) {
  const { groups, counts, names } = useSettingsNav(me, org, open);
  const list = useScrollEdges("y");
  // The row stays lit while Settings slides away.
  const [current, setCurrent] = useState(() => (inSettings(route) ? itemOf(me, route) : null));
  const here = inSettings(route) ? itemOf(me, route) : current;
  if (here !== current) setCurrent(here);
  const leave = () => leavePlaces(isSettings, org === null ? "/" : paths.home(org));
  useEscape(open, leave);
  return (
    <>
      <button
        type="button"
        aria-label="Leave Settings"
        aria-keyshortcuts="Escape"
        onClick={leave}
        className="group/leave flex h-12 w-full shrink-0 items-center gap-2 rounded-t-xl border-b px-3 text-left focus-ring-inset pointer-coarse:h-14"
      >
        <span className="grid size-7 shrink-0 place-items-center rounded-md border bg-card/75 text-muted-foreground transition-colors group-hover/leave:bg-muted group-hover/leave:text-foreground pointer-coarse:size-9">
          <ArrowLeft className="size-3.75 motion-safe:transition-transform motion-safe:group-hover/leave:-translate-x-0.5" />
        </span>
        <span className="min-w-0 flex-1 truncate text-base font-semibold text-foreground">
          Settings
        </span>
        <Kbd className="border bg-transparent px-1.5 font-mono text-2xs pointer-coarse:hidden">
          Esc
        </Kbd>
      </button>
      <SidebarContent ref={list.watch} onScroll={list.onScroll} className={cn("p-2", list.fade)}>
        <nav aria-label="Settings" className="flex flex-col">
          {groups?.map((group) => (
            <section
              key={group.scope}
              aria-label={SCOPES[group.scope].label}
              className="not-first:mt-3 not-first:border-t not-first:pt-3"
            >
              <p className="flex items-baseline gap-1.5 px-2 pt-1 pb-1.5 text-xs text-muted-foreground">
                <ScopeLabel scope={group.scope} name={names[group.scope]} />
              </p>
              <SidebarMenu className="gap-0.5">
                {group.items.map((item) => (
                  <Item key={item.id} item={item} active={item.id === current}>
                    {item.id === "node.system" && update ? (
                      <span className="text-xs font-medium text-info-foreground">update</span>
                    ) : (counts[item.id] ?? 0) > 0 ? (
                      <span className="text-xs font-normal text-muted-foreground tabular-nums">
                        {counts[item.id]}
                      </span>
                    ) : null}
                  </Item>
                ))}
              </SidebarMenu>
            </section>
          ))}
        </nav>
      </SidebarContent>
    </>
  );
}
