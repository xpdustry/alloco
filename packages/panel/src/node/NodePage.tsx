import { useQuery } from "@tanstack/react-query";
import {
  HeartPulse,
  History,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  Users,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { nodeHealthQuery, nodeIdentityQuery } from "../api/node.ts";
import { systemStatusQuery } from "../api/system.ts";
import type { UnitNames } from "../history/Feed.tsx";
import { HistoryList } from "../history/HistoryList.tsx";
import { nodeTabFor, useHoldsOnNode, useMe, useNodeTabs } from "../navigation/me.ts";
import {
  MobileSectionList,
  MobileSections,
  useSectionNavigation,
} from "../navigation/MobileSections.tsx";
import { NODE_TAB_LABELS, paths, type NodeTab } from "../navigation/router.ts";
import { ScopeLabel } from "../navigation/SettingsNav.tsx";
import { useShell } from "../navigation/shell.ts";
import { Stream } from "../navigation/Stream.tsx";
import { RolesTab } from "../org/RolesTab.tsx";
import { Page, ScreenHeading } from "../ui/Page.tsx";
import { Time } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { HealthTab } from "./HealthTab.tsx";
import { LogsTab } from "./LogsTab.tsx";
import { PeopleTab } from "./PeopleTab.tsx";
import { SystemTab } from "./SystemTab.tsx";

const NO_UNITS: UnitNames = new Map();

/** People and roles are the node's access: on a phone, behind More beside its other pages. */
const ACCESS_TABS: ReadonlySet<NodeTab> = new Set(["people", "roles"]);

const GLYPHS: Readonly<Record<NodeTab, LucideIcon>> = {
  health: HeartPulse,
  system: SlidersHorizontal,
  logs: Terminal,
  people: Users,
  roles: ShieldCheck,
  history: History,
};

const TABS: Readonly<Record<NodeTab, (me: string) => ReactNode>> = {
  health: () => <HealthTab />,
  people: (me) => <PeopleTab me={me} />,
  roles: () => <RolesTab home="node" />,
  system: () => <SystemTab />,
  logs: () => <LogsTab />,
  history: () => <HistoryList scope="node" units={NO_UNITS} />,
};

function Facts({ node }: { readonly node: boolean }) {
  const mobile = useShell() === "phone";
  const known = useQuery(nodeIdentityQuery).data?.node;
  // On desktop the name stands above the title.
  const identity = mobile ? known : undefined;
  const status = useQuery({ ...systemStatusQuery, enabled: node }).data;
  if (identity === undefined && status === undefined) return null;
  return (
    <>
      {identity === undefined ? null : (
        <Tooltip content={identity.name} className="min-w-0">
          <span className="truncate">{identity.name}</span>
        </Tooltip>
      )}
      {!node || status === undefined ? null : (
        <>
          <span>alloco {status.version}</span>
          <span className="phone:hidden">
            Started <Time at={status.startedAt} />
          </span>
        </>
      )}
    </>
  );
}

export function NodePage({ me, tab }: { readonly me: string; readonly tab: NodeTab }) {
  const node = useHoldsOnNode("node.read");
  const health = useQuery({ ...nodeHealthQuery, enabled: node });
  const name = useQuery(nodeIdentityQuery).data?.node.name;
  const tabs = useNodeTabs();
  const shown = nodeTabFor(useMe(), tab) ?? "people";
  const mobile = useShell() === "phone";
  const secondary = (id: NodeTab) => tabs.length > 4 && (ACCESS_TABS.has(id) || id === "history");
  const extra = tabs.filter(secondary);
  const { moreOpen, select } = useSectionNavigation(shown, mobile && extra.length > 0, paths.node);
  const primary = tabs
    .filter((id) => !secondary(id))
    .map((id) => ({
      id,
      label: id === "health" ? "Health" : NODE_TAB_LABELS[id],
    }));
  const compact = mobile ? (
    <header className="@container/header">
      <div className="flex min-h-12 items-center gap-3 px-4 py-1">
        <ScreenHeading className="text-base">Node</ScreenHeading>
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <Facts node={node} />
        </div>
      </div>
      <MobileSections
        label="Node sections"
        section={!moreOpen && secondary(shown) ? NODE_TAB_LABELS[shown] : undefined}
        items={extra.length ? [...primary, { id: "more" as const, label: "More" }] : primary}
        value={moreOpen || secondary(shown) ? "more" : shown}
        onChange={select}
      />
    </header>
  ) : null;
  return (
    <Page
      title={NODE_TAB_LABELS[shown]}
      eyebrow={<ScopeLabel scope="node" name={name} />}
      compactHeader={compact}
      description={<Facts node={node} />}
    >
      {health.data === undefined || !node ? null : (
        <Stream key="node" scope="node" cursor={health.data.cursor} />
      )}
      {moreOpen ? (
        <MobileSectionList
          label="More node sections"
          items={extra.map((id) => ({ id, label: NODE_TAB_LABELS[id], icon: GLYPHS[id] }))}
          value={shown}
          onChange={select}
        />
      ) : (
        TABS[shown](me)
      )}
    </Page>
  );
}
