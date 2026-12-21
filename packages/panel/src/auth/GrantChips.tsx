import { Permissions } from "@alloco/contract/pure";
import { Fragment } from "react";

import type { Schemas } from "../api/client.ts";
import { NODE_HOME } from "../org/roles.ts";
import { Badge } from "../ui/Badge.tsx";
import { isPermissionGrant, placeLabel, sortGrants } from "./grants.ts";
import { workingOn } from "./tokenDraft.ts";
import type { GrantDirectory } from "./useGrantDirectory.ts";

/**
 * A permission as the catalog labels it: `Edit settings`. On a server, what it does
 * there: `Resize and mount its volumes`.
 */
export const permissionLabel = (permission: Permissions.PermissionId, scope = "") =>
  Permissions.labelOn(permission, scope);

/**
 * What `scope` held by its floor alone gives: the token sees it, its status and addresses, and no
 * more. The node is no place to see, but every place in it is.
 */
export const seesText = (scope: string) =>
  scope === NODE_HOME ? "View status everywhere" : "Sees this place";

/** Whether `granted` holds a place by its floor alone. */
export const seesOnly = (granted: ReadonlyArray<Permissions.PermissionId>) =>
  granted.length > 0 && granted.every((id) => Permissions.permissionOf(id).floor);

/**
 * The permission grants of one place as they read: only what does anything there, as the token
 * editor reads them, so a grant kept from before permissions had a reach names nothing it cannot
 * do; what another one granted there includes is left to that one; and a floor permission beside anything else comes with it and is
 * left out, while alone it is the place seen.
 */
const readGrants = (scope: string, entries: ReadonlyArray<Schemas["TokenGrant"]>) => {
  const working = Permissions.sorted(
    entries.filter(isPermissionGrant).flatMap((grant) => [...workingOn(scope, grant.permission)]),
  ).filter((id) => !Permissions.permissionOf(id).floor);
  const granted = working.filter(
    (id) => !working.some((other) => other !== id && Permissions.closed([other]).has(id)),
  );
  // Any grant on a place shows it: with no role and nothing that works there, that is all it does.
  const sees = granted.length === 0 && entries.every(isPermissionGrant);
  return { sees, granted };
};

/** The first in catalog order names the rest, so two tokens with as many grants on one place still read apart. */
const named = (
  scope: string,
  granted: ReadonlyArray<Permissions.PermissionId>,
  first: Permissions.PermissionId,
) =>
  granted.length === 1
    ? permissionLabel(first, scope)
    : `${permissionLabel(first, scope)} and ${granted.length - 1} more`;

/** `Viewer + Edit settings`, or `Viewer + Edit settings and 2 more`: a place's role and what is beside it. */
const summaryOf = (
  directory: GrantDirectory,
  scope: string,
  entries: ReadonlyArray<Schemas["TokenGrant"]>,
) => {
  const role = entries.find((grant) => "roleId" in grant);
  const { sees, granted } = readGrants(scope, entries);
  if (sees) return seesText(scope);
  const [only] = granted;
  const labels = [
    ...(role === undefined ? [] : [directory.roleName(scope, role.roleId)]),
    ...(only === undefined ? [] : [named(scope, granted, only)]),
  ];
  return labels.join(" + ");
};

/** One chip per role and per permission granted on a place, as `readGrants` reads them. */
const chipsOf = (
  directory: GrantDirectory,
  scope: string,
  entries: ReadonlyArray<Schemas["TokenGrant"]>,
) => {
  const { sees, granted } = readGrants(scope, entries);
  if (sees) return [{ key: "sees", label: seesText(scope) }];
  return [
    ...entries.flatMap((grant) =>
      "roleId" in grant
        ? [{ key: grant.roleId, label: directory.roleName(scope, grant.roleId) }]
        : [],
    ),
    ...granted.map((permission) => ({
      key: permission,
      label: permissionLabel(permission, scope),
    })),
  ];
};

/** What a token that follows its owner may do, wherever its grants would show. */
const FOLLOWS_OWNER = "Same as your account";

/** Keep permissions grouped by scope. A token can have both a role and individual grants there. */
export function GrantChips({
  directory,
  grants,
  followsOwner = false,
  all = false,
}: {
  readonly directory: GrantDirectory;
  readonly grants: ReadonlyArray<Schemas["TokenGrant"]>;
  /** The token inherits the owner's permissions on each request. */
  readonly followsOwner?: boolean;
  readonly all?: boolean;
}) {
  if (followsOwner) {
    return (
      <span className="text-xs">
        {FOLLOWS_OWNER}
        {all ? (
          <span className="block text-muted-foreground">
            This token follows changes to your permissions until it expires or is revoked.
          </span>
        ) : null}
      </span>
    );
  }
  if (grants.length === 0) {
    return <span className="text-xs text-muted-foreground">None</span>;
  }
  const byScope = Map.groupBy(sortGrants(directory.places, grants), (grant) => grant.scope);
  const scopes = [...byScope].map(([scope, entries]) => ({
    scope,
    summary: summaryOf(directory, scope, entries),
    place: placeLabel(directory.places, scope),
    grants: chipsOf(directory, scope, entries),
  }));
  if (!all) {
    // Two lines at most, so a row keeps its height; the token's page lists every grant.
    const shown = scopes.slice(0, 2);
    const rest = scopes.length - shown.length;
    return (
      <span className="grid min-w-0 grid-cols-grant-summary items-center gap-x-3 gap-y-0.5 text-xs">
        {shown.map((entry, index) => (
          <Fragment key={entry.scope}>
            <span className="truncate text-muted-foreground">
              {entry.scope === NODE_HOME ? "Node" : entry.place}
            </span>
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate">{entry.summary}</span>
              {rest > 0 && index === shown.length - 1 ? (
                <span className="shrink-0 text-muted-foreground">
                  +{rest} {rest === 1 ? "place" : "places"}
                </span>
              ) : null}
            </span>
          </Fragment>
        ))}
      </span>
    );
  }
  return (
    <dl className="@container divide-y">
      {scopes.map((entry) => (
        <div
          key={entry.scope}
          className="flex flex-col gap-2 py-2 first:pt-0 last:pb-0 @lg:flex-row"
        >
          <dt className="text-sm font-medium wrap-anywhere @lg:w-1/3">{entry.place}</dt>
          <dd className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
            {entry.grants.map((grant) => (
              <Badge
                key={grant.key}
                tone="outline"
                className="h-auto max-w-full py-0.5 wrap-anywhere whitespace-normal"
              >
                {grant.label}
              </Badge>
            ))}
          </dd>
        </div>
      ))}
    </dl>
  );
}
