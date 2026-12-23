import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { nodeHealthQuery, nodeIdentityQuery } from "../api/node.ts";
import { systemStatusQuery } from "../api/system.ts";
import type { UnitNames } from "../history/Feed.tsx";
import { HistoryList } from "../history/HistoryList.tsx";
import { nodeTabFor, useHoldsOnNode, useMe } from "../navigation/me.ts";
import { NODE_TAB_LABELS, type NodeTab } from "../navigation/router.ts";
import { metaOf } from "../navigation/routes.ts";
import { ScopeLabel } from "../navigation/SettingsNav.tsx";
import { Stream } from "../navigation/Stream.tsx";
import { ROLES_NOTE, RolesTab } from "../org/RolesTab.tsx";
import { Page } from "../ui/Page.tsx";
import { Time } from "../ui/Time.tsx";
import { HealthTab } from "./HealthTab.tsx";
import { LogsTab } from "./LogsTab.tsx";
import { PeopleTab } from "./PeopleTab.tsx";
import { SystemTab } from "./SystemTab.tsx";

const NO_UNITS: UnitNames = new Map();

/** The log and the feed take the content's width; the rest is settings. */
const WIDTHS: Partial<Record<NodeTab, "content">> = { logs: "content", history: "content" };

interface TabProps {
  readonly me: string;
  readonly role: string | null;
}

const TABS: Readonly<Record<NodeTab, (props: TabProps) => ReactNode>> = {
  health: () => <HealthTab />,
  people: ({ me }) => <PeopleTab me={me} />,
  roles: ({ role }) => <RolesTab home="node" role={role} />,
  system: () => <SystemTab />,
  logs: () => <LogsTab />,
  history: () => <HistoryList scope="node" units={NO_UNITS} />,
};

function Facts({ node }: { readonly node: boolean }) {
  const status = useQuery({ ...systemStatusQuery, enabled: node }).data;
  if (!node || status === undefined) return null;
  return (
    <>
      <span>alloco {status.version}</span>
      <span>
        Started <Time at={status.startedAt} />
      </span>
    </>
  );
}

export function NodePage({
  me,
  tab,
  role,
}: {
  readonly me: string;
  readonly tab: NodeTab;
  readonly role: string | null;
}) {
  const node = useHoldsOnNode("node.read");
  const health = useQuery({ ...nodeHealthQuery, enabled: node });
  const name = useQuery(nodeIdentityQuery).data?.node.name;
  const shown = nodeTabFor(useMe(), tab) ?? "people";
  const scope = <ScopeLabel scope="node" name={name} />;
  return (
    <Page
      title={NODE_TAB_LABELS[shown]}
      eyebrow={scope}
      scope="node"
      description={<Facts node={node} />}
      about={shown === "roles" ? ROLES_NOTE : undefined}
      width={WIDTHS[shown] ?? "form"}
      pane={shown === "logs"}
      phone={{ meta: scope }}
      up={metaOf({ page: "node", tab, role }).parent}
    >
      {health.data === undefined || !node ? null : (
        <Stream key="node" scope="node" cursor={health.data.cursor} />
      )}
      {TABS[shown]({ me, role: shown === tab ? role : null })}
    </Page>
  );
}
