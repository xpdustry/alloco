import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { orgQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { deleted } from "../api/gone.ts";
import { Gone } from "../navigation/Gone.tsx";
import { paths, type OrgTab } from "../navigation/router.ts";
import { metaOf } from "../navigation/routes.ts";
import { ORG_SETTINGS_LABELS, ScopeLabel } from "../navigation/SettingsNav.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Page } from "../ui/Page.tsx";
import { PendingFor, PendingHeader } from "../ui/ScreenHeader.tsx";
import { BudgetTab } from "./BudgetTab.tsx";
import { IntegrationsTab } from "./IntegrationsTab.tsx";
import { MembersTab } from "./MembersTab.tsx";
import { ROLES_NOTE, RolesTab } from "./RolesTab.tsx";
import { SettingsTab } from "./SettingsTab.tsx";
import { shown, useOrgTabGates } from "./tabs.ts";

interface TabProps {
  readonly organisation: Schemas["Organisation"];
  readonly me: Schemas["Me"];
  readonly role: string | null;
}

const TABS: Readonly<Record<OrgTab, (props: TabProps) => ReactNode>> = {
  members: ({ organisation, me, role }) => (
    <MembersTab key={role ?? ""} org={organisation.id} me={me} role={role} />
  ),
  roles: ({ organisation, role }) => <RolesTab home={organisation.id} role={role} />,
  budget: ({ organisation }) => <BudgetTab organisation={organisation} />,
  integrations: ({ organisation }) => <IntegrationsTab org={organisation.id} />,
  settings: ({ organisation }) => <SettingsTab organisation={organisation} />,
};

function OrgView({
  organisation,
  me,
  tab,
  role,
}: TabProps & {
  readonly tab: OrgTab;
}) {
  const gates = useOrgTabGates(organisation.id);
  // The sidebar and the phone's hub list the sections, so the page is named after the one it shows.
  return (
    <Page
      eyebrow={<ScopeLabel scope="org" name={organisation.name} />}
      title={ORG_SETTINGS_LABELS[tab]}
      width="form"
      scope="org"
      about={tab === "roles" && shown(gates.roles) ? ROLES_NOTE : undefined}
      up={metaOf({ page: "org", org: organisation.id, tab, role }).parent}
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
  const { parent } = metaOf({ page: "org", org, tab, role });
  const gone = (
    <>
      <PendingHeader label="Organisation" up={parent} />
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
      <PendingFor query={snapshot} label="Organisation" up={parent} />
      <Loaded query={snapshot} gone={gone} className="m-8 phone:m-4">
        {({ organisation }) => (
          <OrgView organisation={organisation} me={me} tab={tab} role={role} />
        )}
      </Loaded>
    </>
  );
}
