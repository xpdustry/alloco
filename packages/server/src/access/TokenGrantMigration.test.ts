/**
 * Migration 28 against the levels it replaces: each token level grant turns into the permissions
 * `PermissionMatrix.WAS` says that level held. It lives beside the matrix, which the store may not
 * import.
 */
import * as NodeSqlite from "node:sqlite";

import { Permissions } from "@alloco/contract/pure";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import * as TestStore from "#store/TestStore.ts";

import * as PermissionMatrix from "./PermissionMatrix.ts";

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

layer(TestStore.platform, { buildPerTest: true })("access/TokenGrantMigration", (it) => {
  it.effect("turns each token level grant into the permissions it came to, on the same place", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const file = TestStore.databaseFile(directory);
      yield* TestStore.builtThrough(directory, 27);
      const id = (kind: string, index: number) => `${kind}_${String(index).padStart(26, "0")}`;
      const ada = id("per", 1);
      const scopes = {
        node: "node",
        org: `org:${id("org", 1)}`,
        unit: `unit:${id("unt", 1)}`,
      } as const;
      const CATEGORIES = ["console", "power", "data", "config", "network", "access", "node"];
      const LEVELS = ["read", "write", "full"] as const;
      /** One token per level, holding it in every category on every place it may. */
      const granted = LEVELS.flatMap((level, index) =>
        Object.values(scopes).flatMap((scope) =>
          CATEGORIES.filter((category) => category !== "node" || scope === "node").map(
            (category) => ({ token: id("tok", index + 1), scope, category, level }),
          ),
        ),
      );
      withFile(file, (db) => {
        db.exec(`INSERT INTO person (id, username, password_hash, created_at, updated_at)
            VALUES ('${ada}', 'ada', 'hash', 1, 1)`);
        db.exec(`INSERT INTO organisation (id, name, budget_cpu_millis, budget_memory_bytes,
              budget_disk_bytes, created_at, updated_at)
            VALUES ('${id("org", 1)}', 'acme', 1000, 1048576, NULL, 1, 1)`);
        db.exec(`INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
            VALUES ('${id("prj", 1)}', '${id("org", 1)}', 'games', '10.200.0.0/24', 1, 1)`);
        db.exec(`INSERT INTO unit (id, project_id, name, kind, bridge_ip, limits_json,
              wanted_state, created_at, updated_at)
            VALUES ('${id("unt", 1)}', '${id("prj", 1)}', 'paper', 'app', '10.200.0.2', '{}',
              'stopped', 1, 1)`);
        const token = db.prepare(
          `INSERT INTO token (id, person_id, name, secret_hash, created_at) VALUES (?, ?, ?, ?, 1)`,
        );
        for (const [index, level] of LEVELS.entries()) {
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

      yield* TestStore.boot(TestStore.layer(directory))(Effect.void);

      const rank = (level: string) => ["none", "read", "write", "full"].indexOf(level);
      /**
       * The oracle: every permission whose level was this category at this level or below, but a
       * floor, which any grant brings, and what only the node holds, off the node. Where nothing
       * is left, the floor it was, so the token still sees the place.
       */
      const cameTo = ({ category, level, scope }: (typeof granted)[number]) => {
        const cell = Permissions.PERMISSION_IDS.filter((permission) => {
          const [was, at] = PermissionMatrix.WAS[permission];
          return was === category && rank(at) <= rank(level);
        });
        const kept = cell.filter(
          (permission) =>
            !Permissions.permissionOf(permission).floor &&
            (scope === "node" || !Permissions.NODE_ONLY.has(permission)),
        );
        return kept.length > 0 ? kept : cell;
      };
      const expected = granted.flatMap((each) =>
        cameTo(each).map((permission) => `${each.token} ${each.scope} ${permission}`),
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
        const levels = PermissionMatrix.clampLevels({
          ...PermissionMatrix.NO_LEVELS,
          [each.category]: each.level,
        });
        const held = Permissions.closed(cameTo(each));
        assert.deepStrictEqual(
          Permissions.sorted(held),
          Permissions.sorted(
            each.scope === "node"
              ? PermissionMatrix.permissionsOf(levels)
              : Permissions.closedInTenant(PermissionMatrix.permissionsOf(levels)),
          ),
          `${each.category} ${each.level} on ${each.scope}`,
        );
      }
      withFile(file, (db) => {
        const insert = (scope: string, permission: string) =>
          db.exec(`INSERT INTO token_grant (token_id, scope, permission, created_at)
              VALUES ('${id("tok", 1)}', '${scope}', '${permission}', 9)`);
        assert.throws(() => insert(scopes.org, "people.read"), /CHECK/u, "the node's own, off it");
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
});
