/**
 * What the panel reckons someone holds on a place, from a list of members and the roles it names,
 * against what the loader reads for them and the evaluator decides with. Random memberships over a
 * small tree of places, decided both ways on every place.
 */
import { Access, type Ids, Permissions, PermissionScopes } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import { Memberships } from "./Memberships.ts";
import { Organisations } from "./Organisations.ts";
import { People } from "./People.ts";
import * as PermissionRules from "./PermissionRules.ts";
import { NODE, type Place, scopeOf } from "./PermissionRules.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import { Roles } from "./Roles.ts";
import * as TestAccess from "./TestAccess.ts";

type Permission = Permissions.PermissionId;

/** What a role inside an organisation may name: no floor, nothing of the node. */
const TENANT: ReadonlyArray<Permission> = Arr.filter(
  Permissions.PERMISSION_IDS,
  (id) => !Permissions.NODE_ONLY.has(id) && !Permissions.FLOOR.includes(id),
);

const NODE_ROLES = [Access.NODE_VIEWER_ROLE_ID, Access.NODE_OPERATOR_ROLE_ID];
const TENANT_ROLES = [
  Access.OWNER_ROLE_ID,
  Access.HOST_ROLE_ID,
  Access.OPERATOR_ROLE_ID,
  Access.VIEWER_ROLE_ID,
];

/** A world: custom roles by their permissions, and each person's grants as place and role picks. */
const upTo = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }));
const World = Schema.Struct({
  roles: Schema.Array(
    Schema.Array(Schema.Literals(TENANT)).check(Schema.isUnique(), Schema.isMaxLength(5)),
  ).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
  people: Schema.Array(
    Schema.Array(Schema.Struct({ place: upTo(7), role: upTo(20) })).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(4),
      Schema.makeFilter((held) => new Set(held.map(({ place }) => place)).size === held.length),
    ),
  ).check(Schema.isMinLength(8), Schema.isMaxLength(14)),
});
const anyWorld = Arbitrary.schema(World);

/** Fixed, so a counterexample replays. */
const SEEDS = [1, 2, 3, 4];

/** What the evaluator lets `holder` do on all of `place`, a permission at a time. */
const decided = (holder: PermissionRules.Holder, place: Place) =>
  Arr.filter(
    Permissions.PERMISSION_IDS,
    (permission) =>
      PermissionScopes.reaches(permission, place.kind) &&
      PermissionRules.holds(holder, permission, place),
  );

/** `memberships` as grants, read through the roles their list names. */
const grantsFrom = (
  list: Omit<typeof Access.MembershipList.Type, "cursor">,
  person: Ids.PersonId,
  placeOf: (scope: Access.Scope) => Place,
): ReadonlyArray<PermissionScopes.Grant> =>
  Arr.flatMap(list.memberships, (membership) => {
    const role = list.roles.find((each) => each.id === membership.roleId);
    return membership.person.id !== person || role === undefined
      ? []
      : [{ place: placeOf(membership.scope), permissions: new Set(role.permissions) }];
  });

const agree = (seed: number) =>
  TestAccess.world(({ admin, org }) =>
    Effect.gen(function* () {
      const [world] = yield* Arbitrary.sampleEffect(anyWorld, { seed, count: 1, size: 14 });
      if (world === undefined) return assert.fail("no world drawn");
      const users = yield* People;
      const memberships = yield* Memberships;
      const organisations = yield* Organisations;
      const roles = yield* Roles;
      const readDb = yield* ReadDb;

      const games = yield* TestAccess.project(org, "games");
      const web = yield* TestAccess.project(org, "web");
      const paper = yield* TestAccess.unit(games, "paper");
      const lobby = yield* TestAccess.unit(games, "lobby");
      const site = yield* TestAccess.unit(web, "site");
      const vetted = yield* organisations.create(admin, {
        name: "vetted",
        budget: TestAccess.BUDGET,
      });
      const far = yield* TestAccess.project(vetted.id, "far");
      const inGames: Place = { kind: "project", org, project: games };
      const inWeb: Place = { kind: "project", org, project: web };
      const PLACES: ReadonlyArray<Place> = [
        NODE,
        { kind: "org", org },
        inGames,
        inWeb,
        { ...inGames, kind: "unit", unit: paper },
        { ...inGames, kind: "unit", unit: lobby },
        { ...inWeb, kind: "unit", unit: site },
        { kind: "project", org: vetted.id, project: far },
      ];
      const byScope = new Map(Arr.map(PLACES, (place) => [scopeOf(place), place]));
      const placeOf = (scope: Access.Scope) => {
        const found = byScope.get(scope);
        if (found === undefined) throw new Error(`No place ${scope}`);
        return found;
      };

      const custom = yield* Effect.forEach(
        world.roles,
        (permissions, index) => roles.create(admin, org, { name: `custom ${index}`, permissions }),
        { concurrency: 1 },
      );
      const rolesOn = (place: Place): ReadonlyArray<Ids.RoleId> => {
        if (place.kind === "node") return NODE_ROLES;
        return place.org === org
          ? [...TENANT_ROLES, ...Arr.map(custom, (role) => role.id)]
          : TENANT_ROLES;
      };
      const people = yield* Effect.forEach(
        world.people,
        (held, index) =>
          Effect.gen(function* () {
            const person = yield* users.create(admin, {
              username: `person${index}`,
              password: TestAccess.PASSWORD,
            });
            for (const { place: at, role: pick } of held) {
              const place = PLACES[at] ?? NODE;
              const choices = rolesOn(place);
              const role = choices[pick % choices.length] ?? Access.VIEWER_ROLE_ID;
              yield* memberships.grant(admin, { person: person.id, scope: scopeOf(place), role });
            }
            return person.id;
          }),
        { concurrency: 1 },
      );

      const { value: everywhere } = yield* memberships.list(admin, Access.NODE_SCOPE);
      let compared = 0;
      for (const person of people) {
        const loaded = yield* readDb.read(PrincipalLoader.loadPerson(person));
        if (loaded === undefined) return assert.fail(`${person} did not load`);
        const grants = grantsFrom(everywhere, person, placeOf);
        const onNode = Arr.some(grants, (grant) => grant.place.kind === "node");
        for (const place of PLACES) {
          const scope = scopeOf(place);
          const reckoned = PermissionScopes.heldOn(grants, place);
          assert.deepStrictEqual(reckoned, decided(loaded, place), `${person} on ${scope}`);
          // Off the node, a place's own list leaves out the node's people: it agrees for the rest.
          if (place.kind === "node" || onNode) continue;
          const { value: here } = yield* memberships.list(admin, scope);
          const listed = grantsFrom(here, person, placeOf);
          assert.deepStrictEqual(
            PermissionScopes.heldOn(listed, place),
            reckoned,
            `${person} listed on ${scope}`,
          );
          const named = new Set(Arr.map(here.memberships, (each) => each.roleId));
          assert.deepStrictEqual(
            new Set(Arr.map(here.roles, (role) => role.id)),
            named,
            `the roles listed on ${scope} are those its memberships hold`,
          );
          compared += 1;
        }
      }
      assert.isAbove(compared, 20, "enough places compared through their own list");
    }),
  );

layer(TestStore.platform, { buildPerTest: true })("PermissionScopes.heldOn", (it) => {
  it.effect("agrees with the loader and the evaluator on every place, for random memberships", () =>
    Effect.forEach(SEEDS, agree, { concurrency: 1, discard: true }),
  );
});
