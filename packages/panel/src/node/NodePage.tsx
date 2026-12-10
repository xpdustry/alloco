import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { nodeHealthQuery, nodeIdentityQuery } from "../api/node.ts";
import { systemStatusQuery } from "../api/system.ts";
import type { UnitNames } from "../history/Feed.tsx";
import { HistoryList } from "../history/HistoryList.tsx";
import { useHoldsOnNode } from "../navigation/me.ts";
import { navigate, NODE_TABS, paths, type NodeTab } from "../navigation/router.ts";
import { Stream } from "../navigation/Stream.tsx";
import { RolesTab } from "../org/RolesTab.tsx";
import { Page } from "../ui/Page.tsx";
import { Tabs } from "../ui/Tabs.tsx";
import { Time } from "../ui/Time.tsx";
import { HealthTab } from "./HealthTab.tsx";
import { LogsTab } from "./LogsTab.tsx";
import { PeopleTab } from "./PeopleTab.tsx";
import { SystemTab } from "./SystemTab.tsx";

const LABELS: Readonly<Record<NodeTab, string>> = {
  health: "Health & gateway",
  people: "People",
  roles: "Roles",
  system: "System",
  logs: "Logs",
  history: "History",
};

const NO_UNITS: UnitNames = new Map();

/** People and roles are the node's access: shown to whoever may read it. */
const ACCESS_TABS: ReadonlySet<NodeTab> = new Set(["people", "roles"]);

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
      {identity === undefined ? null : <span>{identity.name}</span>}
      {status === undefined ? null : (
        <>
          <span>alloco {status.version}</span>
          <span>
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
  return (
    <Page title="Node" description={<Facts node={node} />}>
      {health.data === undefined ? null : (
        <Stream key="node" scope="node" cursor={health.data.cursor} />
      )}
      <Tabs
        label="Node sections"
        items={tabs.map((id) => ({ id, label: LABELS[id] }))}
        value={shown}
        onChange={(next) => navigate(paths.node(next))}
      />
      {TABS[shown](me)}
    </Page>
  );
}
