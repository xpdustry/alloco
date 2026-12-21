import type { IdPrefixes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import type { Option, Options } from "../ui/options.ts";

type Kind = "node" | "org" | "project" | "unit";

export type TokenGrant = Schemas["TokenGrant"];
export type PermissionGrant = Schemas["TokenPermissionGrant"];

export const isPermissionGrant = (grant: TokenGrant): grant is PermissionGrant =>
  "permission" in grant;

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
  /** The places that hold it, the node first: a grant on any of them covers it. */
  readonly within: ReadonlyArray<string>;
}

const PATH = " › ";

const NODE_LABEL = "Node (all orgs)";

const NODE_PLACE: Place = {
  scope: NODE_SCOPE,
  org: "",
  kind: "node",
  label: NODE_LABEL,
  within: [],
};

/** Every place a grant can name; the node only for who holds something on it. */
export const placesOf = (
  orgs: ReadonlyArray<Named>,
  projectsOf: (org: string) => ReadonlyArray<Named>,
  unitsOf: (project: string) => ReadonlyArray<Named>,
  node = false,
): ReadonlyArray<Place> => [
  ...(node ? [NODE_PLACE] : []),
  ...orgs.flatMap((org) => {
    const scope = `org:${org.id}`;
    return [
      {
        scope,
        org: org.id,
        kind: "org" as const,
        label: org.name,
        within: [NODE_SCOPE],
      },
      ...projectsOf(org.id).flatMap((project) => {
        const path = `${org.name}${PATH}${project.name}`;
        const at = `project:${project.id}`;
        return [
          {
            scope: at,
            org: org.id,
            kind: "project" as const,
            label: path,
            within: [NODE_SCOPE, scope],
          },
          ...unitsOf(project.id).map((unit) => ({
            scope: `unit:${unit.id}`,
            org: org.id,
            kind: "unit" as const,
            label: `${path}${PATH}${unit.name}`,
            within: [NODE_SCOPE, scope, at],
          })),
        ];
      }),
    ];
  }),
];

/** `scope` and every place that holds it: what a grant must be on to reach it. */
export const coveringOf = (places: ReadonlyArray<Place>, scope: string): ReadonlyArray<string> => [
  ...(places.find((place) => place.scope === scope)?.within ??
    (scope === NODE_SCOPE ? [] : [NODE_SCOPE])),
  scope,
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

const KIND_GROUPS: ReadonlyArray<readonly [Kind, string]> = [
  ["node", "Node"],
  ["org", "Organisations"],
  ["project", "Projects"],
  ["unit", "Servers"],
];

/** Every place, grouped by kind; `taken` ones are offered but cannot be picked twice. */
export const scopeOptions = (places: ReadonlyArray<Place>, taken: ReadonlySet<string>): Options =>
  KIND_GROUPS.flatMap(([kind, group]) => {
    const options = places
      .filter((place) => place.kind === kind)
      .map((place): Option => ({
        value: place.scope,
        label: place.label,
        disabled: taken.has(place.scope),
      }));
    return options.length === 0 ? [] : [{ group, options }];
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

const grantKey = (grant: TokenGrant) =>
  "roleId" in grant ? `${grant.scope}=${grant.roleId}` : `${grant.scope}:${grant.permission}`;

const keyOf = (grants: ReadonlyArray<TokenGrant>) => grants.map(grantKey).toSorted().join(",");

export const sameGrants = (a: ReadonlyArray<TokenGrant>, b: ReadonlyArray<TokenGrant>) =>
  keyOf(a) === keyOf(b);
