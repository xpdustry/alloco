import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { orgQuery, projectsQuery, unitsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { deleted } from "../api/gone.ts";
import { membershipsQuery } from "../api/orgAdmin.ts";
import { Gone } from "../navigation/Gone.tsx";
import { paths, type OrgTab } from "../navigation/router.ts";
import { metaOf } from "../navigation/routes.ts";
import { ORG_SETTINGS_LABELS, ScopeLabel } from "../navigation/SettingsNav.tsx";
import { useShell } from "../navigation/shell.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Page } from "../ui/Page.tsx";
import { FactLine, PendingFor, PendingHeader } from "../ui/ScreenHeader.tsx";
import { SectionNav } from "../ui/SectionNav.tsx";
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
  return (
    <FactLine>
      {facts.map((fact) => (
        <span key={fact}>{fact}</span>
      ))}
    </FactLine>
  );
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
  const items = visibleTabs(gates).map((id) => ({
    id,
    label: ORG_TAB_LABELS[id],
    to: paths.org(organisation.id, id),
  }));
  // The desktop sidebar lists the sections, so the page is named after the one it shows.
  return (
    <Page
      eyebrow={<ScopeLabel scope="org" name={organisation.name} />}
      title={ORG_SETTINGS_LABELS[tab]}
      up={metaOf({ page: "org", org: organisation.id, tab, role }).parent}
      nav={mobile ? <SectionNav label="Organisation sections" items={items} value={tab} /> : null}
      phone={{
        title: organisation.name,
        meta: <Summary org={organisation.id} members={gates.members.allowed} />,
      }}
    >
      {shown(gates[tab]) ? (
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
    <>
      <PendingHeader label="Organisation" />
      <Gone
        what="Organisation"
        name={snapshot.data?.organisation.name}
        back={{ to: paths.orgs, label: "Go to organisations" }}
      />
    </>
  );
  // Short-circuit when this client deleted the org so the page renders Gone instead of loading forever.
  if (deleted(client, org)) return gone;
  return (
    <>
      <PendingFor query={snapshot} label="Organisation" />
      <Loaded query={snapshot} gone={gone} className="m-8 phone:m-4">
        {({ organisation }) => (
          <OrgView organisation={organisation} me={me} tab={tab} role={role} />
        )}
      </Loaded>
    </>
  );
}
