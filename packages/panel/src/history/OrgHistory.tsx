import { unitNamesOf, useOrgUnits } from "../projects/orgUnits.ts";
import { Page } from "../ui/Page.tsx";
import { HistoryList } from "./HistoryList.tsx";

export function OrgHistory({ org }: { readonly org: string }) {
  const { rows } = useOrgUnits(org);
  return (
    <Page title="Activity">
      <HistoryList
        scope={`org:${org}`}
        units={unitNamesOf(org, rows)}
        projects={rows.map((row) => row.project)}
      />
    </Page>
  );
}
