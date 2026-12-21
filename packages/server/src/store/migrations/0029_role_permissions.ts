import { Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Rows from "../Rows.ts";

/**
 * A role holds named permissions, where it held one level in each of seven categories. Each role
 * becomes the permissions its levels came to, as 0028 did for tokens: Network write no longer
 * changes the organisation's integrations, nor Node write the node's alerts and routing, and Data
 * read downloads the backups it listed. Frozen as the catalog stood: a later change to it must not
 * rewrite what a role of this time held.
 */

/** In catalog order: a role's permissions are stored in it, so equal sets store alike. */
const CATALOG = [
  "console.read",
  "console.send",
  "power.control",
  "power.update",
  "files.read",
  "files.write",
  "backups.manage",
  "volumes.manage",
  "volumes.delete",
  "settings.read",
  "settings.write",
  "secrets.manage",
  "org.manage",
  "servers.create",
  "servers.custom",
  "servers.delete",
  "projects.manage",
  "network.manage",
  "network.forward",
  "members.read",
  "members.manage",
  "roles.manage",
  "shares.manage",
  "node.read",
  "node.orgs",
  "node.orgs.delete",
  "node.recipes",
  "node.settings",
  "people.manage",
  "people.impersonate",
  "node.access",
];

/** What only the node holds: it did nothing inside an organisation, and is stored nowhere there. */
const NODE_ONLY = new Set([
  "node.read",
  "node.orgs",
  "node.orgs.delete",
  "node.recipes",
  "node.settings",
  "people.manage",
  "people.impersonate",
  "node.access",
]);

/**
 * What one category at one level came to, each level holding all below it; a level past what its
 * category had came to its highest. Power read and Network read came to the floor alone, which
 * comes with any access and is never stored.
 */
const CAME_TO: Readonly<Record<string, ReadonlyArray<string>>> = {
  "console:read": ["console.read"],
  "console:write": ["console.read", "console.send"],
  "console:full": ["console.read", "console.send"],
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

/** Owner, Operator, Viewer and Host: built in, of no organisation, and made for one. */
const TENANT_BUILT_INS = [
  "rol_00000000000000000000000001",
  "rol_00000000000000000000000002",
  "rol_00000000000000000000000003",
  "rol_00000000000000000000000004",
];

const added: ReadonlyArray<string> = [
  // A JSON array of permission IDs in catalog order, each with all it includes. Which permissions
  // there are is the catalog's to say, not the table's: it grows. The node's own are told by
  // their names, and an organisation's role holds none of them. The app is what enforces that:
  // the GLOB reads the text as stored, so a hand-written JSON escape (`"\u006eode.read"`) passes
  // it. It catches honest mistakes, not a hand edit set on getting past it.
  `ALTER TABLE role ADD COLUMN permissions_json TEXT NOT NULL DEFAULT '[]'
     CHECK (json_valid(permissions_json) AND json_type(permissions_json) = 'array')
     CHECK (organisation_id IS NULL OR (permissions_json NOT GLOB '*"node.*'
       AND permissions_json NOT GLOB '*"people.*'))`,
];

const dropped: ReadonlyArray<string> = [
  `ALTER TABLE role DROP COLUMN console_level`,
  `ALTER TABLE role DROP COLUMN power_level`,
  `ALTER TABLE role DROP COLUMN data_level`,
  `ALTER TABLE role DROP COLUMN configuration_level`,
  `ALTER TABLE role DROP COLUMN network_level`,
  `ALTER TABLE role DROP COLUMN access_level`,
  `ALTER TABLE role DROP COLUMN node_level`,
];

const LevelledRow = Schema.Struct({
  id: Schema.String,
  organisation_id: Schema.NullOr(Schema.String),
  name: Schema.String,
  console_level: Schema.String,
  power_level: Schema.String,
  data_level: Schema.String,
  configuration_level: Schema.String,
  network_level: Schema.String,
  access_level: Schema.String,
  node_level: Schema.String,
});
type LevelledRow = typeof LevelledRow.Type;

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

const cameTo = (row: LevelledRow): ReadonlyArray<string> => {
  const held = new Set([
    ...(CAME_TO[`console:${row.console_level}`] ?? []),
    ...(CAME_TO[`power:${row.power_level}`] ?? []),
    ...(CAME_TO[`data:${row.data_level}`] ?? []),
    ...(CAME_TO[`config:${row.configuration_level}`] ?? []),
    ...(CAME_TO[`network:${row.network_level}`] ?? []),
    ...(CAME_TO[`access:${row.access_level}`] ?? []),
    ...(CAME_TO[`node:${row.node_level}`] ?? []),
  ]);
  return CATALOG.filter((permission) => held.has(permission));
};

const tenantOnly = (permissions: ReadonlyArray<string>) =>
  permissions.filter((permission) => !NODE_ONLY.has(permission));

const run = (statements: ReadonlyArray<string>) =>
  SqlClient.SqlClient.use((sql) =>
    Effect.forEach(statements, (statement) => sql.unsafe(statement), {
      concurrency: 1,
      discard: true,
    }),
  );

/**
 * A role made for an organisation and held on the node itself reaches every organisation, and an
 * Access level that changes there changed the node's accounts too: Owner's. Those roles now hold
 * what they do inside an organisation: whoever held one on the node keeps the rest through a role
 * of the node's own, made for them, with all the built-in role held. A role whose Access level
 * only read needs none: `members.read` held on the node reads its accounts.
 *
 * Only what can still act there counts and moves, read as the loader and the invite code read
 * them: a token neither revoked nor expired, an invite neither used, withdrawn nor expired. One
 * that cannot act keeps the built-in role, and makes no role nobody can use.
 */
const keepOnNode = Effect.fn("0029.keepOnNode")(function* (
  role: LevelledRow,
  held: ReadonlyArray<string>,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const liveTokens = sql`
    SELECT id FROM token
    WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ${now})
  `;
  const openInvite = sql`
    used_at IS NULL AND withdrawn_at IS NULL AND expires_at > ${now}
  `;
  const holders = yield* sql`
    SELECT count(*) AS count FROM (
      SELECT 1 FROM membership WHERE role_id = ${role.id} AND scope = 'node'
      UNION ALL
      SELECT 1 FROM token_grant
      WHERE role_id = ${role.id} AND scope = 'node' AND token_id IN (${liveTokens})
      UNION ALL
      SELECT 1 FROM invite WHERE role_id = ${role.id} AND scope = 'node' AND ${openInvite}
    )
  `.pipe(Rows.count);
  if (holders === 0) return;
  const taken = yield* sql`
    SELECT name FROM role WHERE organisation_id IS NULL AND deleted_at IS NULL
  `.pipe(Rows.all(Schema.Struct({ name: Schema.String })));
  const names = new Set(taken.map((row) => row.name));
  let name = `${role.name} on the node`;
  for (let index = 2; names.has(name); index++) name = `${role.name} on the node ${index}`;
  // Migrations run before the ID counter opens: this row gets a long ID, as 0002's did.
  const id = `rol_${yield* Ids.unprefixed()}`;
  const stored = yield* Effect.orDie(encode(held));
  yield* sql`
    INSERT INTO role
      (id, organisation_id, name, console_level, power_level, data_level, configuration_level,
        network_level, access_level, node_level, permissions_json, created_at, updated_at)
    VALUES (${id}, NULL, ${name}, ${role.console_level}, ${role.power_level}, ${role.data_level},
      ${role.configuration_level}, ${role.network_level}, ${role.access_level}, ${role.node_level},
      ${stored}, ${now}, ${now})
  `;
  yield* sql`UPDATE membership SET role_id = ${id} WHERE role_id = ${role.id} AND scope = 'node'`;
  yield* sql`
    UPDATE token_grant SET role_id = ${id}
    WHERE role_id = ${role.id} AND scope = 'node' AND token_id IN (${liveTokens})
  `;
  yield* sql`
    UPDATE invite SET role_id = ${id} WHERE role_id = ${role.id} AND scope = 'node' AND ${openInvite}
  `;
});

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  yield* run(added);
  const roles = yield* sql`
    SELECT id, organisation_id, name, console_level, power_level, data_level,
      configuration_level, network_level, access_level, node_level
    FROM role ORDER BY created_at, id
  `.pipe(Rows.all(LevelledRow));
  yield* Effect.forEach(
    roles,
    Effect.fnUntraced(function* (role) {
      const held = cameTo(role);
      const inTenant = role.organisation_id !== null || TENANT_BUILT_INS.includes(role.id);
      const kept = inTenant ? tenantOnly(held) : held;
      if (kept.length < held.length && role.organisation_id === null) {
        yield* keepOnNode(role, held, now);
      }
      const stored = yield* Effect.orDie(encode(kept));
      yield* sql`UPDATE role SET permissions_json = ${stored} WHERE id = ${role.id}`;
    }),
    { concurrency: 1, discard: true },
  );
  yield* run(dropped);
});
