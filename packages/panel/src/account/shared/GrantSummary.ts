import { type Access, Permissions } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { Badge } from "../../ui/Badge.ts";
import { plural } from "../../ui/format.ts";
import { NODE_HOME } from "./accessRoles.ts";
import { type GrantDirectory, roleNameOn } from "./grantDirectory.ts";
import { isPermissionGrant, placeLabel, sortGrants } from "./grantPlaces.ts";
import { workingOn } from "./tokenGrantDraft.ts";

type Permission = Permissions.PermissionId;
type Grants = ReadonlyArray<Access.TokenGrant>;

export const seesText = (scope: string) =>
  scope === NODE_HOME ? "View status everywhere" : "Sees this place";

export const seesOnly = (granted: ReadonlyArray<Permission>) =>
  granted.length > 0 && granted.every((id) => Permissions.permissionOf(id).floor);

const readGrants = (scope: string, entries: Grants) => {
  const working = Permissions.sorted(
    entries
      .filter(isPermissionGrant)
      .flatMap(({ permission }) => [...workingOn(scope, permission)]),
  ).filter((id) => !Permissions.permissionOf(id).floor);
  const granted = working.filter(
    (id) => !working.some((other) => other !== id && Permissions.closed([other]).has(id)),
  );
  return { sees: granted.length === 0 && entries.every(isPermissionGrant), granted };
};

const labelsOf = (directory: GrantDirectory, scope: string, entries: Grants) => {
  const { sees, granted } = readGrants(scope, entries);
  const roles = entries.flatMap((grant) =>
    "roleId" in grant ? [roleNameOn(directory, scope, grant.roleId)] : [],
  );
  return {
    roles: sees ? [seesText(scope)] : roles,
    permissions: granted.map((id) => Permissions.labelOn(id, scope)),
  };
};

const groupsOf = (directory: GrantDirectory, grants: Grants) => {
  const byScope = new Map<string, Array<Access.TokenGrant>>();
  for (const grant of sortGrants(directory.places, grants))
    byScope.set(grant.scope, [...(byScope.get(grant.scope) ?? []), grant]);
  return [...byScope].map(([scope, entries]) => ({
    scope,
    place: placeLabel(directory.places, scope),
    ...labelsOf(directory, scope, entries),
  }));
};

const shortOf = ({ roles, permissions: [first, ...rest] }: ReturnType<typeof labelsOf>) =>
  [
    ...roles,
    ...(first === undefined
      ? []
      : [rest.length === 0 ? first : `${first} and ${rest.length} more`]),
  ].join(" + ");

const MOST_PLACES = 2;

interface Granted {
  readonly grants: Grants;
  readonly followsOwner: boolean;
}

export const GrantSummary = <M>(
  h: Html.H<M>,
  directory: GrantDirectory,
  { grants, followsOwner }: Granted,
) => {
  if (followsOwner) return h.span.class("text-xs").children("Same as your account");
  if (grants.length === 0)
    return h.span.class("text-xs text-muted-foreground").children("No permissions");
  const groups = groupsOf(directory, grants);
  const rest = groups.length - MOST_PLACES;
  return h.span.class("grid min-w-0 gap-y-0.5 text-xs").children(
    groups.slice(0, MOST_PLACES).map((group) =>
      h.span
        .key(group.scope)
        .class("flex min-w-0 gap-x-2")
        .children(
          h.span
            .class("max-w-1/2 shrink-0 truncate text-muted-foreground")
            .children(group.scope === NODE_HOME ? "Node" : group.place),
          h.span.class("min-w-0 truncate").children(shortOf(group)),
        ),
    ),
    rest > 0
      ? h.span
          .key("rest")
          .class("text-muted-foreground")
          .children(`+${plural(rest, "place")}`)
      : null,
  );
};

export const GrantList = <M>(
  h: Html.H<M>,
  directory: GrantDirectory,
  { grants, followsOwner }: Granted,
) => {
  if (followsOwner)
    return h.p
      .class("text-sm text-pretty")
      .children(
        "Same as your account. This token follows changes to your permissions until it expires or is revoked.",
      );
  if (grants.length === 0)
    return h.p.class("text-sm text-muted-foreground").children("No permissions");
  return h.dl.class("@container divide-y").children(
    groupsOf(directory, grants).map(({ scope, place, roles, permissions }) =>
      h.div
        .key(scope)
        .class("flex flex-col gap-2 py-2 first:pt-0 last:pb-0 @lg:flex-row")
        .children(
          h.dt.class("text-sm font-medium wrap-anywhere @lg:w-1/3").children(place),
          h.dd.class("flex min-w-0 flex-1 flex-wrap items-center gap-1").children(
            [...roles, ...permissions].map((label) =>
              Badge(h, {
                variant: "outline",
                className: "h-auto max-w-full whitespace-normal wrap-anywhere",
              })
                .key(label)
                .children(label),
            ),
          ),
        ),
    ),
  );
};
