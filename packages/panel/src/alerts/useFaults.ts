import { useInfiniteQuery, useQuery } from "@tanstack/react-query";

import { openAlertsQuery } from "../api/alerts.ts";
import { operationsQuery } from "../api/operations.ts";
import { dataOf, failureOf, type Failure, remoteOf } from "../api/remote.ts";
import { useMe } from "../navigation/me.ts";
import { useOrgUnits } from "../projects/orgUnits.ts";
import { alertFault, type Fault, type Names, operationFault } from "./faults.ts";

export interface FaultsRead {
  readonly faults: ReadonlyArray<Fault>;
  readonly pending: boolean;
  readonly failure: Failure | null;
}

/**
 * The organisation's open alerts and stuck operations, named after its servers and projects, and
 * the open alerts on the signed-in person's own account, such as their expiring tokens.
 */
export const useFaults = (org: string): FaultsRead => {
  const scope = `org:${org}`;
  const { rows } = useOrgUnits(org);
  const alerts = remoteOf(useQuery(openAlertsQuery(scope)), (data) => data.alerts);
  const own = remoteOf(
    useQuery(openAlertsQuery(`person:${useMe().person.id}`)),
    (data) => data.alerts,
  );
  const stuck = remoteOf(useInfiniteQuery(operationsQuery(scope, "needs_attention")), (data) =>
    data.pages.flatMap((page) => page.operations),
  );
  const names: Names = {
    units: new Map(
      rows.flatMap((row) =>
        (row.units ?? []).map((unit) => [unit.id, { name: unit.name, project: unit.projectId }]),
      ),
    ),
    projects: new Map(rows.map((row) => [row.project.id, row.project.name])),
  };
  return {
    faults: [
      ...[...(dataOf(alerts) ?? []), ...(dataOf(own) ?? [])].map((alert) =>
        alertFault(alert, names),
      ),
      ...(dataOf(stuck) ?? []).map((operation) => operationFault(operation, names)),
    ],
    pending: alerts.state === "loading" || own.state === "loading" || stuck.state === "loading",
    failure: failureOf([alerts, own, stuck]),
  };
};
