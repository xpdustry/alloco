import { Events, Ids } from "@alloco/contract";
import { alertChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ReadSql } from "./ReadSql.ts";
import * as Rows from "./Rows.ts";

const OpenRow = Schema.Struct({ open: Schema.String });
const EndedRow = Schema.Struct({
  id: Ids.AlertId,
  kind: Events.AlertKind,
  scope: Schema.String,
  at: Schema.Int,
});

/** Runs `change`, and answers it with the events of the alerts its triggers resolved. */
export const during = Effect.fn("EndedAlerts.during")(function* <A, E, R>(
  change: Effect.Effect<A, E, R>,
) {
  const sql = yield* ReadSql;
  const { open } =
    yield* sql`SELECT json_group_array(id) AS open FROM alert WHERE resolved_at IS NULL`.pipe(
      Rows.one(OpenRow),
    );
  const result = yield* change;
  const ended = yield* sql`
    SELECT id, kind, scope, resolved_at AS at FROM alert
    WHERE resolved_at IS NOT NULL AND id IN (SELECT value FROM json_each(${open})) ORDER BY id
  `.pipe(Rows.all(EndedRow));
  const events = Arr.map(ended, (alert) => alertChanged({ ...alert, state: "resolved" }));
  return [result, events] as const;
});
