/**
 * Migrations 28 and 29 against the levels they replace: each token level grant and each role turns
 * into the permissions its levels came to. The levels are gone from everything else: what they
 * were lives here, frozen, as the oracle both are checked against. Each runs through 29 alone:
 * `console.exec` and `servers.resize` were no level: migrations 30 and 33 made them later.
 */
import * as NodeSqlite from "node:sqlite";

import { BuiltInRoles, Permissions } from "@alloco/contract/pure";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as TestStore from "#store/TestStore.ts";

/** The built-in roles migration 30 leaves: Maintainer comes with migration 31. */
const SEEDED_BY_30 = BuiltInRoles.ALL_ROLES.filter(
  (role) => role.id !== BuiltInRoles.MAINTAINER_ROLE_ID,
);

/** What a level could come to: every permission but those later migrations made. */
type Later = "console.exec" | "servers.resize";
type Permission = Exclude<Permissions.PermissionId, Later>;

const isLevelled = (id: Permissions.PermissionId): id is Permission =>
  id !== "console.exec" && id !== "servers.resize";

const LEVELLED: ReadonlyArray<Permission> = Arr.filter(Permissions.PERMISSION_IDS, isLevelled);

const CATEGORIES = ["console", "power", "data", "config", "network", "access", "node"] as const;
type Category = (typeof CATEGORIES)[number];
const LEVELS = ["none", "read", "write", "full"] as const;
type Level = (typeof LEVELS)[number];
type Levels = { readonly [C in Category]: Level };

const NO_LEVELS: Levels = {
  console: "none",
  power: "none",
  data: "none",
  config: "none",
  network: "none",
  access: "none",
  node: "none",
};

/** The lowest and highest level each category had: a role was read at the nearest of them. */
const BOUNDS: { readonly [C in Category]: readonly [Level, Level] } = {
  console: ["none", "write"],
  power: ["read", "write"],
  data: ["none", "full"],
  config: ["none", "full"],
  network: ["read", "write"],
  access: ["none", "full"],
  node: ["none", "full"],
};

const rank = (level: Level) => LEVELS.indexOf(level);

const clamp = (category: Category, level: Level): Level => {
  const [floor, cap] = BOUNDS[category];
  if (rank(level) < rank(floor)) return floor;
  return rank(level) > rank(cap) ? cap : level;
};

/** The level each permission was: a role at that level or above in the category held it. */
const WAS: { readonly [P in Permission]: readonly [Category, Exclude<Level, "none">] } = {
  "console.read": ["console", "read"],
  "console.send": ["console", "write"],
  // Power read or Network read, whichever a token held: the one floor there is.
  "status.read": ["power", "read"],
  "power.control": ["power", "write"],
  "power.update": ["power", "write"],
  "files.read": ["data", "read"],
  "files.write": ["data", "write"],
  "backups.manage": ["data", "full"],
  "volumes.manage": ["config", "write"],
  "volumes.delete": ["data", "full"],
  "settings.read": ["config", "read"],
  "settings.write": ["config", "write"],
  "secrets.manage": ["config", "write"],
  "servers.create": ["config", "write"],
  "servers.custom": ["config", "full"],
  "servers.delete": ["config", "write"],
  "projects.manage": ["config", "full"],
  "org.manage": ["config", "full"],
  "network.manage": ["network", "write"],
  "network.forward": ["network", "write"],
  "members.read": ["access", "read"],
  "members.manage": ["access", "write"],
  "roles.manage": ["access", "write"],
  "shares.manage": ["access", "write"],
  "node.read": ["node", "read"],
  "node.orgs": ["node", "write"],
  "node.orgs.delete": ["node", "full"],
  "node.recipes": ["node", "write"],
  "node.settings": ["node", "full"],
  "people.manage": ["access", "write"],
  "people.impersonate": ["access", "full"],
  "node.access": ["access", "full"],
};

/** What a role with `levels` held, as the loader turned it: never a floor permission. */
const permissionsOf = (levels: Levels): ReadonlySet<Permission> =>
  new Set(
    Arr.filter(LEVELLED, (id) => {
      const [category, level] = WAS[id];
      return (
        !Permissions.permissionOf(id).floor &&
        rank(clamp(category, levels[category])) >= rank(level)
      );
    }),
  );

/** The levels each built-in role was stored with, before it held permissions. */
const BUILT_IN_LEVELS: Readonly<Record<string, Levels>> = {
  [BuiltInRoles.OWNER_ROLE_ID]: {
    console: "write",
    power: "write",
    data: "full",
    config: "full",
    network: "write",
    access: "write",
    node: "none",
  },
  [BuiltInRoles.HOST_ROLE_ID]: {
    console: "write",
    power: "write",
    data: "full",
    config: "write",
    network: "write",
    access: "read",
    node: "none",
  },
  [BuiltInRoles.OPERATOR_ROLE_ID]: {
    console: "write",
    power: "write",
    data: "write",
    config: "read",
    network: "read",
    access: "read",
    node: "none",
  },
  [BuiltInRoles.VIEWER_ROLE_ID]: {
    console: "read",
    power: "read",
    data: "read",
    config: "read",
    network: "read",
    access: "read",
    node: "none",
  },
  [BuiltInRoles.NODE_ADMIN_ROLE_ID]: {
    console: "write",
    power: "write",
    data: "full",
    config: "full",
    network: "write",
    access: "full",
    node: "full",
  },
  [BuiltInRoles.NODE_OPERATOR_ROLE_ID]: {
    ...NO_LEVELS,
    power: "read",
    network: "read",
    node: "write",
  },
  [BuiltInRoles.NODE_VIEWER_ROLE_ID]: {
    ...NO_LEVELS,
    power: "read",
    network: "read",
    node: "read",
  },
};

const withFile = <A>(file: string, use: (db: NodeSqlite.DatabaseSync) => A) => {
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    return use(db);
  } finally {
    db.close();
  }
};

const rowsOf = (file: string, query: string) =>
  withFile(file, (db) =>
    db
      .prepare(query)
      .all()
      .map((row) => ({ ...row })),
  );

const id = (kind: string, index: number) => `${kind}_${String(index).padStart(26, "0")}`;

/** A person, an organisation, a project and a server, each the first of its kind. */
const seedPlaces = (db: NodeSqlite.DatabaseSync) => {
  db.exec(`INSERT INTO person (id, username, password_hash, created_at, updated_at)
      VALUES ('${id("per", 1)}', 'ada', 'hash', 1, 1)`);
  db.exec(`INSERT INTO organisation (id, name, budget_cpu_millis, budget_memory_bytes,
        budget_disk_bytes, created_at, updated_at)
      VALUES ('${id("org", 1)}', 'acme', 1000, 1048576, NULL, 1, 1)`);
  db.exec(`INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
      VALUES ('${id("prj", 1)}', '${id("org", 1)}', 'games', '10.200.0.0/24', 1, 1)`);
  db.exec(`INSERT INTO unit (id, project_id, name, kind, bridge_ip, limits_json,
        wanted_state, created_at, updated_at)
      VALUES ('${id("unt", 1)}', '${id("prj", 1)}', 'paper', 'app', '10.200.0.2', '{}',
        'stopped', 1, 1)`);
};

interface Stored {
  readonly id: string;
  readonly org: string | null;
  readonly levels: Levels;
}

/**
 * Every level of every category alone, in an organisation and on the node; then mixtures of them
 * all, walked so every category meets every level of every other; then an organisation's role
 * with Access full.
 */
const customRoles = (org: string): ReadonlyArray<Stored> => {
  const alone = CATEGORIES.flatMap((category) =>
    LEVELS.flatMap((level) => {
      const levels = { ...NO_LEVELS, [category]: level };
      return category === "node"
        ? [{ org: null, levels }]
        : [
            { org, levels },
            { org: null, levels },
          ];
    }),
  );
  const mixed = Arr.range(0, 63).flatMap((step) => {
    const levels: Levels = {
      console: LEVELS[step % 4] ?? "none",
      power: LEVELS[Math.floor(step / 4) % 4] ?? "none",
      data: LEVELS[Math.floor(step / 16) % 4] ?? "none",
      config: LEVELS[(step + 1) % 4] ?? "none",
      network: LEVELS[(step + 2) % 4] ?? "none",
      access: LEVELS[(step * 3) % 4] ?? "none",
      node: LEVELS[(step * 7) % 4] ?? "none",
    };
    return [
      { org, levels: { ...levels, node: "none" as const } },
      { org: null, levels },
    ];
  });
  const accessFull = { org, levels: { ...NO_LEVELS, console: "write", access: "full" } as const };
  return [...alone, ...mixed, accessFull].map((each, index) => ({
    ...each,
    id: id("rol", 100 + index),
  }));
};

/** `roles` as migration 28 left roles: seven level columns each. */
const seedRoles = (db: NodeSqlite.DatabaseSync, roles: ReadonlyArray<Stored>) => {
  const role = db.prepare(`INSERT INTO role (id, organisation_id, name, console_level,
    power_level, data_level, configuration_level, network_level, access_level, node_level,
    created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2, 2)`);
  for (const [index, each] of roles.entries()) {
    const { levels } = each;
    role.run(
      each.id,
      each.org,
      `role ${index}`,
      levels.console,
      levels.power,
      levels.data,
      levels.config,
      levels.network,
      levels.access,
      levels.node,
    );
  }
};

/** When migration 29 runs in the test below, and a time well after it. */
const MIGRATED_AT = 1_000_000;
const LATER = 4_102_444_800_000;

/**
 * What can no longer act as Owner on the node: a revoked token, an expired one, an expired invite;
 * with a deleted role, and the role of a deleted organisation. Ada holds Owner in acme, and the
 * node already has a role named "Owner on the node", and had one named "Owner on the node 2" until
 * it was deleted.
 */
const seedLapsed = (db: NodeSqlite.DatabaseSync) => {
  const [ada, org] = [id("per", 1), id("org", 1)];
  seedPlaces(db);
  db.exec(`INSERT INTO organisation (id, name, budget_cpu_millis, budget_memory_bytes,
      budget_disk_bytes, created_at, updated_at, deleted_at)
    VALUES ('${id("org", 2)}', 'gone', 1000, 1048576, NULL, 1, 1, 2)`);
  seedRoles(db, [
    { id: id("rol", 201), org: null, levels: { ...NO_LEVELS, console: "read" } },
    { id: id("rol", 202), org: null, levels: NO_LEVELS },
    { id: id("rol", 203), org, levels: { ...NO_LEVELS, access: "full" } },
    { id: id("rol", 204), org: id("org", 2), levels: { ...NO_LEVELS, access: "full" } },
  ]);
  db.exec(`UPDATE role SET name = 'Owner on the node' WHERE id = '${id("rol", 201)}'`);
  db.exec(`UPDATE role SET name = 'Owner on the node 2', deleted_at = 3
    WHERE id = '${id("rol", 202)}'`);
  db.exec(`UPDATE role SET deleted_at = 3 WHERE id = '${id("rol", 203)}'`);
  db.exec(`INSERT INTO membership (id, person_id, role_id, scope, created_at) VALUES
    ('${id("mem", 2)}', '${ada}', '${BuiltInRoles.OWNER_ROLE_ID}', 'org:${org}', 3)`);
  db.exec(`INSERT INTO token (id, person_id, name, secret_hash, created_at, expires_at, revoked_at)
    VALUES ('${id("tok", 1)}', '${ada}', 'revoked', 'h1', 1, NULL, 2),
      ('${id("tok", 2)}', '${ada}', 'expired', 'h2', 1, 500, NULL)`);
  db.exec(`INSERT INTO token_grant (token_id, scope, role_id, created_at) VALUES
    ('${id("tok", 1)}', 'node', '${BuiltInRoles.OWNER_ROLE_ID}', 4),
    ('${id("tok", 2)}', 'node', '${BuiltInRoles.OWNER_ROLE_ID}', 4)`);
  db.exec(`INSERT INTO invite (id, organisation_id, role_id, scope, code_hash,
      created_by_person_id, created_at, expires_at)
    VALUES ('${id("inv", 1)}', NULL, '${BuiltInRoles.OWNER_ROLE_ID}', 'node', 'a', '${ada}', 5, 500)`);
};

/** Beside them, what still acts as Owner there: Ada herself, and a token of hers. */
const seedLive = (db: NodeSqlite.DatabaseSync) => {
  const ada = id("per", 1);
  db.exec(`INSERT INTO membership (id, person_id, role_id, scope, created_at)
    VALUES ('${id("mem", 1)}', '${ada}', '${BuiltInRoles.OWNER_ROLE_ID}', 'node', 3)`);
  db.exec(`INSERT INTO token (id, person_id, name, secret_hash, created_at, expires_at)
    VALUES ('${id("tok", 3)}', '${ada}', 'live', 'h3', 1, ${LATER})`);
  db.exec(`INSERT INTO token_grant (token_id, scope, role_id, created_at)
    VALUES ('${id("tok", 3)}', 'node', '${BuiltInRoles.OWNER_ROLE_ID}', 4)`);
};

/** The roles migration 29 made for the node, by the names they got. */
const madeOnNode = (file: string) =>
  rowsOf(
    file,
    `SELECT id, name FROM role WHERE organisation_id IS NULL AND name GLOB '* on the node*'
       AND deleted_at IS NULL AND id NOT IN ('${id("rol", 201)}') ORDER BY name`,
  );

layer(TestStore.platform, { buildPerTest: true })("access/LevelMigrations", (it) => {
  it.effect("makes no role on the node for what can no longer act there", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* TestStore.builtThrough(directory, 28);
      withFile(file, seedLapsed);
      yield* TestClock.setTime(MIGRATED_AT);

      yield* TestStore.migrateThrough(directory, 29);

      assert.deepStrictEqual(madeOnNode(file), []);
    }),
  );

  it.effect("makes a role on the node only for what can still act there, by a name not taken", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* TestStore.builtThrough(directory, 28);
      withFile(file, (db) => {
        seedLapsed(db);
        seedLive(db);
      });
      yield* TestClock.setTime(MIGRATED_AT);

      yield* TestStore.migrateThrough(directory, 29);

      const made = madeOnNode(file);
      assert.deepStrictEqual(
        made.map((row) => row["name"]),
        ["Owner on the node 2"],
      );
      const owner = String(made[0]?.["id"]);
      assert.deepStrictEqual(rowsOf(file, "SELECT id, role_id FROM membership ORDER BY id"), [
        { id: id("mem", 1), role_id: owner },
        { id: id("mem", 2), role_id: BuiltInRoles.OWNER_ROLE_ID },
      ]);
      assert.deepStrictEqual(
        rowsOf(file, "SELECT token_id, role_id FROM token_grant ORDER BY token_id"),
        [
          { token_id: id("tok", 1), role_id: BuiltInRoles.OWNER_ROLE_ID },
          { token_id: id("tok", 2), role_id: BuiltInRoles.OWNER_ROLE_ID },
          { token_id: id("tok", 3), role_id: owner },
        ],
      );
      assert.deepStrictEqual(rowsOf(file, "SELECT role_id FROM invite"), [
        { role_id: BuiltInRoles.OWNER_ROLE_ID },
      ]);
      // The deleted role and the deleted organisation's role hold what their levels came to there.
      const tenantAccess = Permissions.sorted(
        Permissions.closedInTenant(permissionsOf({ ...NO_LEVELS, access: "full" })),
      );
      for (const role of [id("rol", 203), id("rol", 204)]) {
        assert.deepStrictEqual(
          rowsOf(
            file,
            `SELECT held.value FROM role, json_each(permissions_json) held
            WHERE role.id = '${role}' ORDER BY held.key`,
          ).map((row) => String(row["value"])),
          [...tenantAccess],
        );
      }
    }),
  );

  it.effect("turns each token level grant into the permissions it came to, on the same place", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* TestStore.builtThrough(directory, 27);
      const ada = id("per", 1);
      const scopes = {
        node: "node",
        org: `org:${id("org", 1)}`,
        unit: `unit:${id("unt", 1)}`,
      } as const;
      /** One token per level, holding it in every category on every place it may. */
      const granted = (["read", "write", "full"] as const).flatMap((level, index) =>
        Object.values(scopes).flatMap((scope) =>
          CATEGORIES.filter((category) => category !== "node" || scope === "node").map(
            (category) => ({ token: id("tok", index + 1), scope, category, level }),
          ),
        ),
      );
      withFile(file, (db) => {
        seedPlaces(db);
        const token = db.prepare(
          `INSERT INTO token (id, person_id, name, secret_hash, created_at) VALUES (?, ?, ?, ?, 1)`,
        );
        for (const [index, level] of ["read", "write", "full"].entries()) {
          token.run(id("tok", index + 1), ada, level, `h${index}`);
        }
        db.exec(`INSERT INTO token_grant (token_id, scope, role_id, created_at)
            VALUES ('${id("tok", 1)}', '${scopes.org}', 'rol_00000000000000000000000003', 7)`);
        const grant = db.prepare(
          `INSERT INTO token_grant (token_id, scope, category, level, created_at)
             VALUES (?, ?, ?, ?, 8)`,
        );
        for (const each of granted) grant.run(each.token, each.scope, each.category, each.level);
      });

      yield* TestStore.migrateThrough(directory, 29);

      /**
       * The oracle: every permission whose level was this category at this level or below, but a
       * floor, which any grant brings, and what only the node holds, off the node. Where nothing
       * is left, the floor it was, so the token still sees the place.
       */
      const cameTo = ({ category, level, scope }: (typeof granted)[number]) => {
        const cell = LEVELLED.filter((permission) => {
          const [was, at] = WAS[permission];
          return was === category && rank(at) <= rank(level);
        });
        const kept = cell.filter(
          (permission) =>
            !Permissions.permissionOf(permission).floor &&
            (scope === "node" || !Permissions.NODE_ONLY.has(permission)),
        );
        return kept.length > 0 ? kept : Permissions.FLOOR;
      };
      // Power read and Network read came to one floor: a token holding both has it once.
      const expected = Arr.dedupe(
        granted.flatMap((each) =>
          cameTo(each).map((permission) => `${each.token} ${each.scope} ${permission}`),
        ),
      );
      const migrated = rowsOf(
        file,
        `SELECT token_id, scope, permission, created_at FROM token_grant
           WHERE permission IS NOT NULL`,
      );
      assert.sameMembers(
        migrated.map((row) =>
          [row["token_id"], row["scope"], row["permission"]].map(String).join(" "),
        ),
        expected,
      );
      assert.deepStrictEqual(
        migrated
          .filter((row) => row["permission"] === "status.read")
          .map((row) => `${String(row["token_id"])} ${String(row["scope"])}`)
          .toSorted(),
        Object.values(scopes)
          .map((scope) => `${id("tok", 1)} ${scope}`)
          .toSorted(),
        "the token at read held Power and Network on each place",
      );
      assert.isTrue(
        migrated.every((row) => row["created_at"] === 8),
        "granted when it was",
      );
      assert.deepStrictEqual(
        rowsOf(file, "SELECT token_id, scope, role_id FROM token_grant WHERE role_id IS NOT NULL"),
        [{ token_id: id("tok", 1), scope: scopes.org, role_id: "rol_00000000000000000000000003" }],
      );
      // Through the loader's own turn, each token holds on each place what its levels came to.
      for (const each of granted) {
        const levels = { ...NO_LEVELS, [each.category]: each.level };
        const held = Permissions.closed(cameTo(each));
        assert.deepStrictEqual(
          Permissions.sorted(held),
          Permissions.sorted(
            each.scope === "node"
              ? permissionsOf(levels)
              : Permissions.closedInTenant(permissionsOf(levels)),
          ),
          `${each.category} ${each.level} on ${each.scope}`,
        );
      }
      withFile(file, (db) => {
        const insert = (scope: string, permission: string) =>
          db.exec(`INSERT INTO token_grant (token_id, scope, permission, created_at)
              VALUES ('${id("tok", 1)}', '${scope}', '${permission}', 9)`);
        assert.throws(
          () => insert(scopes.org, "people.manage"),
          /CHECK/u,
          "the node's own, off it",
        );
        // The table tells the node's own permissions by their names: the catalog must keep to it.
        assert.deepStrictEqual(
          Arr.filter(Permissions.PERMISSION_IDS, (each) => /^(?:node|people)\./u.test(each)),
          Permissions.sorted(Permissions.NODE_ONLY),
        );
        assert.throws(
          () => insert(scopes.unit, "console.read"),
          /UNIQUE/u,
          "each permission once on a place",
        );
        insert(scopes.node, "node.access");
      });
    }),
  );

  it.effect(
    "turns each role into the permissions its levels came to, the node's own on the node",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const file = TestStore.databaseFile(directory);
        yield* TestStore.builtThrough(directory, 28);
        const org = id("org", 1);
        const custom = customRoles(org);
        const viewerOnNode = id("mem", 1);
        withFile(file, (db) => {
          seedPlaces(db);
          db.exec(`INSERT INTO person (id, username, password_hash, created_at, updated_at)
            VALUES ('${id("per", 2)}', 'bea', 'hash', 1, 1)`);
          seedRoles(db, custom);
          // Owner held on the node changes its accounts there. Viewer and Host only read them, as
          // their own `members.read` does there; Operator is held inside an organisation only, and
          // a used invite holds nothing.
          db.exec(`INSERT INTO membership (id, person_id, role_id, scope, created_at) VALUES
            ('${viewerOnNode}', '${id("per", 1)}', '${BuiltInRoles.VIEWER_ROLE_ID}', 'node', 3),
            ('${id("mem", 2)}', '${id("per", 2)}', '${BuiltInRoles.OPERATOR_ROLE_ID}', 'org:${org}', 3),
            ('${id("mem", 3)}', '${id("per", 2)}', '${BuiltInRoles.VIEWER_ROLE_ID}',
              'project:${id("prj", 1)}', 3)`);
          db.exec(`INSERT INTO token (id, person_id, name, secret_hash, created_at)
            VALUES ('${id("tok", 1)}', '${id("per", 1)}', 'agent', 'h', 1)`);
          db.exec(`INSERT INTO token_grant (token_id, scope, role_id, created_at)
            VALUES ('${id("tok", 1)}', 'node', '${BuiltInRoles.OWNER_ROLE_ID}', 4)`);
          db.exec(`INSERT INTO invite (id, organisation_id, role_id, scope, code_hash,
              created_by_person_id, created_at, expires_at, used_at, used_by_person_id)
            VALUES
              ('${id("inv", 1)}', NULL, '${BuiltInRoles.HOST_ROLE_ID}', 'node', 'a', '${id("per", 1)}',
                5, ${LATER}, NULL, NULL),
              ('${id("inv", 2)}', NULL, '${BuiltInRoles.OPERATOR_ROLE_ID}', 'node', 'b',
                '${id("per", 1)}', 5, ${LATER}, 6, '${id("per", 2)}')`);
        });

        yield* TestStore.migrateThrough(directory, 29);

        // Each role's permissions in the order they are stored, read through SQLite's own JSON.
        const stored = new Map<string, Array<string>>();
        for (const row of rowsOf(
          file,
          "SELECT r.id, held.value FROM role r, json_each(r.permissions_json) held ORDER BY r.id, held.key",
        )) {
          const id = String(row["id"]);
          stored.set(id, [...(stored.get(id) ?? []), String(row["value"])]);
        }
        const storedOf = (id: string): ReadonlyArray<string> => stored.get(id) ?? [];
        for (const each of custom) {
          const held = permissionsOf(each.levels);
          assert.deepStrictEqual(
            storedOf(each.id),
            Permissions.sorted(each.org === null ? held : Permissions.closedInTenant(held)),
            `${each.org === null ? "node" : "organisation"} ${Object.values(each.levels).join(" ")}`,
          );
        }
        assert.deepStrictEqual(
          storedOf(custom.at(-1)?.id ?? ""),
          [
            "console.read",
            "console.send",
            "members.read",
            "members.manage",
            "roles.manage",
            "shares.manage",
          ],
          "Access full in an organisation, without what reached the node",
        );
        // What a level did that is another category's now is not handed to it: neither a role of
        // Network write the organisation's settings, nor one of Node write the node's.
        const only = (levels: Partial<Levels>) =>
          storedOf(
            custom.find(
              (each) =>
                each.org === null &&
                CATEGORIES.every(
                  (category) => each.levels[category] === (levels[category] ?? "none"),
                ),
            )?.id ?? "",
          );
        assert.deepStrictEqual(only({ network: "write" }), ["network.manage", "network.forward"]);
        assert.deepStrictEqual(only({ node: "write" }), ["node.read", "node.orgs", "node.recipes"]);
        for (const role of SEEDED_BY_30) {
          // What it holds but what migrations 30 and 33 add.
          const levelled = Arr.filter(role.permissions, isLevelled);
          assert.deepStrictEqual(storedOf(role.id), levelled, role.name);
          // Each built-in role's list is what its levels came to, inside an organisation for the
          // organisation's own.
          const held = permissionsOf(BUILT_IN_LEVELS[role.id] ?? NO_LEVELS);
          const inTenant = Arr.some(BuiltInRoles.TENANT_ROLES, (each) => each.id === role.id);
          assert.deepStrictEqual(
            levelled,
            Permissions.sorted(inTenant ? Permissions.closedInTenant(held) : held),
            role.name,
          );
        }

        // Whoever held Owner on the node keeps what it reached there, accounts included, through a
        // role of the node's own. Every other built-in role holds there all it did.
        const kept = rowsOf(
          file,
          `SELECT id, name, permissions_json FROM role
         WHERE organisation_id IS NULL AND name GLOB '* on the node' ORDER BY name`,
        );
        assert.deepStrictEqual(
          Arr.map(kept, (row) => [row["name"], storedOf(String(row["id"]))]),
          [
            [
              "Owner on the node",
              Permissions.sorted(
                permissionsOf(BUILT_IN_LEVELS[BuiltInRoles.OWNER_ROLE_ID] ?? NO_LEVELS),
              ),
            ],
          ],
        );
        assert.include(storedOf(String(kept[0]?.["id"])), "people.manage");
        assert.deepStrictEqual(
          rowsOf(file, "SELECT id, role_id, scope FROM membership ORDER BY id"),
          [
            { id: viewerOnNode, role_id: BuiltInRoles.VIEWER_ROLE_ID, scope: "node" },
            { id: id("mem", 2), role_id: BuiltInRoles.OPERATOR_ROLE_ID, scope: `org:${org}` },
            {
              id: id("mem", 3),
              role_id: BuiltInRoles.VIEWER_ROLE_ID,
              scope: `project:${id("prj", 1)}`,
            },
          ],
        );
        assert.deepStrictEqual(rowsOf(file, "SELECT role_id FROM token_grant"), [
          { role_id: String(kept[0]?.["id"]) },
        ]);
        assert.deepStrictEqual(rowsOf(file, "SELECT id, role_id FROM invite ORDER BY id"), [
          { id: id("inv", 1), role_id: BuiltInRoles.HOST_ROLE_ID },
          { id: id("inv", 2), role_id: BuiltInRoles.OPERATOR_ROLE_ID },
        ]);

        const columns = Arr.map(rowsOf(file, "PRAGMA table_info(role)"), (row) => row["name"]);
        assert.deepStrictEqual(columns, [
          "id",
          "organisation_id",
          "name",
          "revision",
          "created_at",
          "updated_at",
          "deleted_at",
          "permissions_json",
        ]);
        withFile(file, (db) => {
          const insert = (index: number, owner: string | null, permissions: string) =>
            db.exec(`INSERT INTO role (id, organisation_id, name, permissions_json, created_at,
              updated_at) VALUES ('${id("rol", 900 + index)}', ${owner === null ? "NULL" : `'${owner}'`},
              'check ${index}', '${permissions}', 9, 9)`);
          assert.throws(() => insert(1, org, `["files.read","node.read"]`), /CHECK/u);
          assert.throws(() => insert(2, org, `["people.manage"]`), /CHECK/u);
          assert.throws(() => insert(3, org, `{"files.read":true}`), /CHECK/u, "a list");
          assert.throws(() => insert(4, org, `files.read`), /CHECK/u, "of JSON");
          insert(5, org, `["files.read","members.read"]`);
          insert(6, null, `["node.read","people.manage"]`);
          // The table tells the node's own permissions by their names: the catalog must keep to it.
          assert.deepStrictEqual(
            Arr.filter(Permissions.PERMISSION_IDS, (each) => /^(?:node|people)\./u.test(each)),
            Permissions.sorted(Permissions.NODE_ONLY),
          );
        });
      }),
  );
});
