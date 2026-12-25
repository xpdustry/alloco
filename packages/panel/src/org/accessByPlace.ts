import { Access, Ids, Permissions, PermissionScopes } from "@alloco/contract";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

type Permission = Permissions.PermissionId;

export const AccessPlace = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("node") }),
  Schema.Struct({ kind: Schema.Literal("org"), org: Ids.OrgId }),
  Schema.Struct({ kind: Schema.Literal("project"), org: Ids.OrgId, project: Ids.ProjectId }),
  Schema.Struct({
    kind: Schema.Literal("unit"),
    org: Ids.OrgId,
    project: Ids.ProjectId,
    unit: Ids.UnitId,
  }),
]);
export type AccessPlace = typeof AccessPlace.Type;

const NODE_PLACE: AccessPlace = { kind: "node" };

export const scopeOfPlace = (place: AccessPlace): Access.Scope => {
  if (place.kind === "node") return Access.NODE_SCOPE;
  if (place.kind === "org") return Access.orgScope(place.org);
  return place.kind === "project"
    ? Access.projectScope(place.project)
    : Access.unitScope(place.unit);
};

export const PLACE_KINDS: Readonly<Record<AccessPlace["kind"], string>> = {
  node: "node",
  org: "organisation",
  project: "project",
  unit: "server",
};

const nearestPlaces = (target: AccessPlace): ReadonlyArray<AccessPlace> => {
  if (target.kind === "node" || target.kind === "org") return [target];
  const org: AccessPlace = { kind: "org", org: target.org };
  if (target.kind === "project") return [target, org];
  return [target, { kind: "project", org: target.org, project: target.project }, org];
};

type Listed = Pick<typeof Access.MembershipList.Type, "memberships" | "roles" | "places">;

const placeFrom = (listed: Access.MembershipPlace): AccessPlace | null => {
  const { kind, orgId: org, projectId: project } = listed;
  if (kind === "node") return NODE_PLACE;
  if (org === null) return null;
  if (kind === "org") return { kind, org };
  if (project === null) return null;
  return kind === "project"
    ? { kind, org, project }
    : { kind, org, project, unit: Ids.UnitId.make(listed.scope.slice("unit:".length)) };
};

export type PlaceNames = (scope: string) => string;

const idIn = (scope: string) => scope.slice(scope.indexOf(":") + 1);

export const placeNamesOf = ({ places }: Pick<Listed, "places">): PlaceNames => {
  const names = new Map<string, string>([[Access.NODE_SCOPE, "this node"]]);
  for (const { scope, orgId, projectId, path } of places) {
    const around = [
      ...(orgId === null ? [] : [Access.orgScope(orgId)]),
      ...(projectId === null ? [] : [Access.projectScope(projectId)]),
      scope,
    ];
    (path ?? []).forEach((name, index, all) => {
      const at = index === all.length - 1 ? scope : around[index];
      if (at !== undefined) names.set(at, name);
    });
  }
  return (scope) => names.get(scope) ?? idIn(scope);
};

export interface PlacedGrant {
  readonly membership: Access.Membership;
  readonly scope: Access.Scope;
  readonly place: AccessPlace;
  readonly role: Access.MembershipRole | null;
}

export interface PersonWithAccess {
  readonly person: Access.Membership["person"];
  readonly reaching: ReadonlyArray<PlacedGrant>;
  readonly inside: ReadonlyArray<PlacedGrant>;
  readonly held: ReadonlySet<Permission>;
}

const DEPTH = { node: 0, org: 1, project: 2, unit: 3 } as const;

export const heldThrough = (grants: ReadonlyArray<PlacedGrant>, place: AccessPlace) =>
  new Set(
    PermissionScopes.heldOn(
      grants.flatMap(({ place: at, role }) =>
        role === null ? [] : [{ place: at, permissions: new Set(role.permissions) }],
      ),
      place,
    ),
  );

export const peopleAt = (list: Listed, target: AccessPlace): ReadonlyArray<PersonWithAccess> => {
  const roles = new Map(list.roles.map((role) => [role.id, role]));
  const places = new Map(list.places.map((listed) => [listed.scope, placeFrom(listed)]));
  const byPerson = Map.groupBy(
    list.memberships.flatMap((membership): ReadonlyArray<PlacedGrant> => {
      const { scope, roleId } = membership;
      const onNode = scope === Access.NODE_SCOPE;
      if (onNode && target.kind !== "node") return [];
      const place = onNode ? NODE_PLACE : (places.get(scope) ?? null);
      return place === null || !PermissionScopes.touches(place, target)
        ? []
        : [{ membership, scope, place, role: roles.get(roleId) ?? null }];
    }),
    ({ membership }) => membership.person.id,
  );
  return [...byPerson.values()]
    .flatMap((grants) => {
      const person = grants[0]?.membership.person;
      if (person === undefined) return [];
      const reaching = grants
        .filter(({ place }) => PermissionScopes.covers(place, target))
        .toSorted((a, b) => DEPTH[b.place.kind] - DEPTH[a.place.kind]);
      return [
        {
          person,
          reaching,
          inside: grants.filter((grant) => !reaching.includes(grant)),
          held: heldThrough(grants, target),
        },
      ];
    })
    .toSorted((a, b) => a.person.username.localeCompare(b.person.username));
};

export const grantsOfPerson = ({ reaching, inside }: PersonWithAccess) => [...reaching, ...inside];

export interface AccessSection {
  readonly id: string;
  readonly kind: "here" | "above" | "part";
  readonly place: AccessPlace | null;
  readonly people: ReadonlyArray<PersonWithAccess>;
}

export const accessSectionsOf = (
  people: ReadonlyArray<PersonWithAccess>,
  target: AccessPlace,
): ReadonlyArray<AccessSection> => {
  const near = nearestPlaces(target).map((place): AccessSection => {
    const id = scopeOfPlace(place);
    return {
      id,
      kind: place === target ? "here" : "above",
      place,
      people: people.filter(({ reaching }) => reaching[0]?.scope === id),
    };
  });
  const part: AccessSection = {
    id: "part",
    kind: "part",
    place: null,
    people: people.filter(({ reaching }) => reaching.length === 0),
  };
  return [...near, part].filter(({ kind, people: held }) => kind === "here" || held.length > 0);
};

export interface AccessFilter {
  readonly text: string;
  readonly can: Permission | null;
  readonly roleId: Ids.RoleId | null;
}

export const isFiltering = ({ text, can, roleId }: AccessFilter) =>
  Str.isNonEmpty(text.trim()) || can !== null || roleId !== null;

const isFloor = (id: Permission) => Permissions.FLOOR.includes(id);

export const grantsGiving = (
  person: PersonWithAccess,
  can: Permission,
): ReadonlyArray<PlacedGrant> => {
  if (person.person.disabled) return [];
  if (person.reaching.length > 0 && person.held.has(can))
    return isFloor(can)
      ? person.reaching
      : person.reaching.filter(({ role }) => role?.permissions.includes(can) === true);
  return person.inside.filter((grant) => heldThrough([grant], grant.place).has(can));
};

export const matchesFilter = (person: PersonWithAccess, filter: AccessFilter) => {
  const text = filter.text.trim().toLowerCase();
  const grants = grantsOfPerson(person);
  return (
    (filter.roleId === null ||
      grants.some(({ membership }) => membership.roleId === filter.roleId)) &&
    (filter.can === null || grantsGiving(person, filter.can).length > 0) &&
    (Str.isEmpty(text) ||
      person.person.username.toLowerCase().includes(text) ||
      grants.some(({ role }) => role?.name.toLowerCase().includes(text) === true))
  );
};

export const askableOn = (target: AccessPlace) =>
  Permissions.PERMISSIONS.filter(
    ({ id, floor }) => !floor && PermissionScopes.reaches(id, target.kind),
  );

export const placesHeldBy = (
  person: PersonWithAccess,
  target: AccessPlace,
  can: Permission | null,
): ReadonlyArray<AccessPlace> => {
  const whole = person.reaching.length > 0;
  if (target.kind === "node" && !whole) return [];
  const giving = can === null || person.held.has(can) ? [] : grantsGiving(person, can);
  const parts = new Map((whole ? giving : person.inside).map(({ scope, place }) => [scope, place]));
  return [...parts.values(), ...(whole ? [target] : [])];
};

export const heldMoreInside = (person: PersonWithAccess): ReadonlyArray<Access.Scope> => {
  const all = grantsOfPerson(person);
  const gives = person.inside.filter(({ scope, place }) => {
    const around = heldThrough(
      all.filter((grant) => grant.scope !== scope),
      place,
    );
    return [...heldThrough(all, place)].some((id) => !around.has(id));
  });
  return [...new Set(gives.map(({ scope }) => scope))];
};

export const grantsReaching = (
  person: PersonWithAccess,
  place: AccessPlace,
): ReadonlyArray<PlacedGrant> => {
  const all = grantsOfPerson(person);
  const covering = all.filter((grant) => PermissionScopes.covers(grant.place, place));
  return covering.length > 0
    ? covering
    : all.filter((grant) => PermissionScopes.covers(place, grant.place));
};

export const grantsBringing = (
  person: PersonWithAccess,
  id: Permission,
  place: AccessPlace,
): ReadonlyArray<PlacedGrant> =>
  isFloor(id)
    ? grantsReaching(person, place)
    : grantsOfPerson(person).filter(
        (grant) =>
          PermissionScopes.covers(grant.place, place) &&
          grant.role?.permissions.includes(id) === true,
      );

export const roleLabel = ({ role }: PlacedGrant) => role?.name ?? "Custom role";

export const grantLabel = (grant: PlacedGrant, here: string, names: PlaceNames) =>
  grant.scope === here
    ? `${roleLabel(grant)} here`
    : `${roleLabel(grant)} on ${names(grant.scope)}`;
