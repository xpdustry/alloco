/**
 * Databases for migration 30's tests: built through migration 29 with Acme, Vetted and Gone's
 * places, filled with roles, people and tokens, migrated, and read back through the loader both
 * ways. The old rule and the new decide each side.
 */
import * as NodeSqlite from "node:sqlite";

import { Ids } from "@alloco/contract";
import { Permissions } from "@alloco/contract/pure";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import * as Rows from "#store/Rows.ts";
import * as TestStore from "#store/TestStore.ts";

import * as PermissionRules from "./PermissionRules.ts";
import { NODE, type Place, scopeOf } from "./Places.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";

export type Permission = Permissions.PermissionId;

export const FOUR = ["console.send", "files.write", "settings.write", "secrets.manage"] as const;
export const EXEC: Permission = "console.exec";

export const id = (kind: string, index: number) => `${kind}_${String(index).padStart(26, "0")}`;

export const ACME = Ids.OrgId.make(id("org", 1));
/** Only runs recipes: nobody ran a command here before, or does now. */
export const VETTED = Ids.OrgId.make(id("org", 2));
export const GONE = id("org", 3);

export const inAcme: Place = { kind: "org", org: ACME };
export const inGames: Place = {
  kind: "project",
  org: ACME,
  project: Ids.ProjectId.make(id("prj", 1)),
};
export const inWeb: Place = {
  kind: "project",
  org: ACME,
  project: Ids.ProjectId.make(id("prj", 2)),
};
export const onPaper: Place = { ...inGames, kind: "unit", unit: Ids.UnitId.make(id("unt", 1)) };
export const onLobby: Place = { ...inGames, kind: "unit", unit: Ids.UnitId.make(id("unt", 2)) };
export const onSite: Place = { ...inWeb, kind: "unit", unit: Ids.UnitId.make(id("unt", 3)) };
export const inVetted: Place = { kind: "org", org: VETTED };
const inFar: Place = { kind: "project", org: VETTED, project: Ids.ProjectId.make(id("prj", 3)) };
export const onFarm: Place = { ...inFar, kind: "unit", unit: Ids.UnitId.make(id("unt", 4)) };

/** Every place that is, highest first. */
export const LIVE: ReadonlyArray<Place> = [
  NODE,
  inAcme,
  inVetted,
  inGames,
  inWeb,
  inFar,
  onPaper,
  onLobby,
  onSite,
  onFarm,
];
export const SERVERS = Arr.filter(LIVE, (place) => place.kind === "unit");

/** In a deleted organisation: a grant here holds nothing. */
export const IN_GONE = `org:${GONE}`;
export const ON_GHOST = `unit:${id("unt", 5)}`;
/** A project deleted from Acme, and a server deleted from games: grants here hold nothing either. */
export const IN_ATTIC = `project:${id("prj", 5)}`;
export const ON_OLD = `unit:${id("unt", 6)}`;

export const recipesOnly = (place: Place) => place.kind !== "node" && place.org === VETTED;

export const MIGRATED_AT = 1_000_000;
export const LATER = 4_102_444_800_000;

const withFile = <A>(file: string, use: (db: NodeSqlite.DatabaseSync) => A) => {
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    return use(db);
  } finally {
    db.close();
  }
};

export const rowsOf = (file: string, query: string) =>
  withFile(file, (db) =>
    db
      .prepare(query)
      .all()
      .map((row) => ({ ...row })),
  );

/**
 * Acme with two projects and three servers, Vetted with one, and Gone, deleted with all it held.
 * Acme lost a project, and games a server.
 */
const seedPlaces = (db: NodeSqlite.DatabaseSync) => {
  db.exec(`INSERT INTO organisation (id, name, budget_cpu_millis, budget_memory_bytes,
      budget_disk_bytes, created_at, updated_at, recipes_only, deleted_at) VALUES
    ('${ACME}', 'acme', 1000, 1048576, NULL, 1, 1, 0, NULL),
    ('${VETTED}', 'vetted', 1000, 1048576, NULL, 1, 1, 1, NULL),
    ('${GONE}', 'gone', 1000, 1048576, NULL, 1, 1, 0, 3)`);
  db.exec(`INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at,
      deleted_at) VALUES
    ('${id("prj", 1)}', '${ACME}', 'games', '10.200.1.0/24', 1, 1, NULL),
    ('${id("prj", 2)}', '${ACME}', 'web', '10.200.2.0/24', 1, 1, NULL),
    ('${id("prj", 3)}', '${VETTED}', 'far', '10.200.3.0/24', 1, 1, NULL),
    ('${id("prj", 4)}', '${GONE}', 'lost', '10.200.4.0/24', 1, 1, 3),
    ('${id("prj", 5)}', '${ACME}', 'attic', '10.200.5.0/24', 1, 1, 3)`);
  const unit = db.prepare(`INSERT INTO unit (id, project_id, name, kind, bridge_ip, limits_json,
      wanted_state, created_at, updated_at, deleted_at)
    VALUES (?, ?, ?, 'app', ?, '{}', 'stopped', 1, 1, ?)`);
  unit.run(id("unt", 1), id("prj", 1), "paper", "10.200.1.2", null);
  unit.run(id("unt", 2), id("prj", 1), "lobby", "10.200.1.3", null);
  unit.run(id("unt", 3), id("prj", 2), "site", "10.200.2.2", null);
  unit.run(id("unt", 4), id("prj", 3), "farm", "10.200.3.2", null);
  unit.run(id("unt", 5), id("prj", 4), "ghost", "10.200.4.2", 3);
  unit.run(id("unt", 6), id("prj", 1), "old", "10.200.1.4", 3);
};

export const seedRole = (
  db: NodeSqlite.DatabaseSync,
  role: string,
  org: string | null,
  permissions: ReadonlyArray<Permission>,
  deleted = false,
) =>
  db
    .prepare(
      `INSERT INTO role (id, organisation_id, name, permissions_json, created_at, updated_at,
        deleted_at) VALUES (?, ?, ?, ?, 2, 2, ?)`,
    )
    .run(
      role,
      org,
      `role ${role.slice(-3)}`,
      `[${Permissions.sorted(Permissions.closed(permissions))
        .map((each) => `"${each}"`)
        .join(",")}]`,
      deleted ? 3 : null,
    );

export const seedPerson = (
  db: NodeSqlite.DatabaseSync,
  person: string,
  username: string,
  state: "active" | "disabled" | "deactivated" = "active",
) =>
  db
    .prepare(
      `INSERT INTO person (id, username, password_hash, created_at, updated_at, disabled_at,
        deactivated_at) VALUES (?, ?, 'hash', 1, 1, ?, ?)`,
    )
    .run(person, username, state === "disabled" ? 2 : null, state === "deactivated" ? 2 : null);

export const seedMemberships = (
  db: NodeSqlite.DatabaseSync,
  person: string,
  held: ReadonlyArray<readonly [string, string]>,
) => {
  const membership = db.prepare(
    `INSERT INTO membership (id, person_id, role_id, scope, created_at)
      VALUES ('mem_' || printf('%026d', (SELECT count(*) + 1 FROM membership)), ?, ?, ?, 3)`,
  );
  for (const [role, scope] of held) membership.run(person, role, scope);
};

export interface TokenSeed {
  readonly token: string;
  readonly owner: string;
  readonly roles?: ReadonlyArray<readonly [string, string]>;
  readonly rows?: ReadonlyArray<readonly [Permission, string]>;
  readonly revoked?: boolean;
  readonly expiresAt?: number | undefined;
  /** Holds what its owner holds, whatever its own grants say. */
  readonly followsOwner?: boolean;
}

export const seedToken = (db: NodeSqlite.DatabaseSync, seed: TokenSeed) => {
  db.prepare(
    `INSERT INTO token (id, person_id, name, secret_hash, created_at, expires_at, revoked_at,
        follows_owner) VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
  ).run(
    seed.token,
    seed.owner,
    `ci ${seed.token.slice(-2)}`,
    `hash ${seed.token}`,
    seed.expiresAt ?? null,
    seed.revoked === true ? 2 : null,
    seed.followsOwner === true ? 1 : 0,
  );
  const grant = db.prepare(
    `INSERT INTO token_grant (token_id, scope, role_id, permission, created_at)
      VALUES (?, ?, ?, ?, 4)`,
  );
  for (const [role, scope] of seed.roles ?? []) grant.run(seed.token, scope, role, null);
  for (const [permission, scope] of seed.rows ?? []) grant.run(seed.token, scope, null, permission);
};

/** The node's history entry the migration filed, if it filed one, read through SQLite's JSON. */
export const filedIn = (file: string) => {
  const rows = rowsOf(
    file,
    `SELECT actor, organisation_id, (SELECT count(*) FROM json_each(detail_json)) AS keys,
        detail_json ->> 'count' AS count, detail_json ->> 'people' AS people,
        detail_json ->> 'tokenCount' AS tokenCount, detail_json ->> 'tokens' AS tokens,
        detail_json ->> 'lost' AS lost
      FROM history_entry WHERE verb = 'access.exec.lost'`,
  );
  assert.isAtMost(rows.length, 1, "filed once");
  const [row] = rows;
  if (row === undefined) return undefined;
  assert.strictEqual(row["actor"], "system");
  assert.isNull(row["organisation_id"], "on the node");
  assert.strictEqual(row["keys"], 5, "and nothing else");
  return {
    count: String(row["count"]),
    people: String(row["people"]),
    tokenCount: String(row["tokenCount"]),
    tokens: String(row["tokens"]),
    lost: String(row["lost"]),
  };
};

/** Who the entry says lost it, and where: `person@scope` or `token@scope`. */
const lostIn = (file: string): ReadonlySet<string> =>
  new Set((filedIn(file)?.lost ?? "").split(" ").filter((each) => each !== ""));

export const S = (place: Place) => scopeOf(place);

export const holdsFour = (holder: PermissionRules.Holder, place: Place) =>
  Arr.every(FOUR, (permission) => PermissionRules.holds(holder, permission, place));

/** The rule before migration 30: the four, from any grants together. */
export const ranBefore = (subject: PermissionRules.Subject, place: Place) => {
  if (recipesOnly(place)) return false;
  return subject.kind === "person"
    ? holdsFour(subject.holder, place)
    : holdsFour(subject.own, place) && holdsFour(subject.owner, place);
};

export const runsNow = (subject: PermissionRules.Subject, place: Place) =>
  PermissionRules.decide(subject, "console.exec", { place, recipesOnly: recipesOnly(place) })
    .status === "allow";

export interface Read {
  readonly people: ReadonlyMap<string, PermissionRules.Holder>;
  readonly tokens: ReadonlyMap<string, PermissionRules.Subject>;
  readonly roles: ReadonlyMap<string, ReadonlySet<Permission>>;
}

const RoleRow = Schema.Struct({ id: Schema.String, ...PrincipalLoader.PERMISSION_COLUMNS });

/**
 * What each person, live token and role holds, read by the loader as a request would. A disabled
 * person may be let back in, and is listed: they are read from a copy where nobody is disabled,
 * as are their tokens. A token whose owner is gone is not read.
 */
const readAll = (
  file: string,
  as: "before" | "after",
  people: ReadonlyArray<string>,
  tokens: ReadonlyArray<string>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const copy = `${file}.${as}`;
      withFile(file, (db) => db.exec(`VACUUM INTO '${copy}'`));
      withFile(copy, (db) => db.exec("UPDATE person SET disabled_at = NULL"));
      const sql = yield* SqliteClient.make({ filename: copy });
      return yield* Effect.gen(function* () {
        const holders = new Map<string, PermissionRules.Holder>();
        for (const person of people) {
          const holder = yield* PrincipalLoader.loadPerson(Ids.PersonId.make(person));
          if (holder !== undefined) holders.set(person, holder);
        }
        const subjects = new Map<string, PermissionRules.Subject>();
        for (const token of tokens) {
          const loaded = yield* PrincipalLoader.loadSubject(
            { kind: "token", id: Ids.TokenId.make(token) },
            MIGRATED_AT,
          ).pipe(Effect.catchTags({ Unauthenticated: () => Effect.undefined }));
          if (loaded !== undefined) subjects.set(token, loaded.subject);
        }
        const rows =
          yield* sql`SELECT id, permissions_json FROM role WHERE deleted_at IS NULL`.pipe(
            Rows.all(RoleRow),
          );
        const roles = new Map(
          Arr.map(rows, (row) => [row.id, PrincipalLoader.permissionsOf(row)] as const),
        );
        const read: Read = { people: holders, tokens: subjects, roles };
        return read;
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    }),
  ).pipe(Effect.orDie);

/** Builds a database through migration 29, fills it, and migrates it to 30 at `MIGRATED_AT`. */
export const migrated = Effect.fn("migrated")(function* (
  seed: (db: NodeSqlite.DatabaseSync) => void,
  people: ReadonlyArray<string> = [],
  tokens: ReadonlyArray<string> = [],
) {
  const directory = yield* TestStore.dataDir;
  const file = TestStore.databaseFile(directory);
  yield* TestStore.builtThrough(directory, 29);
  withFile(file, (db) => {
    seedPlaces(db);
    seed(db);
  });
  const before = yield* readAll(file, "before", people, tokens);
  yield* TestClock.setTime(MIGRATED_AT);
  yield* TestStore.migrateThrough(directory, 30);
  const after = yield* readAll(file, "after", people, tokens);
  return { file, before, after, lost: lostIn(file) };
});

export const person = (index: number) => id("per", index);
export const token = (index: number) => id("tok", index);
