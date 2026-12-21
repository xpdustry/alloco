import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { nodeHealthQuery, nodeIdentityQuery } from "../api/node.ts";
import { systemStatusQuery } from "../api/system.ts";
import type { UnitNames } from "../history/Feed.tsx";
import { HistoryList } from "../history/HistoryList.tsx";
import { nodeTabFor, useHoldsOnNode, useMe, useNodeTabs } from "../navigation/me.ts";
import { NODE_TAB_LABELS, paths, type NodeTab } from "../navigation/router.ts";
import { ScopeLabel } from "../navigation/SettingsNav.tsx";
import { useShell } from "../navigation/shell.ts";
import { Stream } from "../navigation/Stream.tsx";
import { RolesTab } from "../org/RolesTab.tsx";
import { Page } from "../ui/Page.tsx";
import { FactLine } from "../ui/ScreenHeader.tsx";
import { SectionNav } from "../ui/SectionNav.tsx";
import { Time } from "../ui/Time.tsx";
import { HealthTab } from "./HealthTab.tsx";
import { LogsTab } from "./LogsTab.tsx";
import { PeopleTab } from "./PeopleTab.tsx";
import { SystemTab } from "./SystemTab.tsx";

const NO_UNITS: UnitNames = new Map();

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
  const facts = (
    <>
      {identity === undefined ? null : <span className="truncate">{identity.name}</span>}
      {!node || status === undefined ? null : (
        <>
          <span>alloco {status.version}</span>
          {mobile ? null : (
            <span>
              Started <Time at={status.startedAt} />
            </span>
          )}
        </>
      )}
    </>
  );
  return mobile ? <FactLine>{facts}</FactLine> : facts;
}

export function NodePage({ me, tab }: { readonly me: string; readonly tab: NodeTab }) {
  const node = useHoldsOnNode("node.read");
  const health = useQuery({ ...nodeHealthQuery, enabled: node });
  const name = useQuery(nodeIdentityQuery).data?.node.name;
  const tabs = useNodeTabs();
  const shown = nodeTabFor(useMe(), tab) ?? "people";
  const mobile = useShell() === "phone";
  return (
    <Page
      title={NODE_TAB_LABELS[shown]}
      eyebrow={<ScopeLabel scope="node" name={name} />}
      description={<Facts node={node} />}
      width={shown === "logs" ? "full" : "content"}
      phone={{ title: "Node" }}
      nav={
        mobile ? (
          <SectionNav
            label="Node sections"
            items={tabs.map((id) => ({ id, label: NODE_TAB_LABELS[id], to: paths.node(id) }))}
            value={shown}
          />
        ) : null
      }
    >
      {health.data === undefined || !node ? null : (
        <Stream key="node" scope="node" cursor={health.data.cursor} />
      )}
      {TABS[shown](me)}
    </Page>
  );
}
