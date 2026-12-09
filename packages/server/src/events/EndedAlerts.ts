/**
 * The alerts a change ended without saying so. Deleting what an alert is about or filed under, or
 * revoking a share a late dependency came through, ends the alert in a trigger of the row itself
 * (migration 0004): by whichever path, and with no event. A change that can fire one runs through
 * `during`, which names each alert it ended for the commit to publish.
 */
import { Events, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient, type SqlError } from "effect/sql";

import { alertChanged } from "./Drafts.ts";

const OpenRow = Schema.Struct({ open: Schema.String });
const EndedRow = Schema.Struct({
  id: Ids.AlertId,
  kind: Events.AlertKind,
  scope: Schema.String,
  resolved_at: Schema.Int,
});

const decodeOpen = Schema.decodeUnknownEffect(Schema.Tuple([OpenRow]));
const decodeEnded = Schema.decodeUnknownEffect(Schema.Array(EndedRow));

/**
 * Runs `change` inside the caller's transaction and returns, beside its result, one
 * `alert.changed` for each alert that was open before it and is resolved after. Nothing in
 * `change` may resolve an alert and publish that itself: it would be told twice.
 */
export const during = Effect.fn("EndedAlerts.during")(function* <A, E, R>(
  change: Effect.Effect<A, E, R>,
): Effect.fn.Return<
  readonly [A, ReadonlyArray<Events.EventDraft>],
  E | SqlError.SqlError,
  R | SqlClient.SqlClient
> {
  const sql = yield* SqlClient.SqlClient;
  const [{ open }] = yield* Effect.flatMap(
    sql`SELECT json_group_array(id) AS open FROM alert WHERE resolved_at IS NULL`,
    (rows) => Effect.orDie(decodeOpen(rows)),
  );
  const result = yield* change;
  if (open === "[]") return [result, []];
  const ended = yield* Effect.flatMap(
    sql`
      SELECT id, kind, scope, resolved_at FROM alert
      WHERE resolved_at IS NOT NULL AND id IN (SELECT value FROM json_each(${open}))
      ORDER BY id
    `,
    (rows) => Effect.orDie(decodeEnded(rows)),
  );
  const events = Arr.map(ended, (alert) =>
    alertChanged({ ...alert, state: "resolved", at: alert.resolved_at }),
  );
  return [result, events];
});
