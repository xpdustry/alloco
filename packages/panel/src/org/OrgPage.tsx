import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plug, Settings } from "lucide-react";
import type { ReactNode } from "react";

import { orgQuery, projectsQuery, unitsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { deleted } from "../api/gone.ts";
import { membershipsQuery } from "../api/orgAdmin.ts";
import { Gone } from "../navigation/Gone.tsx";
import {
  MobileSectionList,
  MobileSections,
  useSectionNavigation,
} from "../navigation/MobileSections.tsx";
import { OrgMark } from "../navigation/OrgMark.tsx";
import { paths, type OrgTab } from "../navigation/router.ts";
import { ORG_SETTINGS_LABELS, ScopeLabel } from "../navigation/SettingsNav.tsx";
import { useShell } from "../navigation/shell.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Page } from "../ui/Page.tsx";
import { BudgetTab } from "./BudgetTab.tsx";
import { IntegrationsTab } from "./IntegrationsTab.tsx";
import { MembersTab } from "./MembersTab.tsx";
import { RolesTab } from "./RolesTab.tsx";
import { SettingsTab } from "./SettingsTab.tsx";
import { factsOf } from "./summary.ts";
import { ORG_TAB_LABELS, shown, useOrgTabGates, visibleTabs } from "./tabs.ts";

interface TabProps {
  readonly organisation: Schemas["Organisation"];
  readonly me: Schemas["Me"];
  readonly role: string | null;
}

const TABS: Readonly<Record<OrgTab, (props: TabProps) => ReactNode>> = {
  members: ({ organisation, me, role }) => (
    <MembersTab key={role ?? ""} org={organisation.id} me={me} role={role} />
  ),
  roles: ({ organisation }) => <RolesTab home={organisation.id} />,
  budget: ({ organisation }) => <BudgetTab organisation={organisation} />,
  integrations: ({ organisation }) => <IntegrationsTab org={organisation.id} />,
  settings: ({ organisation }) => <SettingsTab organisation={organisation} />,
};

const sumOf = (counts: ReadonlyArray<number | undefined>) =>
  counts.every((count) => count !== undefined)
    ? counts.reduce<number>((sum, count) => sum + (count ?? 0), 0)
    : undefined;

function Summary({ org, members }: { readonly org: string; readonly members: boolean }) {
  const projects = useQuery(projectsQuery(org)).data?.projects;
  const servers = useQueries({
    queries: (projects ?? []).map((project) => unitsQuery(project.id)),
    combine: (results) => sumOf(results.map((result) => result.data?.units.length)),
  });
  const people = useQuery({ ...membershipsQuery(`org:${org}`), enabled: members }).data
    ?.memberships;
  const facts = factsOf({
    projects: projects?.length,
    servers,
    members: members ? people && new Set(people.map((each) => each.person.id)).size : undefined,
  });
  return facts.map((fact) => <span key={fact}>{fact}</span>);
}

function OrgView({
  organisation,
  me,
  tab,
  role,
}: TabProps & {
  readonly tab: OrgTab;
}) {
  const gates = useOrgTabGates(organisation.id);
  const mobile = useShell() === "phone";
  const path = (next: OrgTab) => paths.org(organisation.id, next, next === "members" ? role : null);

  const tabs = visibleTabs(gates).map((id) => ({ id, label: ORG_TAB_LABELS[id] }));
  const secondary = tabs.flatMap(({ id, label }) =>
    id === "settings" || id === "integrations"
      ? [{ id, label, icon: id === "settings" ? Settings : Plug }]
      : [],
  );
  const secondaryMenu = secondary.length > 1;
  const { moreOpen, select } = useSectionNavigation(tab, mobile && secondaryMenu, path);
  const primary = tabs.filter(({ id }) => !secondary.some((item) => item.id === id));
  const sub = secondary.find(({ id }) => id === tab);
  // The desktop sidebar lists the sections, so the page is named after the one it shows.
  const heading = mobile
    ? {
        icon: <OrgMark id={organisation.id} name={organisation.name} size="lg" />,
        title: organisation.name,
        description: <Summary org={organisation.id} members={gates.members.allowed} />,
      }
    : {
        eyebrow: <ScopeLabel scope="org" name={organisation.name} />,
        title: ORG_SETTINGS_LABELS[tab],
      };
  return (
    <Page {...heading}>
      {mobile ? (
        <div className="@container/header">
          <MobileSections
            label="Organisation sections"
            items={secondaryMenu ? [...primary, { id: "more" as const, label: "More" }] : tabs}
            section={moreOpen || !secondaryMenu ? undefined : sub?.label}
            value={moreOpen || (secondaryMenu && sub) ? "more" : tab}
            onChange={select}
          />
          {moreOpen ? (
            <MobileSectionList
              label="More organisation sections"
              items={secondary}
              value={tab}
              onChange={select}
            />
          ) : null}
        </div>
      ) : null}
      {moreOpen ? null : shown(gates[tab]) ? (
        TABS[tab]({ organisation, me, role })
      ) : (
        <EmptyState icon="lock" title="You don't have access to this section">
          {gates[tab].reason}
        </EmptyState>
      )}
    </Page>
  );
}

export function OrgPage({
  org,
  me,
  tab,
  role,
}: {
  readonly org: string;
  readonly me: Schemas["Me"];
  readonly tab: OrgTab;
  readonly role: string | null;
}) {
  const client = useQueryClient();
  const snapshot = useQuery(orgQuery(org));
  const gone = (
    <Gone
      what="Organisation"
      name={snapshot.data?.organisation.name}
      back={{ to: paths.orgs, label: "Go to organisations" }}
    />
  );
  // Short-circuit when this client deleted the org so the page renders Gone instead of loading forever.
  if (deleted(client, org)) return gone;
  return (
    <Loaded query={snapshot} gone={gone} className="m-8">
      {({ organisation }) => <OrgView organisation={organisation} me={me} tab={tab} role={role} />}
    </Loaded>
  );
}
