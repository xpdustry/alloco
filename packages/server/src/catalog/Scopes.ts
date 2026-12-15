import { Access, type Events, Ids } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { rightsChanged } from "#access/Authorizer.ts";
import * as Rows from "#store/Rows.ts";

const ReceiverRow = Schema.Struct({ receiving_organisation_id: Ids.OrgId });

/**
 * Removes memberships, token grants, pending invites, and active shares on a deleted scope and
 * returns `rights.changed` events. An invite that also joins other places ends whole.
 */
export const endScope = Effect.fn("Scopes.endScope")(function* (
  place: { readonly scope: Access.TenantScope; readonly id: Ids.ProjectId | Ids.UnitId },
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const { scope } = place;
  yield* sql`DELETE FROM membership WHERE scope = ${scope}`;
  yield* sql`DELETE FROM token_grant WHERE scope = ${scope}`;
  yield* sql`
    UPDATE invite SET withdrawn_at = ${now}
    WHERE used_at IS NULL AND withdrawn_at IS NULL
      AND (scope = ${scope} OR ${scope} IN (SELECT value FROM json_each(additional_scopes_json)))
  `;
  const revoked = yield* sql`
    UPDATE share SET revoked_at = ${now} WHERE scope = ${scope} AND revoked_at IS NULL
    RETURNING receiving_organisation_id
  `.pipe(Rows.all(ReceiverRow));
  const sourceRights = yield* rightsChanged({ scope, resourceId: place.id });
  const receivers = [...new Set(revoked.map((row) => row.receiving_organisation_id))];
  const receiverRights: ReadonlyArray<Events.EventDraft> = receivers.map((org) => ({
    type: "rights.changed",
    at: DateTime.makeUnsafe(now),
    scope: Access.orgScope(org),
    resourceId: null,
    revision: null,
    data: {},
  }));
  return [sourceRights, ...receiverRights];
});
