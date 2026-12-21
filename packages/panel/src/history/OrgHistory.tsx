import { useQuery } from "@tanstack/react-query";

import { orgQuery } from "../api/catalog.ts";
import { unitNamesOf, useOrgUnits } from "../projects/orgUnits.ts";
import { Page } from "../ui/Page.tsx";
import { HistoryList } from "./HistoryList.tsx";

export function OrgHistory({ org }: { readonly org: string }) {
  const { rows } = useOrgUnits(org);
  const name = useQuery(orgQuery(org)).data?.organisation.name;
  return (
    <Page title="Activity" phone={{ meta: name }}>
      <HistoryList
        scope={`org:${org}`}
        units={unitNamesOf(org, rows)}
        projects={rows.map((row) => row.project)}
      />
    </Page>
  );
}
