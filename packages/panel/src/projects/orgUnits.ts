import { useQueries, useQuery } from "@tanstack/react-query";

import { projectsQuery, unitsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { answered, dataOf, type RemoteData, remoteOf } from "../api/remote.ts";
import type { UnitNames } from "../history/Feed.tsx";

export interface ProjectUnits {
  readonly project: Schemas["Project"];
  readonly units: ReadonlyArray<Schemas["Unit"]> | undefined;
  readonly read: RemoteData<ReadonlyArray<Schemas["Unit"]>>;
}

export const useUnitReads = (projects: ReadonlyArray<Schemas["Project"]>) =>
  useQueries({
    queries: projects.map((project) => unitsQuery(project.id)),
    combine: (results) => results.map((result) => remoteOf(result, (data) => data.units)),
  });

export const useOrgUnits = (org: string) => {
  const projects = useQuery(projectsQuery(org));
  const projectsRead = remoteOf(projects, (data) => data.projects);
  const list = answered(projectsRead) ? projectsRead.data : [];
  const units = useUnitReads(list);
  const rows: ReadonlyArray<ProjectUnits> = list.map((project, index) => {
    const read = units[index] ?? { state: "loading" };
    return { project, units: dataOf(read), read };
  });
  return { projects, projectsRead, rows };
};

export const unitNamesOf = (org: string, rows: ReadonlyArray<ProjectUnits>): UnitNames =>
  new Map(
    rows.flatMap((row) =>
      (row.units ?? []).map((unit) => [unit.id, { name: unit.name, org, project: row.project }]),
    ),
  );
