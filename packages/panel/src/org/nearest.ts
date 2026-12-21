/**
 * Who can do what on a place, from its list of members: one entry per person, filed under the
 * nearest place that gives them access to it. Pure, so the component only draws and a test can
 * walk it. What someone holds is reckoned by `Places.heldOn`, as the server decides it.
 */
import { Permissions, Places } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";

type Membership = Schemas["Membership"];
type ListedRole = Schemas["MembershipRole"];
type Permission = Permissions.PermissionId;
export type Place = Places.Place;

export const NODE: Place = { kind: "node" };

export const scopeOf = (place: Place): string => {
  if (place.kind === "node") return "node";
  if (place.kind === "org") return `org:${place.org}`;
  return place.kind === "project" ? `project:${place.project}` : `unit:${place.unit}`;
};

/** `target` and every place above it inside its organisation, nearest first. */
const above = (target: Place): ReadonlyArray<Place> => {
  if (target.kind === "node" || target.kind === "org") return [target];
  const org: Place = { kind: "org", org: target.org };
  if (target.kind === "project") return [target, org];
  return [target, { kind: "project", org: target.org, project: target.project }, org];
};

interface Listed {
  readonly memberships: ReadonlyArray<Membership>;
  readonly roles: ReadonlyArray<ListedRole>;
  readonly places: ReadonlyArray<Schemas["MembershipPlace"]>;
}

const idOf = (scope: string) => scope.slice(scope.indexOf(":") + 1);

/** A place as the list says where it sits; `undefined` for one gone since. */
const placeFrom = (listed: Schemas["MembershipPlace"]): Place | undefined => {
  const { kind, orgId: org, projectId: project } = listed;
  if (kind === "node") return NODE;
  if (org === null) return undefined;
  if (kind === "org") return { kind, org };
  if (project === null) return undefined;
  return kind === "project"
    ? { kind, org, project }
    : { kind, org, project, unit: idOf(listed.scope) };
};

/** What a place is called, by its scope; `undefined` where the list does not say. */
export type Names = (scope: string) => string | undefined;

/**
 * Every name a list gives: each place it names and what holds it, so a server's project is named
 * even where nobody was added on the project itself.
 */
export const namesOf = (list: Pick<Listed, "places">): Names => {
  const names = new Map<string, string>([["node", "this node"]]);
  for (const place of list.places) {
    const scopes = [
      place.orgId === null ? null : `org:${place.orgId}`,
      place.projectId === null ? null : `project:${place.projectId}`,
      place.scope,
    ].filter((scope) => scope !== null);
    const path = place.path ?? [];
    // The path ends with the place's own name; what holds it comes before, from the organisation in.
    path.forEach((name, index) => {
      const scope = index === path.length - 1 ? place.scope : scopes[index];
      if (scope !== undefined) names.set(scope, name);
    });
  }
  return (scope) => names.get(scope);
};

export interface Grant {
  readonly membership: Membership;
  readonly scope: string;
  readonly place: Place;
  /** `undefined` for a role the list does not name: one deleted since, which gives nothing. */
  readonly role: ListedRole | undefined;
}

export interface Person {
  readonly person: Membership["person"];
  /** Grants on the place or above it, nearest first. */
  readonly reaching: ReadonlyArray<Grant>;
  /** Grants on places inside it only. */
  readonly inside: ReadonlyArray<Grant>;
  /** What all of it comes to on the place, the floor included. */
  readonly held: ReadonlySet<Permission>;
}

const DEPTH = { node: 0, org: 1, project: 2, unit: 3 } as const;

const asGrants = (grants: ReadonlyArray<Grant>): ReadonlyArray<Places.Grant> =>
  grants.flatMap(({ place, role }) =>
    role === undefined ? [] : [{ place, permissions: new Set(role.permissions) }],
  );

/** What `grants` come to on `place`. */
export const heldBy = (grants: ReadonlyArray<Grant>, place: Place): ReadonlySet<Permission> =>
  new Set(Places.heldOn(asGrants(grants), place));

/**
 * Everyone the list names, once each, with what they hold on `target`. Off the node, a grant on
 * the node is the node's: the people who run it are not listed. A grant that does not meet
 * `target`, or is on a place gone since, is left out, as the list itself leaves it out.
 */
export const peopleAt = (list: Listed, target: Place): ReadonlyArray<Person> => {
  const roles = new Map(list.roles.map((role) => [role.id, role]));
  const places = new Map(list.places.map((listed) => [listed.scope, placeFrom(listed)]));
  const byPerson = new Map<string, Array<Grant>>();
  for (const membership of list.memberships) {
    if (target.kind !== "node" && membership.scope === "node") continue;
    const place = membership.scope === "node" ? NODE : places.get(membership.scope);
    if (place === undefined || !Places.touches(place, target)) continue;
    const grant: Grant = {
      membership,
      scope: membership.scope,
      place,
      role: roles.get(membership.roleId),
    };
    const held = byPerson.get(membership.person.id);
    if (held === undefined) byPerson.set(membership.person.id, [grant]);
    else held.push(grant);
  }
  return [...byPerson.values()]
    .map((grants): Person => {
      const reaching = grants
        .filter((grant) => Places.covers(grant.place, target))
        .toSorted((a, b) => DEPTH[b.place.kind] - DEPTH[a.place.kind]);
      return {
        person: grants[0]?.membership.person ?? { id: "", username: "", disabled: false },
        reaching,
        inside: grants.filter((grant) => !reaching.includes(grant)),
        held: heldBy(grants, target),
      };
    })
    .toSorted((a, b) => a.person.username.localeCompare(b.person.username));
};

/** All of someone's grants, nearest first: where they were added. */
export const grantsOf = (person: Person) => [...person.reaching, ...person.inside];

const PART = "part";

export interface Section {
  /** The scope of the place that gives access, or `PART` for those who only hold a part. */
  readonly id: string;
  readonly kind: "here" | "above" | "part";
  readonly place: Place | null;
  readonly people: ReadonlyArray<Person>;
}

/**
 * Everyone once, under the nearest place that gives them access: here, then each place above,
 * then whoever only holds something inside. The counts add up to everyone. A section above with
 * nobody in it is left out; "here" always stays, to say nobody was added on it.
 */
export const sectionsAt = (
  people: ReadonlyArray<Person>,
  target: Place,
): ReadonlyArray<Section> => {
  const near = above(target).map((place): Section => ({
    id: scopeOf(place),
    kind: place === target ? "here" : "above",
    place,
    people: people.filter((person) => person.reaching[0]?.scope === scopeOf(place)),
  }));
  const part: Section = {
    id: PART,
    kind: "part",
    place: null,
    people: people.filter((person) => person.reaching.length === 0),
  };
  return [...near, part].filter((section) => section.kind === "here" || section.people.length > 0);
};

/** The first section with anyone in it: the one that starts open. */
export const nearestOf = (sections: ReadonlyArray<Section>) =>
  sections.find((section) => section.people.length > 0)?.id;

/** The place directly inside `target` that holds `place`: which part of it someone holds. */
const branchOf = (place: Place, target: Place): string => {
  if (target.kind === "org" && place.kind === "unit") {
    return `project:${place.project}`;
  }
  if (target.kind === "node" && place.kind !== "node") return `org:${place.org}`;
  return scopeOf(place);
};

export interface Tally {
  /** A role ID, or for those who hold a part, the scope of the part. */
  readonly key: string;
  readonly count: number;
}

const counted = (keys: ReadonlyArray<string>): ReadonlyArray<Tally> => {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts].map(([key, count]) => ({ key, count })).toSorted((a, b) => b.count - a.count);
};

/**
 * What a shut section holds: how many hold each role where the section gives access, or for those
 * who hold a part, how many hold each part. Someone holding two parts counts in each.
 */
export const tallyOf = (section: Section, target: Place): ReadonlyArray<Tally> =>
  section.kind === "part"
    ? counted(
        section.people.flatMap((person) => [
          ...new Set(person.inside.map((grant) => branchOf(grant.place, target))),
        ]),
      )
    : counted(
        section.people.flatMap((person) =>
          person.reaching
            .filter((grant) => grant.scope === section.id)
            .map((grant) => grant.membership.roleId),
        ),
      );

export interface Filter {
  /** A person's name or a role's, in part. */
  readonly text: string;
  /** Who can do this, on all of the place or a part of it. */
  readonly can: Permission | null;
  /** Holds this role somewhere listed. */
  readonly role: string | null;
  /** What `can` also takes on this place, held on all of it: a custom image's to delete it. */
  readonly also: ReadonlyArray<Permission>;
}

export const NO_FILTER: Filter = { text: "", can: null, role: null, also: [] };

/** What deleting a server also takes while it runs a custom image, as the node asks it. */
export const alsoToDo = (can: Permission | null, customImage: boolean): ReadonlyArray<Permission> =>
  customImage && can === "servers.delete" ? ["servers.custom"] : [];

export const isFiltering = (filter: Filter) =>
  filter.text.trim() !== "" || filter.can !== null || filter.role !== null;

/**
 * The grants that give `can`: on all of the place, those that bring it there; failing that, the
 * grants inside whose own role brings it on their own place, whatever they hold on all of it. A
 * disabled account can do nothing at all.
 */
export const givingOf = (person: Person, can: Permission): ReadonlyArray<Grant> => {
  if (person.person.disabled) return [];
  if (person.reaching.length > 0 && person.held.has(can)) {
    // A floor permission comes with any of them.
    if (Permissions.FLOOR.includes(can)) return person.reaching;
    return person.reaching.filter((grant) => grant.role?.permissions.includes(can) === true);
  }
  // Not what a grant above brings there: that one is credited where it is, or not at all.
  return person.inside.filter((grant) => heldBy([grant], grant.place).has(can));
};

const nameOfRole = (grant: Grant) => grant.role?.name ?? "";

export const matches = (person: Person, filter: Filter): boolean => {
  const text = filter.text.trim().toLowerCase();
  const grants = grantsOf(person);
  return (
    (filter.role === null || grants.some((grant) => grant.membership.roleId === filter.role)) &&
    (filter.can === null || givingOf(person, filter.can).length > 0) &&
    filter.also.every((each) => person.held.has(each)) &&
    (text === "" ||
      person.person.username.toLowerCase().includes(text) ||
      grants.some((grant) => nameOfRole(grant).toLowerCase().includes(text)))
  );
};

/**
 * The permissions worth asking "who can" of on `target`: none that everyone holds, and none that
 * does nothing there.
 */
export const askableOn = (target: Place): ReadonlyArray<Permission> =>
  Permissions.PERMISSIONS.filter((each) => !each.floor && Places.reaches(each.id, target.kind)).map(
    (each) => each.id,
  );

/**
 * Where to look for what someone holds: the place, or each part they hold of it. Asked who `can`,
 * someone who can only on a part is shown that part first, so what they were found by leads.
 */
export const placesFor = (
  person: Person,
  target: Place,
  can: Permission | null = null,
): ReadonlyArray<Place> => {
  const whole = person.reaching.length > 0;
  const giving = can === null || person.held.has(can) ? [] : givingOf(person, can);
  const parts = new Map(
    (whole ? giving : person.inside).map((grant) => [grant.scope, grant.place]),
  );
  return [...parts.values(), ...(whole ? [target] : [])];
};

/**
 * The places inside where someone was added that give them more there than all they hold around
 * it: what an account of the whole place leaves out.
 */
export const moreInside = (person: Person): ReadonlyArray<string> => {
  const all = grantsOf(person);
  const gives = person.inside.filter(({ scope, place }) => {
    const around = heldBy(
      all.filter((grant) => grant.scope !== scope),
      place,
    );
    return [...heldBy(all, place)].some((id) => !around.has(id));
  });
  return [...new Set(gives.map((grant) => grant.scope))];
};

/**
 * The grants that give anything on `place`: those on it or above it, or with none, those inside
 * it, which bring its floor.
 */
export const sourcesOn = (person: Person, place: Place): ReadonlyArray<Grant> => {
  const all = grantsOf(person);
  const covering = all.filter((grant) => Places.covers(grant.place, place));
  return covering.length > 0 ? covering : all.filter((grant) => Places.covers(place, grant.place));
};

/** The grants that bring `id` on `place`: any of `sourcesOn` for a floor permission. */
export const bringing = (person: Person, id: Permission, place: Place): ReadonlyArray<Grant> =>
  Permissions.FLOOR.includes(id)
    ? sourcesOn(person, place)
    : grantsOf(person).filter(
        (grant) =>
          Places.covers(grant.place, place) && grant.role?.permissions.includes(id) === true,
      );
