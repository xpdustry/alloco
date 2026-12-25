import type { Access, Ids } from "@alloco/contract";
import * as Equal from "effect/Equal";
import type { Query } from "effect/ui";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import type { CheckAccess } from "../api/sharedQueries.ts";
import {
  NODE_TAB_LABELS,
  type NodeTab,
  nodeTabFor,
  nodeTabsOf,
  ORG_TAB_LABELS,
  OrgTab,
  paths,
  Route,
} from "../navigation/routes.ts";
import { orgTabCheck } from "../org/orgTabAccess.ts";
import type { IconName } from "../ui/Icons.ts";

type Me = typeof Access.Me.Type;

export type Scope = "org" | "node" | "you";

export interface SettingsPage {
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
  readonly to: string;
  /** What the node must allow before the page shows. Null once `me` settles it. */
  readonly check: Access.Check | null;
}

export interface SettingsGroup {
  readonly scope: Scope;
  readonly pages: ReadonlyArray<SettingsPage>;
}

export const SCOPES: Readonly<Record<Scope, { readonly label: string; readonly tint: string }>> = {
  org: { label: "Organisation", tint: "text-scope-org" },
  node: { label: "Node", tint: "text-scope-node" },
  you: { label: "You", tint: "text-scope-you" },
};

const ORG_ICONS = {
  settings: "settings",
  members: "users",
  roles: "shieldCheck",
  budget: "wallet",
  integrations: "plug",
  shared: "share",
} as const satisfies Readonly<Record<OrgTab, IconName>>;

const NODE_ICONS = {
  health: "heart",
  people: "user",
  roles: "shieldCheck",
  system: "sliders",
  logs: "terminal",
  history: "history",
} as const satisfies Readonly<Record<NodeTab, IconName>>;

const ACCOUNT = "Account & tokens";

export const settingsGroups = (
  me: Pick<Me, "node">,
  orgId: Ids.OrgId | null,
): ReadonlyArray<SettingsGroup> => {
  const groups: ReadonlyArray<SettingsGroup> = [
    {
      scope: "org",
      pages:
        orgId === null
          ? []
          : OrgTab.literals.map((tab) => ({
              id: `org.${tab}`,
              label: ORG_TAB_LABELS[tab],
              icon: ORG_ICONS[tab],
              to: paths.organisation(orgId, tab),
              check: orgTabCheck(orgId, tab),
            })),
    },
    {
      scope: "node",
      pages: nodeTabsOf(me).map((tab) => ({
        id: `node.${tab}`,
        label: NODE_TAB_LABELS[tab],
        icon: NODE_ICONS[tab],
        to: paths.node(tab),
        check: null,
      })),
    },
    {
      scope: "you",
      pages: [{ id: "you.account", label: ACCOUNT, icon: "key", to: paths.account, check: null }],
    },
  ];
  return groups.filter(({ pages }) => pages.length > 0);
};

export const checksIn = (groups: ReadonlyArray<SettingsGroup>): ReadonlyArray<Access.Check> =>
  groups.flatMap(({ pages }) => pages.flatMap(({ check }) => (check === null ? [] : [check])));

/** The groups the person may open, or null while the node is still answering. */
export const openGroups = (
  groups: ReadonlyArray<SettingsGroup>,
  answers: Query.Result<typeof CheckAccess>,
): ReadonlyArray<SettingsGroup> | null => {
  const known = retainedQueryValue(answers)?.answers;
  if (known === undefined && answers._tag !== "Failure" && checksIn(groups).length > 0) return null;
  const isDenied = ({ check }: SettingsPage) =>
    check !== null &&
    known?.some((each) => Equal.equals(each.check, check) && each.decision.status !== "allow") ===
      true;
  return groups
    .map(({ scope, pages }) => ({ scope, pages: pages.filter((page) => !isDenied(page)) }))
    .filter(({ pages }) => pages.length > 0);
};

/** Where the Settings link leads: the first page that is open without asking the node. */
export const settingsEntry = (me: Pick<Me, "node">, orgId: Ids.OrgId | null) =>
  settingsGroups(me, orgId)
    .flatMap(({ pages }) => pages)
    .find(({ check }) => check === null)?.to ?? paths.account;

const none = () => null;

/** Whose settings a page belongs to, and which row it is. Null outside Settings. */
export const settingsPlace = (
  route: Route,
  me: Pick<Me, "node">,
): { readonly scope: Scope; readonly id: string; readonly label: string } | null =>
  Route.match(route, {
    Organisation: ({ tab }) => ({
      scope: "org" as const,
      id: `org.${tab}`,
      label: ORG_TAB_LABELS[tab],
    }),
    Node: ({ tab }) => {
      const shown = nodeTabFor(me, tab);
      return shown === null
        ? null
        : { scope: "node" as const, id: `node.${shown}`, label: NODE_TAB_LABELS[shown] };
    },
    Account: () => ({ scope: "you" as const, id: "you.account", label: ACCOUNT }),
    AgentToken: () => ({ scope: "you" as const, id: "you.account", label: ACCOUNT }),
    AgentPairing: () => ({ scope: "you" as const, id: "you.account", label: "Connect an agent" }),
    Fleet: none,
    Feed: none,
    Project: none,
    NewServer: none,
    Server: none,
    Organisations: none,
    Settings: none,
    Recipes: none,
    NewRecipe: none,
    Recipe: none,
    NodeSetup: none,
    AcceptInvite: none,
    ShortLink: none,
    NotFound: none,
  });
