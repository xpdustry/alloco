import { useQuery } from "@tanstack/react-query";

import { orgQuery } from "../api/catalog.ts";
import { unitNamesOf, useOrgUnits } from "../projects/orgUnits.ts";
import { Page } from "../ui/Page.tsx";
import { HistoryList } from "./HistoryList.tsx";

export function OrgHistory({ org }: { readonly org: string }) {
  const name = useQuery(orgQuery(org)).data?.organisation.name;
  const { rows } = useOrgUnits(org);
  return (
    <Page
      title="Activity"
      description={name === undefined ? undefined : `All activity in ${name}.`}
    >
      <HistoryList scope={`org:${org}`} units={unitNamesOf(org, rows)} />
    </Page>
  );
}
