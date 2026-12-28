import { Access, Events, Ids, Runtime } from "@alloco/contract";
import { Freezer } from "@alloco/runtime/engine/EngineTypes.ts";
import { WorkerCheckpoint } from "@alloco/runtime/worker/WorkerRunner.ts";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { type RecordedCheck, recorded } from "#access/Authorizer.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

/** Shared-volume writer quiesced by a step and the target state cleanup restores it to. */
export const WriterState = Schema.Struct({
  writer: Ids.UnitId,
  quiesced: Schema.Literals(["stopped", "paused"]),
  resumeTo: Schema.Literals(["running", "paused", "stopped"]),
  /** What the step pauses: thawed as alloco starts, before the engine answers. */
  freezer: Schema.optionalKey(Freezer),
});
export type WriterState = typeof WriterState.Type;

const StepCheckpoint = Schema.Struct({
  input: Schema.Unknown,
  state: Schema.optionalKey(Schema.Unknown),
  worker: Schema.optionalKey(WorkerCheckpoint),
  failure: Schema.optionalKey(Schema.String),
  /** What the step has to tell whoever reads its output. */
  note: Schema.optionalKey(Schema.String),
  /** The encoded `Runtime.OperationProblem` of a refusal. */
  problem: Schema.optionalKey(Schema.Unknown),
});
export type StepCheckpoint = typeof StepCheckpoint.Type;

const Envelope = Schema.Struct({
  input: Schema.Unknown,
  requiredChecks: Access.Check.pipe(Schema.Array, Schema.optionalKey),
});

const CheckpointJson = Schema.fromJsonString(StepCheckpoint);
const WritersJson = WriterState.pipe(Schema.Array, Schema.fromJsonString);
const EnvelopeJson = Schema.fromJsonString(Envelope);
const encodeCheckpointJson = Schema.encodeEffect(CheckpointJson);
const encodeWritersJson = Schema.encodeEffect(WritersJson);
const encodeEnvelopeJson = Schema.encodeEffect(EnvelopeJson);

const encodeCheckpoint = (checkpoint: StepCheckpoint) =>
  Effect.orDie(encodeCheckpointJson(checkpoint));
const encodeWriters = (writers: ReadonlyArray<WriterState>) =>
  Effect.orDie(encodeWritersJson(writers));

const OperationRow = Schema.Struct({
  id: Ids.OperationId,
  kind: Schema.String,
  actor: Access.Actor,
  state: Events.OperationState,
  scope: Events.EventScope,
  volume_id: Schema.NullOr(Ids.VolumeId),
  input_json: EnvelopeJson,
  abandon_requested_at: Schema.NullOr(Schema.Int),
  error: Schema.NullOr(Schema.String),
  created_at: Schema.Int,
  finished_at: Schema.NullOr(Schema.Int),
});
const StepRow = Schema.Struct({
  idx: Schema.Int,
  tag: Schema.String,
  state: Events.StepState,
  checkpoint_json: CheckpointJson,
  writer_states_json: WritersJson,
  attempts: Schema.Int,
  deadline_at: Schema.NullOr(Schema.Int),
  started_at: Schema.NullOr(Schema.Int),
  finished_at: Schema.NullOr(Schema.Int),
});
const IdRow = Schema.Struct({ id: Ids.OperationId });

export interface StepRecord {
  readonly idx: number;
  readonly tag: string;
  readonly state: Events.StepState;
  readonly checkpoint: StepCheckpoint;
  readonly writers: ReadonlyArray<WriterState>;
  readonly attempts: number;
  readonly deadlineAt: number | null;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
}

export interface OperationRecord {
  readonly abandoning: boolean;
  readonly id: Ids.OperationId;
  readonly kind: string;
  readonly actor: Access.Actor;
  readonly state: Events.OperationState;
  readonly scope: Events.EventScope;
  readonly volumeId: Ids.VolumeId | null;
  readonly input: unknown;
  /** Immutable rights persisted at submit time and re-enforced on recovery. */
  readonly requiredChecks: ReadonlyArray<RecordedCheck>;
  readonly error: string | null;
  readonly createdAt: number;
  readonly finishedAt: number | null;
  readonly steps: ReadonlyArray<StepRecord>;
}

const toStep = (row: typeof StepRow.Type): StepRecord => ({
  idx: row.idx,
  tag: row.tag,
  state: row.state,
  checkpoint: row.checkpoint_json,
  writers: row.writer_states_json,
  attempts: row.attempts,
  deadlineAt: row.deadline_at,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
});

export const readOperation = Effect.fn("Journal.readOperation")(function* (
  operationId: Ids.OperationId,
) {
  const sql = yield* ReadSql;
  const found = yield* sql`
    SELECT id, kind, actor, state, scope, volume_id, input_json, abandon_requested_at, error, created_at, finished_at
    FROM operation WHERE id = ${operationId}
  `.pipe(Rows.oneOption(OperationRow));
  if (Option.isNone(found)) return Option.none<OperationRecord>();
  const row = found.value;
  const steps = yield* sql`
    SELECT idx, tag, state, checkpoint_json, writer_states_json, attempts, deadline_at,
      started_at, finished_at
    FROM operation_step WHERE operation_id = ${operationId} ORDER BY idx
  `.pipe(Rows.all(StepRow));
  return Option.some<OperationRecord>({
    id: row.id,
    kind: row.kind,
    actor: row.actor,
    state: row.state,
    scope: row.scope,
    volumeId: row.volume_id,
    abandoning: row.abandon_requested_at !== null,
    input: row.input_json.input,
    requiredChecks: Arr.map(row.input_json.requiredChecks ?? [], recorded),
    error: row.error,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    steps: Arr.map(steps, toStep),
  });
});

export const listActive = ReadSql.use(
  (sql) => sql`SELECT id FROM operation WHERE finished_at IS NULL ORDER BY created_at, id`,
).pipe(Rows.all(IdRow), Effect.map(Arr.map((row) => row.id)));

const WritersRow = Schema.Struct({ writer_states_json: WritersJson });

/** The freezers of every operation that has not ended. */
export const listFreezers = ReadSql.use(
  (sql) => sql`
    SELECT s.writer_states_json FROM operation_step s JOIN operation o ON o.id = s.operation_id
    WHERE o.finished_at IS NULL
  `,
).pipe(
  Rows.all(WritersRow),
  Effect.map(
    Arr.flatMap((row) =>
      Arr.flatMap(row.writer_states_json, ({ freezer }) =>
        freezer === undefined ? [] : [freezer],
      ),
    ),
  ),
);

export interface OperationRefs {
  readonly volumeId?: Ids.VolumeId | undefined;
  readonly sourceBackupId?: Ids.BackupId | undefined;
  readonly requestKey?: string | undefined;
}

export const insertOperation = Effect.fn("Journal.insertOperation")(function* (operation: {
  readonly id: Ids.OperationId;
  readonly kind: string;
  readonly actor: Access.Actor;
  readonly scope: Events.EventScope;
  readonly refs?: OperationRefs | undefined;
  readonly input: unknown;
  readonly requiredChecks?: ReadonlyArray<Access.Check> | undefined;
  readonly steps: ReadonlyArray<{ readonly tag: string; readonly input: unknown }>;
  readonly now: number;
}) {
  const sql = yield* WriteSql;
  const envelope = yield* Effect.orDie(
    encodeEnvelopeJson({ input: operation.input, requiredChecks: operation.requiredChecks ?? [] }),
  );
  const refs = operation.refs ?? {};
  yield* sql`
    INSERT INTO operation
      (id, kind, actor, state, scope, volume_id, source_backup_id, request_key, input_json,
        created_at)
    VALUES (${operation.id}, ${operation.kind}, ${operation.actor}, 'running', ${operation.scope}, ${refs.volumeId ?? null}, ${refs.sourceBackupId ?? null},
      ${refs.requestKey ?? null}, ${envelope}, ${operation.now})
  `;
  yield* Effect.forEach(
    operation.steps,
    (step, idx) =>
      Effect.flatMap(
        encodeCheckpoint({ input: step.input }),
        (checkpoint) => sql`
          INSERT INTO operation_step (operation_id, idx, tag, state, checkpoint_json)
          VALUES (${operation.id}, ${idx}, ${step.tag}, 'waiting', ${checkpoint})
        `,
      ),
    { concurrency: 1, discard: true },
  );
});

export const requestAbandon = (id: Ids.OperationId, now: number) =>
  WriteSql.use(
    (sql) => sql`
    UPDATE operation SET abandon_requested_at = ${now} WHERE id = ${id}
  `,
  ).pipe(Effect.asVoid);

const isFinal = (state: Events.OperationState | Events.StepState) =>
  state === "done" || state === "failed" || state === "cancelled";

/** Updates operation state only while `finished_at IS NULL` so terminal states cannot be reopened. */
export const setOperationState = (
  operationId: Ids.OperationId,
  state: Events.OperationState,
  error: string | null,
  now: number,
) =>
  WriteSql.use(
    (sql) => sql`
      UPDATE operation
      SET state = ${state}, error = ${error}, abandon_requested_at = NULL, finished_at = ${isFinal(state) ? now : null}
      WHERE id = ${operationId} AND finished_at IS NULL
    `,
  ).pipe(Effect.asVoid);

export const markStepRunning = (operationId: Ids.OperationId, idx: number, now: number) =>
  WriteSql.use(
    (sql) => sql`
      UPDATE operation_step
      SET state = 'running', attempts = attempts + 1, started_at = ${now}, finished_at = NULL
      WHERE operation_id = ${operationId} AND idx = ${idx}
    `,
  ).pipe(Effect.asVoid);

export const setStepState = (
  operationId: Ids.OperationId,
  idx: number,
  state: Events.StepState,
  now: number,
) =>
  WriteSql.use(
    (sql) => sql`
      UPDATE operation_step SET state = ${state}, finished_at = ${isFinal(state) ? now : null}
      WHERE operation_id = ${operationId} AND idx = ${idx}
    `,
  ).pipe(Effect.asVoid);

const encodeProblemJson = Schema.encodeEffect(Schema.fromJsonString(Runtime.OperationProblem));

export const markStepFailed = Effect.fn("Journal.markStepFailed")(function* (
  operationId: Ids.OperationId,
  idx: number,
  failure: string,
  now: number,
  problem?: Runtime.OperationProblem,
) {
  const sql = yield* WriteSql;
  const problemJson =
    problem === undefined ? null : yield* Effect.orDie(encodeProblemJson(problem));
  const checkpoint =
    problemJson === null
      ? sql`json_set(checkpoint_json, '$.failure', ${failure})`
      : sql`json_set(checkpoint_json, '$.failure', ${failure}, '$.problem', json(${problemJson}))`;
  yield* sql`
    UPDATE operation_step SET state = 'failed', finished_at = ${now}, checkpoint_json = ${checkpoint}
    WHERE operation_id = ${operationId} AND idx = ${idx}
  `;
});

export const cancelOpenSteps = (operationId: Ids.OperationId, now: number) =>
  WriteSql.use(
    (sql) => sql`
      UPDATE operation_step SET state = 'cancelled', finished_at = ${now}
      WHERE operation_id = ${operationId} AND state NOT IN ('done', 'failed')
    `,
  ).pipe(Effect.asVoid);

export const writeCheckpoint = Effect.fn("Journal.writeCheckpoint")(function* (
  operationId: Ids.OperationId,
  idx: number,
  checkpoint: StepCheckpoint,
) {
  const sql = yield* WriteSql;
  const json = yield* encodeCheckpoint(checkpoint);
  const deadlineAt =
    checkpoint.worker?.phase === "started" || checkpoint.worker?.phase === "timed_out"
      ? checkpoint.worker.deadlineAt
      : null;
  yield* sql`
    UPDATE operation_step SET checkpoint_json = ${json}, deadline_at = ${deadlineAt}
    WHERE operation_id = ${operationId} AND idx = ${idx}
  `;
});

export const writeWriters = Effect.fn("Journal.writeWriters")(function* (
  operationId: Ids.OperationId,
  idx: number,
  writers: ReadonlyArray<WriterState>,
) {
  const sql = yield* WriteSql;
  const json = yield* encodeWriters(writers);
  yield* sql`
    UPDATE operation_step SET writer_states_json = ${json}
    WHERE operation_id = ${operationId} AND idx = ${idx}
  `;
});

const StateRow = Schema.Struct({ checkpoint_json: CheckpointJson });

/**
 * Writes `stateJson` into `checkpoint_json.state` inside the caller's transaction so domain data
 * and step progress commit atomically (making a step crash-idempotent across replays).
 */
export const writeStepStateInTx = (operationId: Ids.OperationId, idx: number, stateJson: string) =>
  WriteSql.use(
    (sql) => sql`
      UPDATE operation_step
      SET checkpoint_json = json_set(checkpoint_json, '$.state', json(${stateJson}))
      WHERE operation_id = ${operationId} AND idx = ${idx}
    `,
  ).pipe(Effect.asVoid);

/** Returns the encoded `checkpoint_json.state` of the first step matching `tag` in `operationId`. */
export const stepStateByTag = (operationId: Ids.OperationId, tag: string) =>
  ReadSql.use((sql) =>
    sql`
      SELECT checkpoint_json FROM operation_step
      WHERE operation_id = ${operationId} AND tag = ${tag}
      ORDER BY idx LIMIT 1
    `.pipe(
      Rows.oneOption(StateRow),
      Effect.map(Option.flatMap((row) => Option.fromNullishOr(row.checkpoint_json.state))),
    ),
  );

export const currentStep = (operation: OperationRecord) =>
  Arr.findFirst(operation.steps, (step) => step.state !== "done");

export const changedEvent = (operation: OperationRecord, now: number): Events.EventDraft => ({
  type: "operation.changed",
  at: DateTime.makeUnsafe(now),
  scope: operation.scope,
  resourceId: operation.id,
  revision: null,
  data: {
    state: operation.state,
    currentStep: Option.getOrNull(Option.map(currentStep(operation), (step) => step.tag)),
    steps: Arr.map(operation.steps, (step) => ({ index: step.idx, state: step.state })),
  },
});
