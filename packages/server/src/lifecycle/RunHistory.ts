/** Paginated unit run history and per-run console log sequence ranges. */
import { Ids, type Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { Authorizer, type ReadFailure, type Seen } from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { NotFound } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

import type * as Decisions from "./reconciler/Decisions.ts";

interface Page {
  readonly runs: ReadonlyArray<Runtime.UnitRun>;
  readonly nextBefore: Ids.RunId | null;
}

/** Console `seq` bounds for a run; `lastSeq: null` reads through the newest line. */
export interface LogRange {
  readonly firstSeq: number;
  readonly lastSeq: number | null;
}

interface Shape {
  readonly list: (
    principal: Principal,
    unitId: Ids.UnitId,
    page: { readonly before?: Ids.RunId | undefined; readonly limit: number },
  ) => Effect.Effect<Seen<Page>, ReadFailure<Forbidden | NotFound>>;
  /** Returns the console sequence range for `runId`, or `null` if no console start was recorded. */
  readonly logRange: (
    principal: Principal,
    unitId: Ids.UnitId,
    runId: Ids.RunId,
  ) => Effect.Effect<Seen<LogRange | null>, ReadFailure<Forbidden | NotFound>>;
}

export class RunHistory extends Context.Service<RunHistory, Shape>()(
  "alloco/lifecycle/RunHistory",
) {}

const CAUSES: { readonly [C in Decisions.RunCause]: Runtime.RunCause } = {
  crash: "crash",
  "after OOM": "oom",
  "planned stop": "planned_stop",
  "manual stop": "manual_stop",
  "engine restart": "engine_restart",
  unknown: "unknown",
};
const isStoredCause = (cause: string): cause is Decisions.RunCause => Object.hasOwn(CAUSES, cause);

const RunRow = Schema.Struct({
  id: Ids.RunId,
  started_at: Schema.Int,
  exited_at: Schema.NullOr(Schema.Int),
  exit_code: Schema.NullOr(Schema.Int),
  cause: Schema.NullOr(Schema.String),
  first_seq: Schema.NullOr(Schema.Int),
});

const RangeRow = Schema.Struct({
  first_seq: Schema.NullOr(Schema.Int),
  last_seq: Schema.NullOr(Schema.Int),
});

const runOf = (row: typeof RunRow.Type): Runtime.UnitRun => ({
  id: row.id,
  startedAt: DateTime.makeUnsafe(row.started_at),
  exitedAt: row.exited_at === null ? null : DateTime.makeUnsafe(row.exited_at),
  exitCode: row.exit_code,
  cause: row.cause === null ? null : isStoredCause(row.cause) ? CAUSES[row.cause] : "unknown",
  hasLogs: row.first_seq !== null,
  firstSeq: row.first_seq,
});

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;

  const list: Shape["list"] = (principal, unitId, page) =>
    authorizer.read(
      principal,
      Effect.fn("RunHistory.list")(function* (viewer) {
        yield* viewer.require("power.read", { unit: unitId });
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql`
          SELECT id, started_at, exited_at, exit_code, cause, first_seq
          FROM run
          WHERE ${sql.and([
            sql`unit_id = ${unitId}`,
            page.before === undefined
              ? sql`1 = 1`
              : sql`(started_at, id) < (
                  SELECT started_at, id FROM run WHERE id = ${page.before} AND unit_id = ${unitId}
                )`,
          ])}
          ORDER BY started_at DESC, id DESC LIMIT ${page.limit + 1}
        `.pipe(Rows.all(RunRow));
        const runs = Arr.map(Arr.take(rows, page.limit), runOf);
        const last = Arr.last(runs);
        return {
          runs,
          nextBefore: rows.length > page.limit && Option.isSome(last) ? last.value.id : null,
        };
      }),
    );

  /**
   * Open runs read through the newest line. Closed runs stop at their drained `lastSeq`, or at
   * the next run's start if they ended unseen (e.g. across a restart).
   */
  const logRange: Shape["logRange"] = (principal, unitId, runId) =>
    authorizer.read(
      principal,
      Effect.fn("RunHistory.logRange")(function* (viewer) {
        yield* viewer.require("console.read", { unit: unitId });
        const sql = yield* SqlClient.SqlClient;
        const row = yield* sql`
          SELECT r.first_seq, CASE WHEN r.exited_at IS NULL THEN NULL ELSE
            max(r.first_seq - 1, coalesce(r.last_seq, (
              SELECT later.first_seq - 1 FROM run later
              WHERE later.unit_id = r.unit_id AND later.first_seq IS NOT NULL
                AND CAST(later.engine_started_at AS INTEGER) > CAST(r.engine_started_at AS INTEGER)
              ORDER BY CAST(later.engine_started_at AS INTEGER) LIMIT 1
            )))
          END AS last_seq
          FROM run r WHERE r.id = ${runId} AND r.unit_id = ${unitId}
        `.pipe(Rows.oneOr(RangeRow, () => NotFound.make({ resource: runId })));
        return row.first_seq === null ? null : { firstSeq: row.first_seq, lastSeq: row.last_seq };
      }),
    );

  return RunHistory.of({ list, logRange });
});

export const layer = Layer.effect(RunHistory, make);
