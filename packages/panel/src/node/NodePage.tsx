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
import { useHoldsOnNode } from "../navigation/me.ts";
import {
  MobileSectionList,
  MobileSections,
  useSectionNavigation,
} from "../navigation/MobileSections.tsx";
import { NODE_TAB_LABELS, NODE_TABS, paths, type NodeTab } from "../navigation/router.ts";
import { Stream } from "../navigation/Stream.tsx";
import { RolesTab } from "../org/RolesTab.tsx";
import { Page, ScreenHeading } from "../ui/Page.tsx";
import { useIsMobile } from "../ui/shadcn/sidebar.tsx";
import { Tabs } from "../ui/Tabs.tsx";
import { Time } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { HealthTab } from "./HealthTab.tsx";
import { LogsTab } from "./LogsTab.tsx";
import { PeopleTab } from "./PeopleTab.tsx";
import { SystemTab } from "./SystemTab.tsx";

const NO_UNITS: UnitNames = new Map();

/** People and roles are the node's access: shown to whoever may read it. */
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
  const identity = useQuery(nodeIdentityQuery).data?.node;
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
          <span className="max-md:hidden">
            Started <Time at={status.startedAt} />
          </span>
        </>
      )}
    </>
  );
}

export function NodePage({ me, tab }: { readonly me: string; readonly tab: NodeTab }) {
  const node = useHoldsOnNode("node", "read");
  const access = useHoldsOnNode("access", "read");
  const health = useQuery({ ...nodeHealthQuery, enabled: node });
  const tabs = NODE_TABS.filter((id) => (ACCESS_TABS.has(id) ? access : node));
  const shown = tabs.includes(tab) ? tab : (tabs[0] ?? "people");
  const mobile = useIsMobile();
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
      title="Node"
      headerClassName="-mb-3"
      compactHeader={compact}
      description={<Facts node={node} />}
    >
      {health.data === undefined || !node ? null : (
        <Stream key="node" scope="node" cursor={health.data.cursor} />
      )}
      {mobile ? null : (
        <Tabs
          label="Node sections"
          items={tabs.map((id) => ({ id, label: NODE_TAB_LABELS[id] }))}
          value={shown}
          onChange={select}
        />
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
