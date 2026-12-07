import { Access, type Events, type Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Rows from "#store/Rows.ts";

import * as CanonicalRequest from "./CanonicalRequest.ts";

export interface RightsChange {
  readonly scope: Events.EventScope;
  readonly resourceId: string;
  /** Limits invalidation to one holder; when both are omitted, invalidates every allowance referencing `scope`, its descendants, or `resourceId`. */
  readonly tokenId?: Ids.TokenId | undefined;
  readonly personId?: Ids.PersonId | undefined;
}

const isScope = Schema.is(Access.Scope);

/** Collects IDs at or below `scope` (including tombstoned rows) plus `resourceId` to match against stored allowance JSON. */
const affectedIds = Effect.fn("Allowances.affectedIds")(function* (change: RightsChange) {
  const own = [change.resourceId];
  if (!isScope(change.scope)) return own;
  const place = Access.parseScope(change.scope);
  const sql = yield* SqlClient.SqlClient;
  const below =
    place.kind === "unit"
      ? []
      : place.kind === "project"
        ? yield* sql`
            SELECT id FROM units WHERE project_id = ${place.id}
            UNION ALL SELECT id FROM volumes WHERE project_id = ${place.id}
          `.pipe(Rows.ids)
        : yield* sql`
            SELECT id FROM projects WHERE organisation_id = ${place.id}
            UNION ALL SELECT u.id FROM units u JOIN projects p ON p.id = u.project_id
              WHERE p.organisation_id = ${place.id}
            UNION ALL SELECT v.id FROM volumes v JOIN projects p ON p.id = v.project_id
              WHERE p.organisation_id = ${place.id}
          `.pipe(Rows.ids);
  return Arr.dedupe([...own, place.id, ...Arr.map(below, (row) => row.id)]);
});

/** Deletes invalidated session allowances inside the caller's transaction and returns the matching `rights.changed` event. */
export const invalidate = Effect.fn("Allowances.invalidate")(function* (change: RightsChange) {
  const sql = yield* SqlClient.SqlClient;
  const holders = Arr.filter(
    [
      change.tokenId === undefined ? undefined : sql`token_id = ${change.tokenId}`,
      change.personId === undefined ? undefined : sql`person_id = ${change.personId}`,
    ],
    (filter) => filter !== undefined,
  );
  if (Arr.isReadonlyArrayNonEmpty(holders)) {
    yield* sql`DELETE FROM session_allowances WHERE ${sql.and(holders)}`;
  } else {
    const affected = yield* affectedIds(change);
    const ids = yield* CanonicalRequest.encode(affected);
    yield* sql`
      DELETE FROM session_allowances
      WHERE EXISTS (
        SELECT 1 FROM json_each(${ids}) affected
        WHERE instr(targets_json, affected.value) > 0
          OR instr(constraints_json, affected.value) > 0
      )
    `;
  }
  const now = yield* Clock.currentTimeMillis;
  const event: Events.EventDraft = {
    type: "rights.changed",
    at: DateTime.makeUnsafe(now),
    scope: change.scope,
    resourceId: change.resourceId,
    revision: null,
    data: {},
  };
  return event;
});
