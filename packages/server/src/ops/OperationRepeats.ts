/**
 * A request repeated while its operation still runs (a lost reply, a double click, a retry after
 * a timeout) answers with that operation instead of starting another or failing busy.
 */
import { Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

/** An identical request's operation is still running; the repeat returns that operation. */
export class AlreadyRunning extends Schema.TaggedError<AlreadyRunning>()("AlreadyRunning", {
  operationId: Ids.OperationId,
}) {}

const isAlreadyRunning = Schema.is(AlreadyRunning);

const OperationRow = Schema.Struct({ id: Ids.OperationId });

/** The unfinished operation a request of `key` started, if any. */
export const runningOf = (key: string) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id FROM operation WHERE finished_at IS NULL AND request_key = ${key}
      ORDER BY created_at DESC LIMIT 1
    `.pipe(Rows.oneOption(OperationRow), Effect.map(Option.map((row) => row.id))),
  );

/**
 * Fails with `AlreadyRunning` when an operation of `key` (`refs.requestKey`: a hash of the request's
 * kind, subject and canonical payload) is unfinished; run it as a submission's
 * `beforeInsert` so the check and the insert share one transaction.
 */
export const answerRepeat = (key: string) =>
  Effect.flatMap(runningOf(key), (found) =>
    Option.isSome(found)
      ? Effect.fail(AlreadyRunning.make({ operationId: found.value }))
      : Effect.void,
  );

/** Lets the same request start a new operation while `operation` still runs. */
export const forget = (operation: Ids.OperationId) =>
  WriteSql.use((sql) => sql`UPDATE operation SET request_key = NULL WHERE id = ${operation}`).pipe(
    Effect.asVoid,
  );

/** Answers a repeat with the operation it repeats. */
export const orRunning = <A, E, R>(submitted: Effect.Effect<A, E | AlreadyRunning, R>) =>
  Effect.catchIf(submitted, isAlreadyRunning, (running) => Effect.succeed(running.operationId));
