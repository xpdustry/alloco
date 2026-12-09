import { useInfiniteQuery, useQuery } from "@tanstack/react-query";

import { openAlertsQuery } from "../api/alerts.ts";
import { operationsQuery } from "../api/operations.ts";
import { dataOf, failureOf, type Failure, remoteOf } from "../api/remote.ts";
import { useOrgUnits } from "../projects/orgUnits.ts";
import { alertFault, type Fault, type Names, operationFault } from "./faults.ts";

export interface FaultsRead {
  readonly faults: ReadonlyArray<Fault>;
  readonly pending: boolean;
  readonly failure: Failure | null;
}

/** The organisation's open alerts and stuck operations, named after its servers and projects. */
export const useFaults = (org: string): FaultsRead => {
  const scope = `org:${org}`;
  const { rows } = useOrgUnits(org);
  const alerts = remoteOf(useQuery(openAlertsQuery(scope)), (data) => data.alerts);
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
      ...(dataOf(alerts) ?? []).map((alert) => alertFault(alert, names)),
      ...(dataOf(stuck) ?? []).map((operation) => operationFault(operation, names)),
    ],
    pending: alerts.state === "loading" || stuck.state === "loading",
    failure: failureOf([alerts, stuck]),
  };
};
