/** A unit's past runs, and the console lines each of them has. */
import { Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";

const RunRow = Schema.Struct({
  ...Runtime.UnitRun.fields,
  startedAt: Schema.DateTimeUtcFromMillis,
  exitedAt: Schema.NullOr(Schema.DateTimeUtcFromMillis),
  hasLogs: Schema.BooleanFromBit,
});

const RangeRow = Schema.Struct({
  firstSeq: Schema.NullOr(Schema.Int),
  lastSeq: Schema.NullOr(Schema.Int),
});

export const list = (
  principal: Principal,
  unitId: Ids.UnitId,
  { before, limit }: { readonly before?: Ids.RunId | undefined; readonly limit: number },
) =>
  Authorizer.use((authorizer) =>
    authorizer.read(
      principal,
      Effect.fn("RunHistory.list")(function* (viewer) {
        yield* viewer.require("power.read", { unit: unitId });
        const sql = yield* ReadSql;
        const older =
          before === undefined
            ? sql`1 = 1`
            : sql`(started_at, id) < (
              SELECT started_at, id FROM run WHERE id = ${before} AND unit_id = ${unitId}
            )`;
        const rows = yield* sql`
        SELECT id, started_at AS "startedAt", exited_at AS "exitedAt", exit_code AS "exitCode",
          CASE cause WHEN 'after OOM' THEN 'oom' ELSE replace(cause, ' ', '_') END AS cause,
          first_seq IS NOT NULL AS "hasLogs", first_seq AS "firstSeq"
        FROM run WHERE unit_id = ${unitId} AND ${older}
        ORDER BY started_at DESC, id DESC LIMIT ${limit + 1}
      `.pipe(Rows.all(RunRow));
        const runs = Arr.take(rows, limit);
        return { runs, nextBefore: rows.length > limit ? (runs.at(-1)?.id ?? null) : null };
      }),
    ),
  );

/**
 * The console lines of a run, `null` if it recorded none. One that ended unseen, as across a
 * restart, goes up to the start of the next.
 */
export const logRange = (principal: Principal, unitId: Ids.UnitId, runId: Ids.RunId) =>
  Authorizer.use((authorizer) =>
    authorizer.read(
      principal,
      Effect.fn("RunHistory.logRange")(function* (viewer) {
        yield* viewer.require("console.read", { unit: unitId });
        const sql = yield* ReadSql;
        const { firstSeq, lastSeq } = yield* sql`
        SELECT r.first_seq AS "firstSeq", CASE WHEN r.exited_at IS NULL THEN NULL ELSE
          max(r.first_seq - 1, coalesce(r.last_seq, (
            SELECT later.first_seq - 1 FROM run later
            WHERE later.unit_id = r.unit_id AND later.first_seq IS NOT NULL
              AND CAST(later.engine_started_at AS INTEGER) > CAST(r.engine_started_at AS INTEGER)
            ORDER BY CAST(later.engine_started_at AS INTEGER) LIMIT 1
          )))
        END AS "lastSeq"
        FROM run r WHERE r.id = ${runId} AND r.unit_id = ${unitId}
      `.pipe(Rows.oneOr(RangeRow, () => NotFound.make({ resource: runId })));
        return firstSeq === null ? null : { firstSeq, lastSeq };
      }),
    ),
  );
