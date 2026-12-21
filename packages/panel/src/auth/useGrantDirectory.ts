import { useQueries, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { rolesQuery } from "../api/auth.ts";
import { useCapabilities } from "../api/capabilities.ts";
import { orgsQuery, projectsQuery, unitsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { isNotFound } from "../api/problem.ts";
import {
  answered,
  dataOf,
  type Failure,
  failureOf,
  type QueryResult,
  type RemoteData,
  remoteOf,
} from "../api/remote.ts";
import { useMe } from "../navigation/me.ts";
import {
  BUILT_IN_ROLES,
  inRoleOrder,
  NODE_BUILT_IN_ROLES,
  NODE_HOME,
  roleNameOf,
} from "../org/roles.ts";
import { NODE_SCOPE, type Place, placesOf } from "./grants.ts";
import type { PermissionsOfRole } from "./tokenDraft.ts";

export interface GrantDirectory {
  readonly orgs: ReadonlyArray<Schemas["Organisation"]>;
  readonly failure: Failure | null;
  readonly places: ReadonlyArray<Place>;
  /** True until the organisations have answered. */
  readonly orgsLoading: boolean;
  /** True while scopes or readable role lists needed to expand custom roles are still loading. */
  readonly rolesLoading: boolean;
  readonly roleName: (scope: string, role: string) => string;
  /** What a role held on `scope` gives; `undefined` for a custom role this person cannot list. */
  readonly permissionsOfRole: PermissionsOfRole;
  /** The roles `scope` lives under, in role order: the node's, or its organisation's built-ins and the custom ones this person can list. */
  readonly rolesOn: (scope: string) => ReadonlyArray<ScopeRole>;
  /** Whether what `scope` holds has answered: an organisation's projects, a project's servers. */
  readonly settledUnder: (scope: string) => boolean;
  /**
   * Whether it is known what holds `scope`: it is among the places, or every list that could
   * name it has answered without it, as for a server since deleted or out of this person's sight.
   * A list that failed, or is being read again, has not answered: a place created since it was
   * last read may be on its way.
   */
  readonly placed: (scope: string) => boolean;
  /** A list that failed to answer, so a place missing from the others cannot be placed yet. */
  readonly unplaced: Failure | null;
}

/**
 * Whether the directory has loaded once. A form freezes what it opens with, so it waits for the
 * first load; a later reload, such as a project appearing elsewhere, must not close it.
 */
export const useLoadedOnce = (loading: boolean) => {
  const [loaded, setLoaded] = useState(!loading);
  if (!loading && !loaded) setLoaded(true);
  return loaded;
};

export interface ScopeRole extends Pick<Schemas["Role"], "id" | "name"> {
  readonly permissions: ReadonlyArray<Schemas["Permission"]>;
}

const LOADING: RemoteData<never> = { state: "loading" };

/** A list as read, and whether it says what it holds now. */
interface Listing<A> {
  readonly read: RemoteData<A>;
  /** Read without failing and not being read again. Gone counts: nothing is there any more. */
  readonly settled: boolean;
  /** Why it has not answered, while that is worth trying again. */
  readonly failure: Failure | null;
}

const listingOf = <T, A>(
  result: QueryResult<T> & { readonly isFetching: boolean },
  pick: (data: T) => A,
): Listing<A> => {
  const failed = result.isError && !isNotFound(result.error);
  return {
    read: remoteOf(result, pick),
    settled: !result.isFetching && (result.isError ? !failed : result.data !== undefined),
    failure: failed ? { error: result.error, retry: () => void result.refetch() } : null,
  };
};

/**
 * Every place a grant can name, and the roles held on them. `fresh` reads the lists again on
 * arrival, for a page that must not take a place missing from an older read as unknown.
 */
export const useGrantDirectory = ({
  fresh = false,
}: { readonly fresh?: boolean } = {}): GrantDirectory => {
  const again = fresh ? { refetchOnMount: "always" as const } : {};
  const orgsListing = listingOf(useQuery({ ...orgsQuery, ...again }), (data) => data.organisations);
  const orgsRead = orgsListing.read;
  const orgs = dataOf(orgsRead) ?? [];
  const projectListings = useQueries({
    queries: orgs.map((org) => ({ ...projectsQuery(org.id), ...again })),
    combine: (results) => results.map((result) => listingOf(result, (data) => data.projects)),
  });
  const projectReads = projectListings.map((listing) => listing.read);
  const projects = projectReads.flatMap((read) => (answered(read) ? read.data : []));
  const unitListings = useQueries({
    queries: projects.map((project) => ({ ...unitsQuery(project.id), ...again })),
    combine: (results) => results.map((result) => listingOf(result, (data) => data.units)),
  });
  const unitReads = unitListings.map((listing) => listing.read);
  const listings = [orgsListing, ...projectListings, ...unitListings];
  const listed = listings.every((listing) => listing.settled);
  // A token can only be given what its owner holds, so the node is offered to who holds some of it.
  const onNode = useMe().node.length > 0;
  const [nodeGate, ...roleGates] = useCapabilities([
    { action: "role.list", targets: { scope: NODE_SCOPE } },
    ...orgs.map((org) => ({ action: "role.list", targets: { org: org.id } }) as const),
  ]);
  const nodeRolesQuery = useQuery({
    ...rolesQuery(NODE_SCOPE),
    enabled: onNode && nodeGate?.allowed === true,
  });
  // A list is used only while its gate allows it: a cached one would show a role as it was.
  const nodeRoles = nodeGate?.allowed === true ? nodeRolesQuery.data?.roles : undefined;
  const roleLists = useQueries({
    queries: orgs.map((org, index) => ({
      ...rolesQuery(org.id),
      enabled: roleGates[index]?.allowed === true,
    })),
  });
  const rolesLoading =
    orgsRead.state === "loading" ||
    projectReads.some((read) => read.state === "loading") ||
    unitReads.some((read) => read.state === "loading") ||
    (onNode &&
      (nodeGate?.state === "checking" ||
        (nodeGate?.allowed === true && nodeRolesQuery.isPending))) ||
    roleGates.some((gate) => gate.state === "checking") ||
    orgs.some((_, index) => roleGates[index]?.allowed === true && roleLists[index]?.isPending);
  const places = placesOf(
    orgs,
    (org) => dataOf(projectReads[orgs.findIndex((each) => each.id === org)] ?? LOADING) ?? [],
    (project) =>
      dataOf(unitReads[projects.findIndex((each) => each.id === project)] ?? LOADING) ?? [],
    onNode,
  );
  const orgRoles = (scope: string) => {
    if (scope === NODE_SCOPE) return nodeRoles;
    const org = places.find((place) => place.scope === scope)?.org;
    const at = orgs.findIndex((each) => each.id === org);
    return roleGates[at]?.allowed === true ? roleLists[at]?.data?.roles : undefined;
  };
  const rolesOn = (scope: string): ReadonlyArray<ScopeRole> => {
    const home =
      scope === NODE_SCOPE ? NODE_HOME : places.find((place) => place.scope === scope)?.org;
    if (home === undefined) return [];
    const custom = (orgRoles(scope) ?? []).filter((role) => !role.builtIn);
    // On the node, the organisations' built-in roles are held in every organisation.
    const builtIn =
      home === NODE_HOME ? [...NODE_BUILT_IN_ROLES, ...BUILT_IN_ROLES] : BUILT_IN_ROLES;
    return inRoleOrder([...builtIn, ...custom], home);
  };
  const settledUnder = (scope: string) => {
    const place = places.find((each) => each.scope === scope);
    const read =
      place?.kind === "org"
        ? projectReads[orgs.findIndex((each) => each.id === place.org)]
        : place?.kind === "project"
          ? unitReads[projects.findIndex((each) => `project:${each.id}` === scope)]
          : undefined;
    return place === undefined || place.kind === "node" || place.kind === "unit"
      ? true
      : read !== undefined && read.state !== "loading";
  };
  return {
    orgs,
    failure: failureOf([orgsRead, ...projectReads, ...unitReads]),
    places,
    orgsLoading: orgsRead.state === "loading",
    rolesLoading,
    roleName: (scope, role) => roleNameOf(orgRoles(scope), role),
    permissionsOfRole: (scope, role) => {
      const found = [...(orgRoles(scope) ?? []), ...BUILT_IN_ROLES, ...NODE_BUILT_IN_ROLES].find(
        (each) => each.id === role,
      );
      return found === undefined ? undefined : new Set(found.permissions);
    },
    rolesOn,
    settledUnder,
    placed: (scope) =>
      scope === NODE_SCOPE || listed || places.some((place) => place.scope === scope),
    unplaced: failureOf(
      listings.flatMap((listing): ReadonlyArray<RemoteData<unknown>> =>
        listing.failure === null ? [] : [{ state: "failed", ...listing.failure }],
      ),
    ),
  };
};
