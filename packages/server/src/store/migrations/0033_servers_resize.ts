import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Rows from "../Rows.ts";

/**
 * Changing a server's CPU, memory and process limits takes `servers.resize`, where editing its
 * settings did: limits spend the organisation's budget, and the rest of the settings do not.
 *
 * - A role that edits settings resizes as it did: it holds `servers.resize` too. Its owner can
 *   take it away now, alone.
 * - Maintainer does not: it is for looking after someone else's servers, and what spends their
 *   budget was always to stay the owner's.
 * - A token granted settings on a place, with no role, holds `servers.resize` there too: by name,
 *   or by `console.exec`, which brings them. One that follows a role holds what the role does.
 *
 * Frozen as the catalog stood: a later change to it must not rewrite what a grant of this time held.
 */
const WRITE = "settings.write";
const EXEC = "console.exec";
const RESIZE = "servers.resize";
const MAINTAINER_ROLE_ID = "rol_00000000000000000000000008";

/** The catalog's order, which roles are stored in. */
const ORDER = [
  "console.read",
  "console.send",
  "console.exec",
  "status.read",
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
  "servers.resize",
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

const RoleRow = Schema.Struct({
  id: Schema.String,
  permissions_json: Schema.fromJsonString(Schema.Array(Schema.String)),
});

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

const inOrder = (held: ReadonlyArray<string>) =>
  held.toSorted((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A deleted role grants nothing: it is left as it was.
  const roles = yield* sql`
    SELECT id, permissions_json FROM role WHERE deleted_at IS NULL AND id <> ${MAINTAINER_ROLE_ID}
  `.pipe(Rows.all(RoleRow));
  for (const role of roles) {
    const held = role.permissions_json;
    if (!held.includes(WRITE) || held.includes(RESIZE)) continue;
    const stored = yield* Effect.orDie(encode(inOrder([...held, RESIZE])));
    yield* sql`UPDATE role SET permissions_json = ${stored} WHERE id = ${role.id}`;
  }
  yield* sql`
    INSERT OR IGNORE INTO token_grant (token_id, scope, permission, created_at)
    SELECT token_id, scope, ${RESIZE}, created_at FROM token_grant
    WHERE permission IN (${WRITE}, ${EXEC})
  `;
});
