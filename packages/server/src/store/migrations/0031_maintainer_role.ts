import { Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Rows from "../Rows.ts";

/**
 * Seeds Maintainer, a built-in role for whoever looks after a server in someone else's
 * organisation: a friend's game server on the owner's node. It holds what Operator does, with the
 * server's settings, secrets, backups and private ports, and its members up to what they hold.
 *
 * Its ID and name are fixed, as every built-in role's are, and either may already be taken:
 * - The ID counter starts past the built-in roles, so the first ID one node minted may be this one,
 *   given to a role of its own. That role moves to a long ID, with whoever holds it.
 * - A role of the node's own, or of an organisation, may be called Maintainer already. It is
 *   renamed, so no list shows two roles of that name.
 *
 * Frozen as the catalog stood: a later change to the role ships as a migration of its own.
 */
const ID = "rol_00000000000000000000000008";
const NAME = "Maintainer";
const PERMISSIONS = [
  "console.read",
  "console.send",
  "power.control",
  "power.update",
  "files.read",
  "files.write",
  "backups.manage",
  "settings.read",
  "settings.write",
  "secrets.manage",
  "network.forward",
  "members.read",
  "members.manage",
];

const RoleRow = Schema.Struct({
  id: Schema.String,
  organisation_id: Schema.NullOr(Schema.String),
});

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

/** The tables that name a role, each by its `role_id`. */
const HOLDERS = ["membership", "invite", "token_grant"] as const;

const moveTaken = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const taken = yield* sql`SELECT id FROM role WHERE id = ${ID}`.pipe(
    Rows.all(Schema.Struct({ id: Schema.String })),
  );
  if (taken.length === 0) return;
  // Migrations run before the ID counter opens: the role gets a long ID, as 0029's did. The rows
  // that hold it follow it within this transaction, where foreign keys are checked at commit.
  const id = `rol_${yield* Ids.unprefixed()}`;
  yield* sql`PRAGMA defer_foreign_keys = ON`;
  yield* sql`UPDATE role SET id = ${id} WHERE id = ${ID}`;
  for (const table of HOLDERS) {
    yield* sql`UPDATE ${sql(table)} SET role_id = ${id} WHERE role_id = ${ID}`;
  }
  yield* Effect.logWarning(
    `A custom role held the ID of the built-in Maintainer role: it is now ${id}.`,
  );
});

const renameTaken = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const named = yield* sql`
    SELECT id, organisation_id FROM role WHERE name = ${NAME} AND deleted_at IS NULL ORDER BY id
  `.pipe(Rows.all(RoleRow));
  for (const role of named) {
    const names = yield* sql`
      SELECT name FROM role
      WHERE deleted_at IS NULL AND coalesce(organisation_id, '') = ${role.organisation_id ?? ""}
    `.pipe(Rows.all(Schema.Struct({ name: Schema.String })));
    const taken = new Set(names.map((row) => row.name));
    let name = `${NAME} (custom)`;
    for (let index = 2; taken.has(name); index++) name = `${NAME} (custom ${index})`;
    yield* sql`UPDATE role SET name = ${name} WHERE id = ${role.id}`;
    yield* Effect.logWarning(
      `A custom role was called ${NAME}, as a built-in role is now: it is now called ${name}.`,
    );
  }
});

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  yield* moveTaken;
  yield* renameTaken;
  const stored = yield* Effect.orDie(encode(PERMISSIONS));
  yield* sql`
    INSERT INTO role (id, organisation_id, name, permissions_json, created_at, updated_at)
    VALUES (${ID}, NULL, ${NAME}, ${stored}, ${now}, ${now})
  `;
});
