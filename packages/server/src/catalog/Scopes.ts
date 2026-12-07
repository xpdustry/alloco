import { Access, type Events, Ids } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import type { Authorizer } from "#access/Authorizer.ts";
import * as Rows from "#store/Rows.ts";

const ReceiverRow = Schema.Struct({ receiving_organisation_id: Ids.OrgId });

/** Removes memberships, token grants, pending invites, and active shares on a deleted scope and returns `rights.changed` events. */
export const endScope = Effect.fn("Scopes.endScope")(function* (
  authorizer: Authorizer["Service"],
  place: { readonly scope: Access.Scope; readonly id: Ids.ProjectId | Ids.UnitId },
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const { scope } = place;
  yield* sql`DELETE FROM memberships WHERE scope = ${scope}`;
  yield* sql`DELETE FROM token_grants WHERE scope = ${scope}`;
  yield* sql`
    UPDATE invites SET withdrawn_at = ${now}
    WHERE scope = ${scope} AND used_at IS NULL AND withdrawn_at IS NULL
  `;
  const revoked = yield* sql`
    UPDATE shares SET revoked_at = ${now} WHERE scope = ${scope} AND revoked_at IS NULL
    RETURNING receiving_organisation_id
  `.pipe(Rows.all(ReceiverRow));
  const sourceRights = yield* authorizer.invalidateAllowances({ scope, resourceId: place.id });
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
