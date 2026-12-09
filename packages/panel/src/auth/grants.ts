import type { IdPrefixes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { inRoleOrder } from "../org/grid.ts";
import type { Option, Options } from "../ui/options.ts";

type Kind = "node" | "org" | "project" | "unit";

export type TokenGrant = Schemas["TokenGrant"];
export type LevelGrant = Schemas["TokenLevelGrant"];

export const isLevelGrant = (grant: TokenGrant): grant is LevelGrant => "category" in grant;

export const NODE_SCOPE = "node";

interface Named {
  readonly id: string;
  readonly name: string;
}

export interface Place {
  readonly scope: string;
  /** The organisation it is in; empty for the node. */
  readonly org: string;
  readonly kind: Kind;
  readonly label: string;
}

/** A role on a place: what the token dialog drafts, row by row. */
export interface Grant {
  readonly scope: string;
  readonly roleId: string;
}

export interface GrantDraft extends Grant {
  /** Stable row key for React reconciliation when a row changes scope. */
  readonly key: number;
}

let drafted = 0;

export const draftOf = (grant: Grant = { scope: "", roleId: "" }): GrantDraft => {
  drafted += 1;
  return { key: drafted, scope: grant.scope, roleId: grant.roleId };
};

export const grantsOf = (rows: ReadonlyArray<Grant>): Array<Grant> =>
  rows.map(({ scope, roleId }) => ({ scope, roleId }));

const PATH = " › ";

const NODE_LABEL = "The whole node";

const NODE_PLACE: Place = { scope: NODE_SCOPE, org: "", kind: "node", label: NODE_LABEL };

/** Every place a grant can name; the node only for who holds something on it. */
export const placesOf = (
  orgs: ReadonlyArray<Named>,
  projectsOf: (org: string) => ReadonlyArray<Named>,
  unitsOf: (project: string) => ReadonlyArray<Named>,
  node = false,
): ReadonlyArray<Place> => [
  ...(node ? [NODE_PLACE] : []),
  ...orgs.flatMap((org) => [
    { scope: `org:${org.id}`, org: org.id, kind: "org" as const, label: org.name },
    ...projectsOf(org.id).flatMap((project) => {
      const path = `${org.name}${PATH}${project.name}`;
      return [
        { scope: `project:${project.id}`, org: org.id, kind: "project" as const, label: path },
        ...unitsOf(project.id).map((unit) => ({
          scope: `unit:${unit.id}`,
          org: org.id,
          kind: "unit" as const,
          label: `${path}${PATH}${unit.name}`,
        })),
      ];
    }),
  ]),
];

const KINDS: Readonly<Record<IdPrefixes.ScopeKind, string>> = {
  org: "organisation",
  project: "project",
  unit: "server",
};

const isScopeKind = (kind: string): kind is IdPrefixes.ScopeKind => Object.hasOwn(KINDS, kind);

export const placeLabel = (places: ReadonlyArray<Place>, scope: string) => {
  if (scope === NODE_SCOPE) return NODE_LABEL;
  const place = places.find((each) => each.scope === scope);
  if (place !== undefined) return place.label;
  const kind = scope.slice(0, scope.indexOf(":"));
  return isScopeKind(kind) ? `Unknown ${KINDS[kind]}` : scope;
};

export const takenBy = (rows: ReadonlyArray<Grant>, index: number): ReadonlySet<string> =>
  new Set(rows.filter((row, at) => at !== index && row.scope !== "").map((row) => row.scope));

export const placeOptions = (
  places: ReadonlyArray<Place>,
  orgs: ReadonlyArray<Named>,
  taken: ReadonlySet<string>,
): Options =>
  [{ id: "", name: "Node" }, ...orgs].flatMap((org) => {
    const options = places
      .filter((place) => place.org === org.id)
      .map((place): Option => ({
        value: place.scope,
        label: place.label,
        disabled: taken.has(place.scope),
      }));
    return options.length === 0 ? [] : [{ group: org.name, options }];
  });

export const roleOptions = (
  roles: ReadonlyArray<Named>,
  fits: (role: string) => boolean,
): Options =>
  inRoleOrder(roles).map((role) => ({
    value: role.id,
    label: role.name,
    disabled: !fits(role.id),
  }));

export const moveTo = (
  row: GrantDraft,
  scope: string,
  rolesThere: ReadonlyArray<Named>,
): GrantDraft => ({
  key: row.key,
  scope,
  roleId: rolesThere.some((role) => role.id === row.roleId) ? row.roleId : "",
});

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

export const grantsReady = (
  rows: ReadonlyArray<Grant>,
  fits: (row: Grant) => boolean,
  { allowNone = false }: { readonly allowNone?: boolean } = {},
) =>
  (allowNone || rows.length > 0) &&
  rows.every((row) => row.scope !== "" && row.roleId !== "" && fits(row)) &&
  new Set(rows.map((row) => row.scope)).size === rows.length;

const grantKey = (grant: Grant | TokenGrant) =>
  "roleId" in grant
    ? `${grant.scope}=${grant.roleId}`
    : `${grant.scope}:${grant.category}=${grant.level}`;

const keyOf = (grants: ReadonlyArray<Grant | TokenGrant>) =>
  grants.map(grantKey).toSorted().join(",");

export const sameGrants = (
  a: ReadonlyArray<Grant | TokenGrant>,
  b: ReadonlyArray<Grant | TokenGrant>,
) => keyOf(a) === keyOf(b);
