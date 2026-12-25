import { Access, IdPrefixes, type Ids, type Permissions } from "@alloco/contract";

import type { SelectOption } from "../../ui/SelectField.ts";

type Kind = Permissions.Reach;

export type TokenGrant = Access.TokenGrant;
export type PermissionGrant = Access.TokenPermissionGrant;

export const isPermissionGrant = (grant: TokenGrant): grant is PermissionGrant =>
  "permission" in grant;

export const { NODE_SCOPE } = Access;

interface Named<Id> {
  readonly id: Id;
  readonly name: string;
}

interface PlaceBase {
  readonly scope: Access.Scope;
  readonly label: string;
  readonly within: ReadonlyArray<Access.Scope>;
}

export type Place =
  | (PlaceBase & { readonly kind: "node"; readonly org: null })
  | (PlaceBase & { readonly kind: Exclude<Kind, "node">; readonly org: Ids.OrgId });

const PATH = " › ";

const NODE_LABEL = "Node (all orgs)";

const NODE_PLACE: Place = {
  scope: NODE_SCOPE,
  org: null,
  kind: "node",
  label: NODE_LABEL,
  within: [],
};

export const placesOf = (
  orgs: ReadonlyArray<Named<Ids.OrgId>>,
  projectsOf: (org: Ids.OrgId) => ReadonlyArray<Named<Ids.ProjectId>>,
  unitsOf: (project: Ids.ProjectId) => ReadonlyArray<Named<Ids.UnitId>>,
  node = false,
): ReadonlyArray<Place> => [
  ...(node ? [NODE_PLACE] : []),
  ...orgs.flatMap((org): ReadonlyArray<Place> => {
    const scope = Access.orgScope(org.id);
    return [
      {
        scope,
        org: org.id,
        kind: "org",
        label: org.name,
        within: [NODE_SCOPE],
      },
      ...projectsOf(org.id).flatMap((project): ReadonlyArray<Place> => {
        const path = `${org.name}${PATH}${project.name}`;
        const at = Access.projectScope(project.id);
        return [
          {
            scope: at,
            org: org.id,
            kind: "project",
            label: path,
            within: [NODE_SCOPE, scope],
          },
          ...unitsOf(project.id).map((unit): Place => ({
            scope: Access.unitScope(unit.id),
            org: org.id,
            kind: "unit",
            label: `${path}${PATH}${unit.name}`,
            within: [NODE_SCOPE, scope, at],
          })),
        ];
      }),
    ];
  }),
];

const KINDS: Readonly<Record<IdPrefixes.ScopeKind, string>> = {
  org: "organisation",
  project: "project",
  unit: "server",
};

export const placeLabel = (places: ReadonlyArray<Place>, scope: string) => {
  if (scope === NODE_SCOPE) return NODE_LABEL;
  const place = places.find((each) => each.scope === scope);
  if (place !== undefined) return place.label;
  const kind = scope.slice(0, scope.indexOf(":"));
  return IdPrefixes.isScopeKind(kind) ? `Unknown ${KINDS[kind]}` : scope;
};

const KIND_GROUPS: ReadonlyArray<readonly [Kind, string]> = [
  ["node", "Node"],
  ["org", "Organisations"],
  ["project", "Projects"],
  ["unit", "Servers"],
];

export const scopeOptions = (
  places: ReadonlyArray<Place>,
  taken: ReadonlySet<string>,
): ReadonlyArray<SelectOption> =>
  KIND_GROUPS.flatMap(([kind, group]) =>
    places
      .filter((place) => place.kind === kind)
      .map((place) => ({
        value: place.scope,
        label: place.label,
        group,
        disabled: taken.has(place.scope),
      })),
  );

export const sortGrants = <G extends { readonly scope: string }>(
  places: ReadonlyArray<Place>,
  grants: ReadonlyArray<G>,
): ReadonlyArray<G> => {
  const at = (scope: string) => {
    const index = places.findIndex((place) => place.scope === scope);
    return index === -1 ? places.length : index;
  };
  return grants.toSorted((a, b) => at(a.scope) - at(b.scope));
};

const grantKey = (grant: TokenGrant) =>
  "roleId" in grant ? `${grant.scope}=${grant.roleId}` : `${grant.scope}:${grant.permission}`;

const keyOf = (grants: ReadonlyArray<TokenGrant>) => grants.map(grantKey).toSorted().join(",");

export const sameGrants = (a: ReadonlyArray<TokenGrant>, b: ReadonlyArray<TokenGrant>) =>
  keyOf(a) === keyOf(b);
