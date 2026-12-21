import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Rows from "../Rows.ts";

/**
 * A token is granted named permissions beside its roles, where it held one category at one level.
 * Each level grant becomes the permissions it came to, on the same place. Frozen as the catalog
 * stood: a later change to it must not rewrite what a grant of this time held.
 *
 * Two things a level did are another permission's now, and the grant is not handed that one:
 * - Network write changed the organisation's integrations. That is `org.manage` now, which only
 *   Config full came to.
 * - Node write handled the node's alerts and repaired its routing. That is `node.settings` now,
 *   which only Node full came to.
 *
 * One is wider: Data read viewed files and listed their backups, and `files.read` downloads those
 * backups too. One that holds managed files still takes the right to their secrets.
 */
const SCOPE = `(scope = 'node' OR scope GLOB 'org:org_*' OR scope GLOB 'project:prj_*'
  OR scope GLOB 'unit:unt_*')`;

/** What only the node holds: it did nothing anywhere else, and is granted nowhere else. */
const NODE_ONLY = [
  "node.read",
  "node.orgs",
  "node.orgs.delete",
  "node.recipes",
  "node.settings",
  "people.manage",
  "people.impersonate",
  "node.access",
];

/**
 * What one category at one level came to: each permission it reached, a level holding all below
 * it. A level past what its category had came to its highest. Power read and Network read both came
 * to nothing but the floor that seeing a place brings: they keep it, named, so the token still
 * sees the place.
 */
const CAME_TO: Readonly<Record<string, ReadonlyArray<string>>> = {
  "console:read": ["console.read"],
  "console:write": ["console.read", "console.send"],
  "console:full": ["console.read", "console.send"],
  "power:read": ["status.read"],
  "power:write": ["power.control", "power.update"],
  "power:full": ["power.control", "power.update"],
  "data:read": ["files.read"],
  "data:write": ["files.read", "files.write"],
  "data:full": ["files.read", "files.write", "backups.manage", "volumes.delete"],
  "config:read": ["settings.read"],
  "config:write": [
    "volumes.manage",
    "settings.read",
    "settings.write",
    "secrets.manage",
    "servers.create",
    "servers.delete",
  ],
  "config:full": [
    "volumes.manage",
    "settings.read",
    "settings.write",
    "secrets.manage",
    "servers.create",
    "servers.custom",
    "servers.delete",
    "projects.manage",
    "org.manage",
  ],
  "network:read": ["status.read"],
  "network:write": ["network.manage", "network.forward"],
  "network:full": ["network.manage", "network.forward"],
  "access:read": ["members.read"],
  "access:write": [
    "members.read",
    "members.manage",
    "roles.manage",
    "shares.manage",
    "people.manage",
  ],
  "access:full": [
    "members.read",
    "members.manage",
    "roles.manage",
    "shares.manage",
    "people.manage",
    "people.impersonate",
    "node.access",
  ],
  "node:read": ["node.read"],
  "node:write": ["node.read", "node.orgs", "node.recipes"],
  "node:full": ["node.read", "node.orgs", "node.orgs.delete", "node.recipes", "node.settings"],
};

const rebuilt: ReadonlyArray<string> = [
  `CREATE TABLE token_grant_permitted (
    token_id TEXT NOT NULL REFERENCES token (id),
    scope TEXT NOT NULL CHECK ${SCOPE},
    -- A role, or one permission with no role: what a grant-extension link adds.
    role_id TEXT REFERENCES role (id),
    -- Which permissions there are is the catalog's to say, not the table's: it grows. The node's
    -- own are told by their names, and are held on the node alone.
    permission TEXT,
    created_at INTEGER NOT NULL,
    CHECK ((role_id IS NULL) <> (permission IS NULL)),
    CHECK (scope = 'node' OR permission IS NULL
      OR (permission NOT GLOB 'node.*' AND permission NOT GLOB 'people.*'))
  ) STRICT`,
  `INSERT INTO token_grant_permitted (token_id, scope, role_id, created_at)
   SELECT token_id, scope, role_id, created_at FROM token_grant WHERE role_id IS NOT NULL`,
];

const swapped: ReadonlyArray<string> = [
  `DROP TABLE token_grant`,
  `ALTER TABLE token_grant_permitted RENAME TO token_grant`,
  `CREATE UNIQUE INDEX token_grant_role_held ON token_grant (token_id, scope)
   WHERE role_id IS NOT NULL`,
  `CREATE UNIQUE INDEX token_grant_permission_held ON token_grant (token_id, scope, permission)
   WHERE permission IS NOT NULL`,
  `CREATE INDEX token_grant_token ON token_grant (token_id)`,
  `CREATE INDEX token_grant_role ON token_grant (role_id)`,
];

const LevelGrantRow = Schema.Struct({
  token_id: Schema.String,
  scope: Schema.String,
  category: Schema.String,
  level: Schema.String,
  created_at: Schema.Int,
});

const run = (statements: ReadonlyArray<string>) =>
  SqlClient.SqlClient.use((sql) =>
    Effect.forEach(statements, (statement) => sql.unsafe(statement), {
      concurrency: 1,
      discard: true,
    }),
  );

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* run(rebuilt);
  const levelled = yield* sql`
    SELECT token_id, scope, category, level, created_at FROM token_grant
    WHERE category IS NOT NULL ORDER BY rowid
  `.pipe(Rows.all(LevelGrantRow));
  yield* Effect.forEach(
    levelled,
    (grant) =>
      Effect.forEach(
        // A permission of the node did nothing anywhere else: inside an organisation it goes.
        (CAME_TO[`${grant.category}:${grant.level}`] ?? []).filter(
          (permission) => grant.scope === "node" || !NODE_ONLY.includes(permission),
        ),
        // Two categories may come to one permission, held once on a place.
        (permission) => sql`
          INSERT INTO token_grant_permitted (token_id, scope, permission, created_at)
          SELECT ${grant.token_id}, ${grant.scope}, ${permission}, ${grant.created_at}
          WHERE NOT EXISTS (
            SELECT 1 FROM token_grant_permitted
            WHERE token_id = ${grant.token_id} AND scope = ${grant.scope}
              AND permission = ${permission}
          )
        `,
        { concurrency: 1, discard: true },
      ),
    { concurrency: 1, discard: true },
  );
  yield* run(swapped);
});
