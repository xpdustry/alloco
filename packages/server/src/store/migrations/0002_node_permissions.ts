import { Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Rows from "../Rows.ts";

const SCOPE = `(scope = 'node' OR scope GLOB 'org:org_*' OR scope GLOB 'project:prj_*'
  OR scope GLOB 'unit:unt_*')`;

const NODE_ADMIN = "rol_00000000000000000000000005";

const roles: ReadonlyArray<string> = [
  // What a role holds on the node itself: its health, settings, updates, organisations and
  // recipes. Only a role of no organisation holds any, and only on the `node` scope.
  `ALTER TABLE role ADD COLUMN node_level TEXT NOT NULL DEFAULT 'none'
     CHECK (node_level IN ('none', 'read', 'write', 'full'))
     CHECK (node_level = 'none' OR organisation_id IS NULL)`,

  // SQLite cannot change a CHECK in place: the tables that hold or offer a role on a scope are
  // rebuilt with every row they held, so a role can be held on the node.
  `CREATE TABLE membership_on_node (
    id TEXT PRIMARY KEY CHECK (id GLOB 'mem_*'),
    person_id TEXT NOT NULL REFERENCES person (id),
    role_id TEXT NOT NULL REFERENCES role (id),
    scope TEXT NOT NULL CHECK ${SCOPE},
    created_at INTEGER NOT NULL,
    UNIQUE (person_id, scope)
  ) STRICT`,
  `INSERT INTO membership_on_node (id, person_id, role_id, scope, created_at)
   SELECT id, person_id, role_id, scope, created_at FROM membership`,
  `DROP TABLE membership`,
  `ALTER TABLE membership_on_node RENAME TO membership`,
  `CREATE INDEX membership_scope ON membership (scope)`,
  `CREATE INDEX membership_role ON membership (role_id)`,

  // An invite to the node itself is in no organisation.
  `CREATE TABLE invite_on_node (
    id TEXT PRIMARY KEY CHECK (id GLOB 'inv_*'),
    organisation_id TEXT REFERENCES organisation (id),
    role_id TEXT NOT NULL REFERENCES role (id),
    scope TEXT NOT NULL CHECK ${SCOPE},
    code_hash TEXT NOT NULL,
    created_by_person_id TEXT NOT NULL REFERENCES person (id),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    used_by_person_id TEXT REFERENCES person (id),
    withdrawn_at INTEGER,
    CHECK ((scope = 'node') = (organisation_id IS NULL))
  ) STRICT`,
  `INSERT INTO invite_on_node
     (id, organisation_id, role_id, scope, code_hash, created_by_person_id, created_at,
       expires_at, used_at, used_by_person_id, withdrawn_at)
   SELECT id, organisation_id, role_id, scope, code_hash, created_by_person_id, created_at,
     expires_at, used_at, used_by_person_id, withdrawn_at
   FROM invite`,
  `DROP TABLE invite`,
  `ALTER TABLE invite_on_node RENAME TO invite`,
  `CREATE UNIQUE INDEX invite_code_hash ON invite (code_hash)
   WHERE used_at IS NULL AND withdrawn_at IS NULL`,
  `CREATE INDEX invite_expires ON invite (expires_at)`,

  `CREATE TABLE token_grant_levelled (
    token_id TEXT NOT NULL REFERENCES token (id),
    scope TEXT NOT NULL CHECK ${SCOPE},
    -- A role, or one category at one level with no role: what a grant-extension link adds.
    role_id TEXT REFERENCES role (id),
    category TEXT
      CHECK (category IN ('console', 'power', 'data', 'config', 'network', 'access', 'node')),
    level TEXT CHECK (level IN ('read', 'write', 'full')),
    created_at INTEGER NOT NULL,
    CHECK ((role_id IS NULL) <> (category IS NULL)),
    CHECK ((category IS NULL) = (level IS NULL)),
    CHECK (category IS NOT 'node' OR scope = 'node')
  ) STRICT`,
  `INSERT INTO token_grant_levelled (token_id, scope, role_id, created_at)
   SELECT token_id, scope, role_id, created_at FROM token_grant`,
  `DROP TABLE token_grant`,
  `ALTER TABLE token_grant_levelled RENAME TO token_grant`,
  `CREATE UNIQUE INDEX token_grant_role_held ON token_grant (token_id, scope)
   WHERE role_id IS NOT NULL`,
  `CREATE UNIQUE INDEX token_grant_level_held ON token_grant (token_id, scope, category)
   WHERE category IS NOT NULL`,
  `CREATE INDEX token_grant_token ON token_grant (token_id)`,
  `CREATE INDEX token_grant_role ON token_grant (role_id)`,
];

const approvals: ReadonlyArray<string> = [
  // A token is allowed what it and its owner hold and nothing is asked of anyone: the requests,
  // their answers and what pointed at them go. A column leaves before the table it references.
  `DROP INDEX operation_request`,
  `ALTER TABLE operation DROP COLUMN request_id`,
  `ALTER TABLE history_entry DROP COLUMN request_id`,
  `DROP TABLE session_allowance`,
  `DROP TABLE approval_request`,
  // Being a node admin is a role held on the node, as any other.
  `ALTER TABLE person DROP COLUMN node_admin`,
];

const run = (statements: ReadonlyArray<string>) =>
  SqlClient.SqlClient.use((sql) =>
    Effect.forEach(statements, (statement) => sql.unsafe(statement), {
      concurrency: 1,
      discard: true,
    }),
  );

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  yield* run(roles);
  // Hardcoded as migration 1's built-in roles are, so fresh and upgraded databases match.
  yield* sql`
    INSERT INTO role
      (id, organisation_id, name, console_level, power_level, data_level, configuration_level,
        network_level, access_level, node_level, created_at, updated_at)
    VALUES
      (${NODE_ADMIN}, NULL, 'Node Admin',
        'write', 'write', 'full', 'full', 'write', 'full', 'full', ${now}, ${now}),
      ('rol_00000000000000000000000006', NULL, 'Node Operator',
        'none', 'read', 'none', 'none', 'read', 'none', 'write', ${now}, ${now}),
      ('rol_00000000000000000000000007', NULL, 'Node Viewer',
        'none', 'read', 'none', 'none', 'read', 'none', 'read', ${now}, ${now})
  `;
  // Every node admin there was holds Node Admin on the node, whatever else they held.
  const admins = yield* sql`SELECT id FROM person WHERE node_admin = 1 ORDER BY id`.pipe(
    Rows.all(Schema.Struct({ id: Schema.String })),
  );
  yield* Effect.forEach(
    admins,
    Effect.fnUntraced(function* (admin) {
      // Migrations run before the ID counter opens: these rows get long IDs, as every row of
      // their time did.
      const id = Ids.MembershipId.make(`mem_${yield* Ids.unprefixed()}`);
      yield* sql`
        INSERT INTO membership (id, person_id, role_id, scope, created_at)
        VALUES (${id}, ${admin.id}, ${NODE_ADMIN}, 'node', ${now})
      `;
    }),
    { concurrency: 1, discard: true },
  );
  yield* run(approvals);
});
