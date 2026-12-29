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

import type * as Lifecycle from "./OperationLifecycle.ts";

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
const encodeCheckpoint = Schema.encodeEffect(CheckpointJson);
const encodeWriters = Schema.encodeEffect(WritersJson);
const encodeEnvelope = Schema.encodeEffect(EnvelopeJson);
const encodeProblem = Schema.encodeEffect(Runtime.OperationProblem);

const Resolution = Schema.NullOr(Schema.Literals(["abandoning", "failed", "cancelled"]));

const OperationRow = Schema.Struct({
  id: Ids.OperationId,
  kind: Schema.String,
  actor: Access.Actor,
  state: Events.OperationState,
  scope: Events.EventScope,
  volumeId: Schema.NullOr(Ids.VolumeId),
  envelope: EnvelopeJson,
  resolution: Resolution,
  error: Schema.NullOr(Schema.String),
  createdAt: Schema.Int,
  finishedAt: Schema.NullOr(Schema.Int),
});

const StepRow = Schema.Struct({
  idx: Schema.Int,
  tag: Schema.String,
  state: Events.StepState,
  checkpoint: CheckpointJson,
  writers: WritersJson,
  attempts: Schema.Int,
  startedAt: Schema.NullOr(Schema.Int),
  finishedAt: Schema.NullOr(Schema.Int),
});
export type StepRecord = typeof StepRow.Type;

export interface OperationRecord extends Omit<typeof OperationRow.Type, "envelope" | "resolution"> {
  readonly phase: Lifecycle.State;
  readonly input: unknown;
  /** The rights the submitter needed, which a recovery needs again. */
  readonly requiredChecks: ReadonlyArray<RecordedCheck>;
  readonly steps: ReadonlyArray<StepRecord>;
}

export const phaseOf = ({
  state,
  resolution,
}: Pick<typeof OperationRow.Type, "state" | "resolution">): Lifecycle.State => {
  if (resolution === "abandoning") return { _tag: "abandoning" };
  if (resolution !== null)
    return { _tag: state === "running" ? "ending" : "blocked", failed: resolution === "failed" };
  return { _tag: state === "needs_attention" ? "attention" : state };
};

export const readOperation = Effect.fn("Journal.readOperation")(function* (
  operationId: Ids.OperationId,
) {
  const sql = yield* ReadSql;
  const found = yield* sql`
    SELECT id, kind, actor, state, scope, volume_id AS volumeId, input_json AS envelope, resolution,
      error, created_at AS createdAt, finished_at AS finishedAt
    FROM operation WHERE id = ${operationId}
  `.pipe(Rows.oneOption(OperationRow));
  if (Option.isNone(found)) return Option.none<OperationRecord>();
  const { envelope, resolution, ...row } = found.value;
  const steps = yield* sql`
    SELECT idx, tag, state, checkpoint_json AS checkpoint, writer_states_json AS writers, attempts,
      started_at AS startedAt, finished_at AS finishedAt
    FROM operation_step WHERE operation_id = ${operationId} ORDER BY idx
  `.pipe(Rows.all(StepRow));
  return Option.some<OperationRecord>({
    ...row,
    phase: phaseOf({ state: row.state, resolution }),
    input: envelope.input,
    requiredChecks: Arr.map(envelope.requiredChecks ?? [], recorded),
    steps,
  });
});

export const getOperation = (operationId: Ids.OperationId) =>
  Effect.flatMap(
    readOperation(operationId),
    Option.match({
      onNone: () => Effect.die(`operation ${operationId} vanished from the journal`),
      onSome: Effect.succeed,
    }),
  );

const IdRow = Schema.Struct({ id: Ids.OperationId });

export const listActive = ReadSql.use(
  (sql) => sql`SELECT id FROM operation WHERE finished_at IS NULL ORDER BY created_at, id`,
).pipe(Rows.all(IdRow), Effect.map(Arr.map((row) => row.id)));

/** The freezers of every operation that has not ended. */
export const listFreezers = ReadSql.use(
  (sql) => sql`
    SELECT s.writer_states_json AS writers FROM operation_step s
    JOIN operation o ON o.id = s.operation_id
    WHERE o.finished_at IS NULL
  `,
).pipe(
  Rows.all(Schema.Struct({ writers: WritersJson })),
  Effect.map((rows) =>
    rows.flatMap(({ writers }) => writers.flatMap(({ freezer }) => freezer ?? [])),
  ),
);

export interface OperationRefs {
  readonly volumeId?: Ids.VolumeId | undefined;
  readonly sourceBackupId?: Ids.BackupId | undefined;
  /**
   * A hash of what was asked for. While the operation runs, the same request (a lost reply, a
   * double click) is answered with it instead of starting another or failing busy.
   */
  readonly requestKey?: string | undefined;
}

/** The unfinished operation a request of `key` started, if any. */
export const runningOf = (key: string) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id FROM operation WHERE finished_at IS NULL AND request_key = ${key}
      ORDER BY created_at DESC LIMIT 1
    `.pipe(Rows.oneOption(IdRow), Effect.map(Option.map((row) => row.id))),
  );

/** Lets the same request start a new operation while this one still runs. */
export const forgetRequest = (operationId: Ids.OperationId) =>
  WriteSql.use(
    (sql) => sql`UPDATE operation SET request_key = NULL WHERE id = ${operationId}`,
  ).pipe(Effect.asVoid);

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
  const { id, refs = {}, input, requiredChecks = [], now } = operation;
  const envelope = yield* Effect.orDie(encodeEnvelope({ input, requiredChecks }));
  yield* sql`
    INSERT INTO operation
      (id, kind, actor, state, scope, volume_id, source_backup_id, request_key, input_json,
        created_at)
    VALUES (${id}, ${operation.kind}, ${operation.actor}, 'running', ${operation.scope},
      ${refs.volumeId ?? null}, ${refs.sourceBackupId ?? null}, ${refs.requestKey ?? null},
      ${envelope}, ${now})
  `;
  yield* recordTransition(id, "Submitted", "running", now);
  for (const [idx, step] of operation.steps.entries()) {
    const checkpoint = yield* Effect.orDie(encodeCheckpoint({ input: step.input }));
    yield* sql`
      INSERT INTO operation_step (operation_id, idx, tag, state, checkpoint_json)
      VALUES (${id}, ${idx}, ${step.tag}, 'waiting', ${checkpoint})
    `;
  }
});

export const isFinal = (state: Events.OperationState | Events.StepState) =>
  state === "done" || state === "failed" || state === "cancelled";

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

export const markStepFailed = Effect.fn("Journal.markStepFailed")(function* (
  operationId: Ids.OperationId,
  { idx, checkpoint }: StepRecord,
  failure: string,
  now: number,
  problem?: Runtime.OperationProblem,
) {
  const encoded = problem === undefined ? undefined : yield* Effect.orDie(encodeProblem(problem));
  yield* writeCheckpoint(operationId, idx, {
    ...checkpoint,
    failure,
    ...(encoded !== undefined && { problem: encoded }),
  });
  yield* setStepState(operationId, idx, "failed", now);
});

/** What the `operation` row keeps of a phase. */
export const storedPhase = (phase: Lifecycle.State) => {
  switch (phase._tag) {
    case "attention":
      return { state: "needs_attention", resolution: null } as const;
    case "abandoning":
      return { state: "running", resolution: "abandoning" } as const;
    case "ending":
    case "blocked":
      return {
        state: phase._tag === "ending" ? "running" : "needs_attention",
        resolution: phase.failed ? "failed" : "cancelled",
      } as const;
    case "running":
    case "done":
    case "failed":
    case "cancelled":
      return { state: phase._tag, resolution: null } as const;
  }
};

const recordTransition = (
  id: Ids.OperationId,
  event: Lifecycle.Event["_tag"] | "Submitted",
  phase: Lifecycle.State["_tag"],
  now: number,
) =>
  WriteSql.use(
    (sql) => sql`INSERT INTO operation_transition (operation_id, at, event, phase)
    VALUES (${id}, ${now}, ${event}, ${phase})`,
  );

/** Moves the operation on. Without an `error`, it keeps the one that brought it here. */
export const enter = Effect.fnUntraced(function* (
  current: OperationRecord,
  move: { readonly next: Lifecycle.State; readonly event: Lifecycle.Event["_tag"] },
  now: number,
  error?: string | null,
) {
  const { id } = current;
  const { next, event } = move;
  const sql = yield* WriteSql;
  const { state, resolution } = storedPhase(next);
  if (state === "failed" || state === "cancelled") {
    yield* sql`
      UPDATE operation_step SET state = 'cancelled', finished_at = ${now}
      WHERE operation_id = ${id} AND state NOT IN ('done', 'failed')
    `;
  }
  if (current.phase._tag !== next._tag || error !== undefined) {
    const kept = event === "Resume" || event === "WorkersStopped" || event === "Abandon";
    yield* sql`
      UPDATE operation SET state = ${state}, resolution = ${resolution},
        error = ${kept ? current.error : (error ?? null)},
        finished_at = ${isFinal(state) ? now : null}
      WHERE id = ${id}
    `;
  }
  yield* recordTransition(id, event, next._tag, now);
});

export const writeCheckpoint = Effect.fn("Journal.writeCheckpoint")(function* (
  operationId: Ids.OperationId,
  idx: number,
  checkpoint: StepCheckpoint,
) {
  const sql = yield* WriteSql;
  const json = yield* Effect.orDie(encodeCheckpoint(checkpoint));
  yield* sql`
    UPDATE operation_step SET checkpoint_json = ${json}
    WHERE operation_id = ${operationId} AND idx = ${idx}
  `;
});

export const writeWriters = Effect.fn("Journal.writeWriters")(function* (
  operationId: Ids.OperationId,
  idx: number,
  writers: ReadonlyArray<WriterState>,
) {
  const sql = yield* WriteSql;
  const json = yield* Effect.orDie(encodeWriters(writers));
  yield* sql`
    UPDATE operation_step SET writer_states_json = ${json}
    WHERE operation_id = ${operationId} AND idx = ${idx}
  `;
});

/** The encoded progress of the operation's first step with this tag. */
export const stepStateByTag = (operationId: Ids.OperationId, tag: string) =>
  ReadSql.use(
    (sql) => sql`
      SELECT checkpoint_json AS checkpoint FROM operation_step
      WHERE operation_id = ${operationId} AND tag = ${tag} ORDER BY idx LIMIT 1
    `,
  ).pipe(
    Rows.oneOption(Schema.Struct({ checkpoint: CheckpointJson })),
    Effect.map(Option.flatMap((row) => Option.fromNullishOr(row.checkpoint.state))),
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
