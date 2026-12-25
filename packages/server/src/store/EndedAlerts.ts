import { Events, Ids } from "@alloco/contract";
import { alertChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import { ReadSql } from "./ReadSql.ts";

const OpenRow = Schema.Struct({ open: Schema.String });
const EndedRow = Schema.Struct({
  id: Ids.AlertId,
  kind: Events.AlertKind,
  scope: Schema.String,
  resolved_at: Schema.Int,
});

const decodeOpen = Schema.decodeUnknownEffect(Schema.Tuple([OpenRow]));
const decodeEnded = Schema.decodeUnknownEffect(Schema.Array(EndedRow));

export const during = Effect.fn("EndedAlerts.during")(function* <A, E, R>(
  change: Effect.Effect<A, E, R>,
): Effect.fn.Return<
  readonly [A, ReadonlyArray<Events.EventDraft>],
  E | SqlError.SqlError,
  R | ReadSql
> {
  const sql = yield* ReadSql;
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
