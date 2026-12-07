import { useQueries, useQuery } from "@tanstack/react-query";

import { rolesQuery } from "../api/auth.ts";
import { useCapabilities } from "../api/capabilities.ts";
import { orgsQuery, projectsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import {
  answered,
  dataOf,
  type Failure,
  failureOf,
  type RemoteData,
  remoteOf,
} from "../api/remote.ts";
import { BUILT_IN_ROLES, roleNameOf } from "../org/grid.ts";
import { useUnitReads } from "../projects/orgUnits.ts";
import { type Grant, type Place, placesOf } from "./grants.ts";

type Role = Pick<Schemas["Role"], "id" | "name">;

export interface GrantDirectory {
  readonly orgs: ReadonlyArray<Schemas["Organisation"]>;
  readonly failure: Failure | null;
  readonly places: ReadonlyArray<Place>;
  readonly rolesOf: (scope: string) => ReadonlyArray<Role>;
  readonly roleName: (scope: string, role: string) => string;
}

const LOADING: RemoteData<never> = { state: "loading" };

export const useGrantDirectory = (): GrantDirectory => {
  const orgsRead = remoteOf(useQuery(orgsQuery), (data) => data.organisations);
  const orgs = dataOf(orgsRead) ?? [];
  const projectReads = useQueries({
    queries: orgs.map((org) => projectsQuery(org.id)),
    combine: (results) => results.map((result) => remoteOf(result, (data) => data.projects)),
  });
  const projects = projectReads.flatMap((read) => (answered(read) ? read.data : []));
  const unitReads = useUnitReads(projects);
  const roleGates = useCapabilities(
    orgs.map((org) => ({ action: "role.list", targets: { org: org.id } })),
  );
  const roleLists = useQueries({
    queries: orgs.map((org, index) => ({
      ...rolesQuery(org.id),
      enabled: roleGates[index]?.allowed === true,
    })),
  });
  const places = placesOf(
    orgs,
    (org) => dataOf(projectReads[orgs.findIndex((each) => each.id === org)] ?? LOADING) ?? [],
    (project) =>
      dataOf(unitReads[projects.findIndex((each) => each.id === project)] ?? LOADING) ?? [],
  );
  const orgRoles = (scope: string) => {
    const org = places.find((place) => place.scope === scope)?.org;
    return roleLists[orgs.findIndex((each) => each.id === org)]?.data?.roles;
  };
  return {
    orgs,
    failure: failureOf([orgsRead, ...projectReads, ...unitReads]),
    places,
    rolesOf: (scope) => orgRoles(scope) ?? BUILT_IN_ROLES,
    roleName: (scope, role) => roleNameOf(orgRoles(scope), role),
  };
};

const checkOf = (token: string | null, grant: Grant): Schemas["Check"] =>
  token === null
    ? { action: "token.mint", targets: { grants: [grant] } }
    : { action: "token.update", targets: { resource: token, grants: [grant] } };

export const useGrantFits = (
  directory: GrantDirectory,
  rows: ReadonlyArray<Grant>,
  token: string | null,
) => {
  const pairs = rows
    .filter((row) => row.scope !== "")
    .flatMap((row) =>
      directory.rolesOf(row.scope).map((role) => ({ scope: row.scope, roleId: role.id })),
    );
  const decisions = useCapabilities(pairs.map((pair) => checkOf(token, pair)));
  return (grant: Grant) =>
    decisions[pairs.findIndex((pair) => pair.scope === grant.scope && pair.roleId === grant.roleId)]
      ?.allowed === true;
};
