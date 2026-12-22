/**
 * Migration 30 over random databases: whoever runs a command after ran it before, a person or
 * token loses it exactly where the node's history says, and every other call decides as it did.
 * The fixed scene is in `ExecMigration.test.ts`.
 */
import type * as NodeSqlite from "node:sqlite";

import { Access, Ids } from "@alloco/contract";
import { BuiltInRoles, Permissions } from "@alloco/contract/pure";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as FastCheck from "fast-check";

import * as TestStore from "#store/TestStore.ts";

import * as PermissionRules from "./PermissionRules.ts";
import { covers, NODE, type Place } from "./Places.ts";
import {
  ACME,
  EXEC,
  holdsFour,
  id,
  IN_ATTIC,
  IN_GONE,
  inAcme,
  LATER,
  LIVE,
  migrated,
  MIGRATED_AT,
  ON_GHOST,
  ON_OLD,
  onLobby,
  onPaper,
  type Permission,
  person,
  ranBefore,
  type Read,
  recipesOnly,
  rowsOf,
  runsNow,
  S,
  seedMemberships,
  seedPerson,
  seedRole,
  seedToken,
  SERVERS,
  FOUR,
  token,
  VETTED,
} from "./TestExecMigration.ts";

/**
 * What a random role or token row may hold beside the four: handing out roles, editing them,
 * letting in.
 */
const BESIDE: ReadonlyArray<Permission> = ["members.manage", "roles.manage", "people.impersonate"];

/** A place, and a pick among the roles usable there, by index: the world resolves them. */
interface Held {
  readonly place: number;
  readonly role: number;
}

/** Deleted places, after those that are: a grant there holds nothing. */
const GONE_SCOPES = [IN_GONE, ON_GHOST, IN_ATTIC, ON_OLD];

/** Mostly Acme's places, where grants nest: several of them on one server meet most often. */
const anyLivePlace = FastCheck.oneof(
  { weight: 4, arbitrary: FastCheck.constantFrom(1, 3, 4, 6, 7, 8) },
  { weight: 1, arbitrary: FastCheck.nat(LIVE.length - 1) },
);

/** Where a grant is: now and then a deleted place. */
const anyPlace = FastCheck.oneof(
  { weight: 4, arbitrary: anyLivePlace },
  { weight: 1, arbitrary: FastCheck.nat(GONE_SCOPES.length - 1).map((at) => LIVE.length + at) },
);

const anyHeld: FastCheck.Arbitrary<Held> = FastCheck.record({
  place: anyPlace,
  role: FastCheck.nat(30),
});

/**
 * Each server's place in `LIVE`, after those of its organisation and its project. The node is
 * left to the rest: a role there is mostly a built-in one that holds all four.
 */
const PATHS: ReadonlyArray<ReadonlyArray<number>> = [
  [1, 3, 6],
  [1, 3, 7],
  [1, 4, 8],
  [2, 5, 9],
];

/** Memberships down one of `paths` to a server: a role, or none, on each place. */
const downOne = (paths: ReadonlyArray<ReadonlyArray<number>>) =>
  FastCheck.tuple(
    FastCheck.constantFrom(...paths),
    FastCheck.array(FastCheck.option(FastCheck.nat(30), { nil: undefined }), {
      minLength: 3,
      maxLength: 3,
    }),
  ).map(([path, roles]) =>
    Arr.filterMap(path, (place, at) => {
      const role = roles[at];
      return role === undefined ? Result.failVoid : Result.succeed({ place, role });
    }),
  );

/**
 * Someone's memberships: mostly down one path to a server, where roles meet, or anywhere at all.
 */
const anyMemberships: FastCheck.Arbitrary<ReadonlyArray<Held>> = FastCheck.oneof(
  { weight: 2, arbitrary: downOne(PATHS) },
  { weight: 1, arbitrary: FastCheck.array(anyHeld, { minLength: 1, maxLength: 4 }) },
);

/**
 * Fixed, so a counterexample replays: the run is asserted to reach a person losing it, also where
 * only recipes run, a token keeping it from several of its own rows and a token losing it, and
 * refusals to hand it out, or it would prove little.
 */
const SEED = 3;
const RUNS = 100;

/** What hands out a role, and what lets in as someone: the calls a role that holds it weighs on. */
const HANDS_OUT: ReadonlySet<Access.Action> = new Set([
  "role.update",
  "member.grant",
  "member.update",
  "invite.create",
  "token.mint",
  "token.update",
]);
const LETS_IN: ReadonlySet<Access.Action> = new Set(["person.view", "person.resetPassword"]);
const HANDING: ReadonlyArray<Access.Action> = [...HANDS_OUT, ...LETS_IN];

/** The part of the four `mask` picks: bit 1 sends, 2 writes files, 4 writes settings, 8 secrets. */
const partOf = (mask: number) => Arr.filter(FOUR, (_, index) => (mask & (1 << index)) !== 0);

/** What a role may hold beside its part of the four. */
const anyBeside = FastCheck.uniqueArray(FastCheck.constantFrom(...BESIDE), { maxLength: 3 });

const anyRole = FastCheck.record({
  org: FastCheck.constantFrom<Ids.OrgId | null>(ACME, ACME, ACME, VETTED, null),
  /** Deleted, now and then: a grant of it holds nothing. */
  deleted: FastCheck.oneof(
    { weight: 6, arbitrary: FastCheck.constant(false) },
    { weight: 1, arbitrary: FastCheck.constant(true) },
  ),
  // A part of the four, each as likely, seldom the whole: Owner and Host hold that.
  permissions: FastCheck.tuple(
    FastCheck.oneof(
      { weight: 7, arbitrary: FastCheck.nat(14) },
      { weight: 1, arbitrary: FastCheck.constant(15) },
    ).map(partOf),
    anyBeside,
  ).map(([part, beside]): ReadonlyArray<Permission> => [...part, ...beside]),
});

/**
 * Two roles of Vetted's that split the four between them, each also handing out and editing
 * roles, and one that holds the four whole, as an admin would give. With someone down Vetted's
 * path in every world, a person who held the split ones together where only recipes run, and is
 * refused handing out or editing the whole one, is drawn.
 */
const vettedRoles = FastCheck.tuple(FastCheck.integer({ min: 1, max: 14 }), anyBeside).map(
  ([mask, beside]): ReadonlyArray<
    typeof anyRole extends FastCheck.Arbitrary<infer R> ? R : never
  > => [
    {
      org: VETTED,
      deleted: false,
      permissions: [...partOf(mask), "members.manage", "roles.manage"],
    },
    {
      org: VETTED,
      deleted: false,
      permissions: [...partOf(15 - mask), "members.manage", "roles.manage"],
    },
    { org: VETTED, deleted: false, permissions: [...FOUR, ...beside] },
  ],
);

const anyRow = FastCheck.record({
  place: anyPlace,
  // Mostly one of the four, so a token's own rows meet them.
  permission: FastCheck.oneof(
    { weight: 3, arbitrary: FastCheck.constantFrom(...FOUR) },
    { weight: 1, arbitrary: FastCheck.constantFrom(...BESIDE) },
  ),
});

/**
 * Now and then revoked, expired, due to expire after the migration, or following its owner: only
 * a live token that does not is read for its own grants.
 */
const anyTokenStates = ["live", "revoked", "expired", "expiresLater", "followsOwner"] as const;
const anyTokenState = FastCheck.oneof(
  { weight: 4, arbitrary: FastCheck.constant(anyTokenStates[0]) },
  { weight: 1, arbitrary: FastCheck.constantFrom(...anyTokenStates.slice(1)) },
);

const anyToken = FastCheck.record({
  owner: FastCheck.nat(3),
  state: anyTokenState,
  roles: FastCheck.array(anyHeld, { maxLength: 2 }),
  rows: FastCheck.array(anyRow, { maxLength: 5 }),
});

/**
 * A token whose own rows hold the four on a place down one path, under a role it follows there
 * or above that holds them whole, Owner or Host: it keeps it through the role, and gets no row.
 */
const underWhole: typeof anyToken = FastCheck.tuple(
  FastCheck.nat(3),
  FastCheck.constantFrom(...PATHS),
  FastCheck.nat(2),
  FastCheck.nat(2),
  // As `roleOn` picks them: Owner, then Host.
  FastCheck.constantFrom(0, 4),
).map(([owner, path, one, other, role]) => ({
  owner,
  state: "live" as const,
  roles: [{ place: path[Math.min(one, other)] ?? 0, role }],
  rows: Arr.map(FOUR, (permission) => ({ place: path[Math.max(one, other)] ?? 0, permission })),
}));

/**
 * A token whose own rows hold the four on one place, in any state, so what each state does with
 * them shows on every seed.
 */
const wholeRows: typeof anyToken = FastCheck.tuple(
  FastCheck.nat(3),
  FastCheck.constantFrom(...anyTokenStates),
  anyLivePlace,
).map(([owner, state, place]) => ({
  owner,
  state,
  roles: [],
  rows: Arr.map(FOUR, (permission) => ({ place, permission })),
}));

/**
 * A token whose own rows hold a part of the four each, on places down one path: they meet on the
 * lowest, whatever the draw, and one row alone never holds them.
 */
const splitRows: typeof anyToken = FastCheck.tuple(
  FastCheck.nat(3),
  FastCheck.constantFrom(...PATHS),
  FastCheck.array(FastCheck.nat(2), { minLength: FOUR.length, maxLength: FOUR.length }),
).map(([owner, path, depths]) => ({
  owner,
  state: "live" as const,
  roles: [],
  rows: Arr.map(FOUR, (permission, at) => ({ place: path[depths[at] ?? 0] ?? 0, permission })),
}));

const anyWorld = FastCheck.record({
  roles: FastCheck.tuple(FastCheck.array(anyRole, { minLength: 3, maxLength: 7 }), vettedRoles).map(
    ([roles, vetted]) => [...roles, ...vetted],
  ),
  people: FastCheck.tuple(
    FastCheck.array(anyMemberships, { minLength: 1, maxLength: 3 }),
    downOne([PATHS[3] ?? []]),
  ).map(([people, vetted]) => [vetted, ...people]),
  /** Each person's account, by index: now and then disabled, who may be let back in, or gone. */
  states: FastCheck.array(
    FastCheck.oneof(
      { weight: 6, arbitrary: FastCheck.constant("active" as const) },
      { weight: 1, arbitrary: FastCheck.constant("disabled" as const) },
      { weight: 1, arbitrary: FastCheck.constant("deactivated" as const) },
    ),
    { minLength: 4, maxLength: 4 },
  ),
  tokens: FastCheck.array(
    FastCheck.oneof(
      { weight: 3, arbitrary: anyToken },
      { weight: 1, arbitrary: underWhole },
      { weight: 1, arbitrary: wholeRows },
      { weight: 1, arbitrary: splitRows },
    ),
    { maxLength: 3 },
  ),
  /**
   * Other calls to decide both ways, each by one of the people or tokens, and a few by the first
   * person, down Vetted's path, handing out a role there.
   */
  calls: FastCheck.tuple(
    FastCheck.array(
      FastCheck.record({
        by: FastCheck.nat(6),
        action: FastCheck.oneof(
          { weight: 1, arbitrary: FastCheck.constantFrom(...HANDING) },
          {
            weight: 1,
            arbitrary: FastCheck.constantFrom(
              ...Arr.filter(Access.Action.literals, (action) => action !== "console.exec"),
            ),
          },
        ),
        place: anyLivePlace,
        origin: anyLivePlace,
        mounters: FastCheck.subarray([onPaper, onLobby]),
        /** A role handed out on the call's own place, as granting and minting do. */
        handed: FastCheck.option(FastCheck.nat(30), { nil: undefined }),
        letIn: FastCheck.option(FastCheck.nat(3), { nil: undefined }),
      }),
      { maxLength: 150 },
    ),
    FastCheck.array(
      FastCheck.record({
        by: FastCheck.constant(0),
        action: FastCheck.constantFrom(...HANDS_OUT),
        place: FastCheck.constantFrom(2, 5, 9),
        origin: FastCheck.constantFrom(2, 5, 9),
        mounters: FastCheck.constant([]),
        // Even, so the role is one that holds the four whole where there is one.
        handed: FastCheck.nat(15).map((half) => half * 2),
        letIn: FastCheck.constant(undefined),
      }),
      { minLength: 2, maxLength: 6 },
    ),
  ).map(([any, vetted]) => [...any, ...vetted]),
});
type World = typeof anyWorld extends FastCheck.Arbitrary<infer W> ? W : never;

const pick = <A>(all: ReadonlyArray<A>, index: number): A | undefined =>
  all.length === 0 ? undefined : all[index % all.length];

const placeAt = (index: number): Place => pick(LIVE, index) ?? NODE;

/** The place at `index` among those that are, or after them, one of Gone's. */
const goneAt = (index: number) =>
  index < LIVE.length ? undefined : GONE_SCOPES[(index - LIVE.length) % GONE_SCOPES.length];

/**
 * A role a grant on `place` may hold, as the API offers them: one of its home's own three times in
 * four, where it has one, since those split the four; a built-in one otherwise.
 */
const roleOn = (world: World, place: Place, index: number) => {
  const own = Arr.filterMap(world.roles, (role, at) =>
    (place.kind === "node" ? role.org === null : role.org === place.org)
      ? Result.succeed(id("rol", 500 + at))
      : Result.failVoid,
  );
  // Maintainer comes with migration 31, after the one under test.
  const builtIn = Arr.filterMap(
    place.kind === "node" ? BuiltInRoles.ALL_ROLES : BuiltInRoles.TENANT_ROLES,
    (role) =>
      role.id === BuiltInRoles.MAINTAINER_ROLE_ID ? Result.failVoid : Result.succeed(role.id),
  );
  return index % 4 === 0 || own.length === 0
    ? pick(builtIn, Math.floor(index / 4))
    : pick(own, index);
};

/** Each grant once per place: a person holds one role there, and a token one role. */
const resolved = (world: World, held: ReadonlyArray<Held>) => {
  const byScope = new Map<string, string>();
  for (const each of held) {
    const gone = goneAt(each.place);
    const place = placeAt(each.place);
    // On a deleted place, Acme's roles: Gone's own would split the four as often.
    const role = roleOn(world, gone === undefined ? place : inAcme, each.role);
    const scope = gone ?? S(place);
    if (role !== undefined && !byScope.has(scope)) byScope.set(scope, role);
  }
  return Arr.map([...byScope], ([scope, role]) => [role, scope] as const);
};

/**
 * The role a call hands out on `place`: every other time one of the world's own that held all
 * three, where there is one, since that is what holds it now; any usable role otherwise.
 */
const handedOn = (world: World, place: Place, index: number) => {
  const whole = Arr.filterMap(world.roles, (role, at) =>
    place.kind !== "node" &&
    role.org === place.org &&
    Arr.every(FOUR, (one) => role.permissions.includes(one))
      ? Result.succeed(id("rol", 500 + at))
      : Result.failVoid,
  );
  const role = index % 2 === 0 ? pick(whole, index) : undefined;
  return role === undefined
    ? resolved(world, [{ place: LIVE.indexOf(place), role: index }])
    : [[role, S(place)] as const];
};

const seedWorld = (world: World) => (db: NodeSqlite.DatabaseSync) => {
  for (const [index, role] of world.roles.entries()) {
    // What only the node holds is stored on no organisation's role.
    const held = Arr.filter(
      role.permissions,
      (each) => role.org === null || !Permissions.NODE_ONLY.has(each),
    );
    seedRole(db, id("rol", 500 + index), role.org, held, role.deleted);
  }
  for (const [index, held] of world.people.entries()) {
    seedPerson(db, person(index + 1), `p${index + 1}`, world.states[index]);
    seedMemberships(db, person(index + 1), resolved(world, held));
  }
  for (const [index, each] of world.tokens.entries()) {
    seedToken(db, {
      token: token(index + 1),
      owner: person((each.owner % world.people.length) + 1),
      revoked: each.state === "revoked",
      expiresAt: each.state === "expired" ? 500 : each.state === "expiresLater" ? LATER : undefined,
      followsOwner: each.state === "followsOwner",
      roles: resolved(world, each.roles),
      rows: Arr.dedupeWith(
        Arr.filterMap(each.rows, (row): Result.Result<readonly [Permission, string], void> => {
          const place = placeAt(row.place);
          const scope = goneAt(row.place) ?? S(place);
          return scope !== "node" && Permissions.NODE_ONLY.has(row.permission)
            ? Result.failVoid
            : Result.succeed([row.permission, scope]);
        }),
        (a, b) => a[0] === b[0] && a[1] === b[1],
      ),
    });
  }
};

/** What the run reaches when a token whose own grants are never read had rows that met the four. */
const IDLE: Readonly<Record<World["tokens"][number]["state"], string>> = {
  live: "a token of someone gone had rows that met them",
  revoked: "a revoked token had rows that met them",
  expired: "an expired token had rows that met them",
  expiresLater: "a token expiring later had rows that met them, and kept it",
  followsOwner: "a token that follows its owner had rows that met them",
};

/** One random world, migrated and read back both ways. */
interface Case {
  readonly at: string;
  readonly file: string;
  readonly world: World;
  readonly people: ReadonlyArray<string>;
  readonly tokens: ReadonlyArray<string>;
  readonly before: Read;
  readonly after: Read;
  readonly lost: ReadonlySet<string>;
}

const placeOfScope = (scope: string | undefined) =>
  Arr.findFirst(LIVE, (live) => S(live) === scope);

/** Whether the node's history names `who` on `place` or above it. */
const listed = (cell: Case, who: string, place: Place) =>
  Arr.some([...cell.lost], (each) => {
    const [holder, scope] = each.split("@");
    const where = placeOfScope(scope);
    return holder === who && where._tag === "Some" && covers(where.value, place);
  });

const ownerOf = (cell: Case, index: number) =>
  person(((cell.world.tokens[index]?.owner ?? 0) % cell.people.length) + 1);

/**
 * A person, or a token by its own grants, gains it nowhere, holds the same of everything else, and
 * loses it only where listed.
 */
const checkHolderOn = (
  cell: Case,
  who: string,
  was: PermissionRules.Holder,
  now: PermissionRules.Holder,
  place: Place,
) => {
  const execNow = PermissionRules.holds(now, EXEC, place);
  const lostHere = holdsFour(was, place) && !execNow;
  assert.isFalse(execNow && !holdsFour(was, place), `${cell.at}: ${who} gained it on ${S(place)}`);
  // Lost only where listed; under a listed place, kept only through a grant that holds it whole.
  assert.strictEqual(
    lostHere || (listed(cell, who, place) && execNow),
    listed(cell, who, place),
    `${cell.at}: ${who} on ${S(place)}`,
  );
  for (const permission of Permissions.PERMISSION_IDS) {
    if (permission === EXEC) continue;
    assert.strictEqual(
      PermissionRules.holds(now, permission, place),
      PermissionRules.holds(was, permission, place),
      `${cell.at}: ${who} ${permission} on ${S(place)}`,
    );
  }
};

/** Each place the history lists for `who` is one they lost, and none above it was lost. */
const checkListed = (
  cell: Case,
  who: string,
  was: PermissionRules.Holder,
  now: PermissionRules.Holder,
) => {
  const lostAt = (place: Place) =>
    holdsFour(was, place) && !PermissionRules.holds(now, EXEC, place);
  for (const each of cell.lost) {
    const [holder, scope] = each.split("@");
    const place = placeOfScope(scope);
    if (holder !== who) continue;
    assert.isTrue(place._tag === "Some" && lostAt(place.value), `${cell.at}: ${each}`);
    const above = Arr.filter(
      LIVE,
      (each) => place._tag === "Some" && S(each) !== scope && covers(each, place.value),
    );
    assert.isFalse(Arr.some(above, lostAt), `${cell.at}: ${each} is the highest`);
  }
};

const checkPerson = (cell: Case, who: string) => {
  const was = cell.before.people.get(who) ?? { grants: [] };
  const now = cell.after.people.get(who) ?? { grants: [] };
  for (const place of LIVE) checkHolderOn(cell, who, was, now, place);
  checkListed(cell, who, was, now);
  for (const place of SERVERS) {
    const ran = ranBefore({ kind: "person", holder: was }, place);
    const runs = runsNow({ kind: "person", holder: now }, place);
    assert.isTrue(!runs || ran, `${cell.at}: ${who} gained on ${S(place)}`);
    assert.isTrue(!ran || runs || listed(cell, who, place), `${cell.at}: ${who} on ${S(place)}`);
  }
};

/** Grants on places that are, as the loader reads them: each place's permissions, closed. */
const holderOf = (held: ReadonlyArray<readonly [string, Iterable<string>]>) => {
  const byScope = new Map<string, Array<string>>();
  for (const [scope, permissions] of held) {
    byScope.set(scope, [...(byScope.get(scope) ?? []), ...permissions]);
  }
  const holder: PermissionRules.Holder = {
    grants: Arr.filterMap([...byScope], ([scope, permissions]) => {
      const place = placeOfScope(scope);
      return place._tag === "None"
        ? Result.failVoid
        : Result.succeed({
            place: place.value,
            permissions: Permissions.closed(Arr.filter(permissions, Permissions.isPermissionId)),
          });
    }),
  };
  return holder;
};

/**
 * A token's own rows before migrating, the roles it follows as they hold after, and where the
 * migration added a row.
 */
const tokenGrantsOf = (cell: Case, each: string) => {
  const rows = Arr.map(
    rowsOf(
      cell.file,
      `SELECT scope, coalesce(role_id, '') AS role, coalesce(permission, '') AS permission,
          created_at = ${MIGRATED_AT} AS added
        FROM token_grant WHERE token_id = '${each}'`,
    ),
    (row) => ({
      scope: String(row["scope"]),
      role: String(row["role"]),
      permission: String(row["permission"]),
      added: row["added"] === 1,
    }),
  );
  const own = Arr.filter(rows, (row) => row.permission !== "");
  const added = Arr.filter(own, (row) => row.added);
  return {
    rows: holderOf(
      Arr.map(
        Arr.filter(own, (row) => !row.added),
        (row) => [row.scope, [row.permission]] as const,
      ),
    ),
    followed: holderOf(
      Arr.map(rows, (row) => [row.scope, cell.after.roles.get(row.role) ?? []] as const),
    ),
    added: Arr.map(added, (row) => row.scope),
  };
};

/**
 * A token's row is added only on the highest places where its own rows brought the four
 * together and no role it follows holds it, and on each of them: a role's permissions never pass
 * into a row.
 */
const checkTokenRows = (cell: Case, each: string, now: PermissionRules.Holder) => {
  const { rows, followed, added } = tokenGrantsOf(cell, each);
  for (const scope of added) {
    const place = placeOfScope(scope);
    assert.isTrue(place._tag === "Some", `${cell.at}: ${each} got a row on ${scope}`);
    if (place._tag === "None") continue;
    assert.isTrue(holdsFour(rows, place.value), `${cell.at}: ${each}'s own rows on ${scope}`);
    assert.isFalse(PermissionRules.holds(followed, EXEC, place.value), `${cell.at}: ${each} role`);
    const above = Arr.filter(LIVE, (live) => S(live) !== scope && covers(live, place.value));
    assert.isFalse(
      Arr.some(above, (live) => holdsFour(rows, live)),
      `${cell.at}: ${each} got a row under one it needed on ${scope}`,
    );
  }
  for (const place of LIVE) {
    assert.isTrue(
      !holdsFour(rows, place) || PermissionRules.holds(now, EXEC, place),
      `${cell.at}: ${each} keeps it on ${S(place)}, where its own rows held the four`,
    );
  }
  return { rows, followed };
};

/**
 * A token whose own grants are never read, as it acts no more or holds what its owner holds, gets
 * no row and is not listed. One that follows its owner runs a command only where it did, and loses
 * it only where its owner is listed.
 */
const checkIdleToken = (cell: Case, index: number, reached: Set<string>) => {
  const each = cell.tokens[index] ?? "";
  const was = cell.before.tokens.get(each);
  const now = cell.after.tokens.get(each);
  const state = cell.world.tokens[index]?.state ?? "live";
  const { rows, added } = tokenGrantsOf(cell, each);
  assert.isFalse(
    Arr.some([...cell.lost], (lost) => lost.startsWith(`${each}@`)),
    `${cell.at}: ${each}, ${state}, is listed`,
  );
  assert.deepStrictEqual(added, [], `${cell.at}: ${each}, ${state}, got a row`);
  const read = was?.kind === "token" && now?.kind === "token";
  // One that follows someone gone is of someone gone, not one that follows its owner.
  if (Arr.some(LIVE, (place) => holdsFour(rows, place))) {
    reached.add(IDLE[read || state !== "followsOwner" ? state : "live"]);
  }
  if (!read) return;
  const owner = ownerOf(cell, index);
  for (const place of SERVERS) {
    const ran = ranBefore(was, place);
    assert.isTrue(!runsNow(now, place) || ran, `${cell.at}: ${each} gained on ${S(place)}`);
    assert.isTrue(!ran || runsNow(now, place) || listed(cell, owner, place), `${cell.at}: ${each}`);
  }
};

/**
 * A token holds it where its own rows held the four or a role it follows holds it whole, loses
 * it only where listed, and runs a command wherever it did, unless it or its owner is listed there.
 */
const checkToken = (cell: Case, index: number, reached: Set<string>) => {
  const each = cell.tokens[index] ?? "";
  const was = cell.before.tokens.get(each);
  const now = cell.after.tokens.get(each);
  const state = cell.world.tokens[index]?.state ?? "live";
  const owner = ownerOf(cell, index);
  if (was?.kind !== "token" || now?.kind !== "token" || state === "followsOwner") {
    checkIdleToken(cell, index, reached);
    return;
  }
  for (const place of LIVE) checkHolderOn(cell, each, was.own, now.own, place);
  checkListed(cell, each, was.own, now.own);
  const { rows, followed } = checkTokenRows(cell, each, now.own);
  const whole = (place: Place) => (grant: PermissionRules.Grant) =>
    covers(grant.place, place) && Arr.every(FOUR, (one) => grant.permissions.has(one));
  for (const place of LIVE) {
    if (holdsFour(rows, place) && !Arr.some(rows.grants, whole(place))) {
      reached.add("a token kept it from several of its own rows");
    }
  }
  if (
    Arr.some(
      LIVE,
      (place) => holdsFour(rows, place) && PermissionRules.holds(followed, EXEC, place),
    )
  ) {
    reached.add("a token's own rows held the four under a role it follows that holds it");
  }
  if (Arr.some([...cell.lost], (lost) => lost.startsWith(`${each}@`))) {
    reached.add("a token lost it");
  }
  if (state === "expiresLater" && Arr.some(LIVE, (place) => holdsFour(rows, place))) {
    reached.add(IDLE[state]);
  }
  for (const place of SERVERS) {
    const ran = ranBefore(was, place);
    const runs = runsNow(now, place);
    assert.isTrue(!runs || ran, `${cell.at}: ${each} gained on ${S(place)}`);
    assert.isTrue(
      !ran || runs || listed(cell, owner, place) || listed(cell, each, place),
      `${cell.at}: ${each} lost on ${S(place)} only where it or its owner is listed`,
    );
  }
};

interface Actor {
  /** The person who answers for it: themselves, or a token's owner. */
  readonly who: string;
  readonly key: string;
  readonly token: boolean;
}

const actorsOf = (cell: Case): ReadonlyArray<Actor> => [
  ...cell.people.map((who) => ({ who, key: who, token: false })),
  ...cell.tokens.map((each, index) => ({ who: ownerOf(cell, index), key: each, token: true })),
];

const subjectOf = (read: Read, actor: Actor): PermissionRules.Subject | undefined =>
  actor.token
    ? read.tokens.get(actor.key)
    : { kind: "person", holder: read.people.get(actor.key) ?? { grants: [] } };

type Call = World["calls"][number];

/** A call as the loader resolves it, from what `read` holds. */
const factsOf = (cell: Case, actor: Actor, call: Call) => {
  // Half the time where the actor holds a role, so a call meets what they lost.
  const own = actor.token ? [] : (cell.world.people[cell.people.indexOf(actor.who)] ?? []);
  const near = call.place % 2 === 0 ? pick(own, call.place) : undefined;
  const place = placeAt(near?.place ?? call.place);
  // A role handed out by what hands one out, a person let in as by what lets in, and a
  // membership's old place by what moves one.
  const handed =
    call.handed === undefined || !HANDS_OUT.has(call.action)
      ? []
      : handedOn(cell.world, place, call.handed);
  const letIn =
    call.letIn === undefined || !LETS_IN.has(call.action)
      ? undefined
      : pick(cell.people, call.letIn);
  const facts = (read: Read): PermissionRules.Facts => ({
    place,
    origin: call.action === "member.update" ? placeAt(call.origin) : undefined,
    mounters: call.mounters,
    recipesOnly: recipesOnly(place),
    handed: Arr.filterMap(handed, ([role, scope]) => {
      const permissions = read.roles.get(role);
      const where = placeOfScope(scope);
      return permissions === undefined || where._tag === "None"
        ? Result.failVoid
        : Result.succeed({ place: where.value, permissions });
    }),
    letIn: letIn === undefined ? [] : (read.people.get(letIn)?.grants ?? []),
  });
  return { place, plain: handed.length === 0 && letIn === undefined, facts };
};

const spelled = (missing: ReadonlyArray<Access.MissingRight>) =>
  missing
    .map((right) =>
      right.kind === "permission" ? `${right.permission}@${right.scope}` : right.kind,
    )
    .join(" ");

/**
 * Any other call decides as it did. Only handing out a role that holds it now, or letting in as
 * someone who holds it, is refused where the actor lost it, and names it alone.
 */
const checkCall = (cell: Case, call: Call, reached: Set<string>) => {
  const actor = pick(actorsOf(cell), call.by);
  const was = actor === undefined ? undefined : subjectOf(cell.before, actor);
  const now = actor === undefined ? undefined : subjectOf(cell.after, actor);
  if (actor === undefined || was === undefined || now === undefined) return;
  const { place, plain, facts } = factsOf(cell, actor, call);
  const decidedWas = PermissionRules.decide(was, call.action, facts(cell.before));
  const decidedNow = PermissionRules.decide(now, call.action, facts(cell.after));
  const what = `${cell.at}: ${call.action} on ${S(place)}`;
  if (decidedWas.status === decidedNow.status) {
    if (plain) assert.deepStrictEqual(decidedNow, decidedWas, what);
    return;
  }
  assert.strictEqual(decidedWas.status, "allow", `${what}: gained`);
  reached.add("someone who lost it could not hand it out");
  if (call.action === "role.update") reached.add("someone who lost it could not edit a role");
  if (recipesOnly(place)) reached.add("someone who lost it where only recipes run could not");
  const lostThere = (right: Access.MissingRight) =>
    right.kind === "permission" &&
    right.permission === EXEC &&
    Arr.some(
      LIVE,
      (live) =>
        S(live) === right.scope && (listed(cell, actor.who, live) || listed(cell, actor.key, live)),
    );
  assert.isTrue(
    decidedNow.missing.length > 0 && Arr.every(decidedNow.missing, lostThere),
    `${what}: lost ${spelled(decidedNow.missing)}`,
  );
};

/** Migrates one random world, and checks all of it. */
const checkWorld = Effect.fn("checkWorld")(function* (
  world: World,
  run: number,
  reached: Set<string>,
) {
  const people = world.people.map((_, index) => person(index + 1));
  const tokens = world.tokens.map((_, index) => token(index + 1));
  const { file, before, after, lost } = yield* migrated(seedWorld(world), people, tokens);
  const cell: Case = { at: `run ${run}`, file, world, people, tokens, before, after, lost };
  if (lost.size > 0) reached.add("a person lost it");
  const whereOnlyRecipes = Arr.some([...lost], (each) => {
    const place = placeOfScope(each.split("@")[1]);
    return place._tag === "Some" && recipesOnly(place.value);
  });
  if (whereOnlyRecipes) reached.add("a person lost it where only recipes run");
  const disabledLost = Arr.some(
    people,
    (who, at) =>
      world.states[at] === "disabled" && Arr.some([...lost], (each) => each.startsWith(`${who}@`)),
  );
  if (disabledLost) reached.add("a disabled person lost it");
  for (const who of people) checkPerson(cell, who);
  for (const index of tokens.keys()) checkToken(cell, index, reached);
  for (const call of world.calls) checkCall(cell, call, reached);
});

layer(TestStore.platform, { buildPerTest: true })("access/ExecMigration", (it) => {
  /**
   * Over random roles, memberships and token grants: whoever runs a command after ran it before,
   * and a person or token loses it exactly where the node's history says. A token's row is added
   * only where its own rows held the four. Every other call decides as it did, but for handing
   * out a role that holds it, which those listed can no longer do where they lost it.
   */
  it.effect(
    "takes it only from the people and tokens it lists, where it lists, and changes nothing else",
    () =>
      Effect.gen(function* () {
        const reached = new Set<string>();
        const worlds = FastCheck.sample(anyWorld, { numRuns: RUNS, seed: SEED });
        for (const [run, world] of worlds.entries()) yield* checkWorld(world, run, reached);
        assert.deepStrictEqual([...reached].toSorted(), [
          "a disabled person lost it",
          "a person lost it",
          "a person lost it where only recipes run",
          "a revoked token had rows that met them",
          "a token expiring later had rows that met them, and kept it",
          "a token kept it from several of its own rows",
          "a token lost it",
          "a token of someone gone had rows that met them",
          "a token that follows its owner had rows that met them",
          "a token's own rows held the four under a role it follows that holds it",
          "an expired token had rows that met them",
          "someone who lost it could not edit a role",
          "someone who lost it could not hand it out",
          "someone who lost it where only recipes run could not",
        ]);
      }),
  );
});
