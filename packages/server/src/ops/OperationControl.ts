import { Access, type Events, type HistoryVerbs, Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import { VolumeStartLocks } from "@alloco/core/locks/VolumeStartLocks.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { Forbidden } from "#access/AccessErrors.ts";
import type { SystemAction } from "#access/ActionTargets.ts";
import { type Check, type RunFailure, Authorizer } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound, type StoreFailure } from "#store/StoreErrors.ts";
import type { Tx } from "#store/WriteSql.ts";

import * as Holds from "./Holds.ts";
import * as Initiated from "./InitiatedOperations.ts";
import * as Journal from "./Journal.ts";
import * as Locks from "./Locks.ts";
import { OperationBusy, OperationNotRecoverable } from "./OperationErrors.ts";
import { notFound, type OperationExecution, within } from "./OperationExecution.ts";
import { fileHistory } from "./OperationHistory.ts";
import * as Lifecycle from "./OperationLifecycle.ts";
import type { Shape as Runner } from "./OperationRunner.ts";
import * as StepDefinitions from "./StepDefinitions.ts";

export interface Submission<E = never, S extends StepDefinitions.Spec = StepDefinitions.AllSpecs> {
  readonly kind: string;
  readonly scope: Events.EventScope;
  readonly steps: ReadonlyArray<StepDefinitions.Definition<S>>;
  readonly locks?: ReadonlyArray<Locks.ResourceLockKey> | undefined;
  readonly requiredChecks?: ReadonlyArray<Check> | undefined;
  readonly refs?: Journal.OperationRefs | undefined;
  readonly input?: unknown;
  readonly autoRun?: boolean | undefined;
  readonly beforeInsert?:
    | ((actor: PrincipalLoader.Actor, operationId: Ids.OperationId) => Effect.Effect<void, E, Tx>)
    | undefined;
  readonly history?:
    | { readonly verb: HistoryVerbs.Verb; readonly detail: Readonly<Record<string, string>> }
    | undefined;
  readonly afterInsert?:
    | ((operationId: Ids.OperationId) => Effect.Effect<ReadonlyArray<Events.EventDraft>, E, Tx>)
    | undefined;
}

export interface RecordedOperation {
  readonly events: ReadonlyArray<Events.EventDraft>;
  readonly hotUpdates: ReadonlyArray<Effect.Effect<void>>;
}

export const NOTHING_RECORDED: RecordedOperation = { events: [], hotUpdates: [] };

export type RecoveryDecision = "retry" | "abandon";

export type RecoverFailure =
  | RunFailure<NotFound | OperationNotRecoverable | Forbidden>
  | StoreFailure;

const isAccessAction = Schema.is(Access.Action);
const NODE_ADMIN: Check = { action: "node.settings.update", targets: {} };

const encodeHistoryDetail = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

const RecoveryDetail = Schema.Struct({
  decision: Schema.Literals(["retry", "abandon"]),
  step: Schema.Int,
  tag: Schema.NullOr(Schema.String),
});

const encodeRecoveryJson = Schema.encodeEffect(Schema.fromJsonString(RecoveryDetail));
const encodeRecovery = (detail: typeof RecoveryDetail.Type) =>
  Effect.orDie(encodeRecoveryJson(detail));

const BuildOperation = Schema.Struct({ operation_id: Ids.OperationId });

interface RecoveryProof {
  readonly actor: PrincipalLoader.Caller;
  readonly operation: Journal.OperationRecord;
}

const checksForSubmit = <E>(
  action: Access.Action | SystemAction,
  targets: Access.Targets,
  submission: Submission<E, StepDefinitions.Spec>,
): ReadonlyArray<Access.Check> => {
  const list: Array<Access.Check> = [
    ...(isAccessAction(action) ? [{ action, targets }] : []),
    ...(submission.requiredChecks ?? []),
  ];
  return list.length === 0 ? [NODE_ADMIN] : list;
};

type Shape = Runner<StepDefinitions.Spec>;

export const makeOperationControl = Effect.fnUntraced(function* (exec: OperationExecution) {
  const startLocks = yield* VolumeStartLocks;
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;

  const create = Effect.fn("OperationRunner.create")(function* <E>(
    actor: PrincipalLoader.Actor,
    requiredChecks: ReadonlyArray<Access.Check>,
    submission: Submission<E, StepDefinitions.Spec>,
  ) {
    const id = yield* Ids.make("op");
    if (submission.beforeInsert !== undefined) yield* submission.beforeInsert(actor, id);
    const now = yield* Clock.currentTimeMillis;
    yield* Journal.insertOperation({
      id,
      kind: submission.kind,
      actor: PrincipalLoader.actorKey(actor),
      scope: submission.scope,
      refs: submission.refs,
      input: submission.input ?? {},
      requiredChecks,
      steps: submission.steps,
      now,
    });
    yield* Locks.acquire(id, submission.locks ?? [], now);
    const written = submission.afterInsert === undefined ? [] : yield* submission.afterInsert(id);
    const history = submission.history;
    const filed =
      history === undefined
        ? []
        : [
            yield* Effect.flatMap(Effect.orDie(encodeHistoryDetail(history.detail)), (detail) =>
              fileHistory(actor, { id, scope: submission.scope }, history.verb, detail, now),
            ),
          ];
    const { events } = yield* exec.announced(id, now);
    const held = yield* Holds.changes(id, now);
    return {
      result: id,
      events: [...written, ...filed, ...events, ...held.events],
      hotUpdates: [
        exec.announceHolds(held.units),
        Initiated.started(id),
        ...(submission.autoRun === false ? [] : [exec.fork(id)]),
      ],
    };
  });

  const submit: Shape["submit"] = (principal, action, targets, submission, underStartBarrier) => {
    const requiredChecks = checksForSubmit(action, targets, submission);
    const commit = authorizer.run(
      principal,
      action,
      targets,
      (proof) => create(proof.actor, requiredChecks, submission),
      { additionalChecks: submission.requiredChecks },
    );
    return startLocks.withVolumes(
      Locks.volumesOf(submission.locks ?? []),
      underStartBarrier?.(commit) ?? commit,
    );
  };

  const submitSystem: Shape["submitSystem"] = (reason, action, targets, submission) => {
    const requiredChecks = checksForSubmit(action, targets, submission);
    return startLocks
      .tryVolumes(
        Locks.volumesOf(submission.locks ?? []),
        authorizer.runSystem(reason, action, targets, (proof) =>
          create(proof.actor, requiredChecks, submission),
        ),
      )
      .pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => OperationBusy.make({ locks: [...(submission.locks ?? [])] }),
            onSome: Effect.succeed,
          }),
        ),
      );
  };

  const adopt = Effect.fn("OperationRunner.adopt")(function* (operationId: Ids.OperationId) {
    if (yield* FiberMap.has(exec.fibers, operationId)) return false;
    const operation = yield* readDb.read(exec.readOrDie(operationId));
    if (operation.phase._tag === "blocked") {
      yield* exec.transition(operationId, { _tag: "Resume" });
      yield* exec.fork(operationId);
      return true;
    }
    if (operation.state === "running") {
      yield* exec.fork(operationId);
      return true;
    }
    const dirty = Arr.filter(operation.steps, (step) => step.writers.length > 0);
    if (dirty.length === 0) return false;
    const token = yield* exec.claimDrive(operationId);
    if (token === undefined) return false;
    const cleaned = yield* Deferred.make<void>();
    yield* Background.run(
      exec.fibers,
      operationId,
    )(
      Effect.gen(function* () {
        yield* Effect.forEach(dirty, (step) => exec.cleanup(operationId, step.idx, "resume"), {
          concurrency: 1,
          discard: true,
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) => Effect.logError("operation cleanup stopped", cause),
          ),
          Effect.ensuring(Deferred.succeed(cleaned, undefined)),
        );
        if ((yield* exec.settleDrive(operationId, token)) === "loop") {
          yield* exec
            .driveLoop(operationId, token)
            .pipe(Spans.ownTrace("OperationRunner.driveLoop"));
        }
      }).pipe(
        Effect.onInterrupt(() => exec.clearDrive(operationId, token)),
        within(operationId),
      ),
    );
    yield* Deferred.await(cleaned);
    return false;
  });

  const resumeAll: Shape["resumeAll"] = Effect.gen(function* () {
    const active = yield* readDb.read(Journal.listActive);
    const adopted = yield* Effect.forEach(
      active,
      (id) =>
        adopt(id).pipe(
          Effect.map((running) => (running ? Option.some(id) : Option.none())),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) =>
              Effect.as(Effect.logError("operation could not be resumed", cause), Option.none()),
          ),
          within(id),
        ),
      { concurrency: 1 },
    );
    return Arr.getSomes(adopted);
  });

  const recordRecovery = Effect.fn("OperationRunner.recordRecovery")(function* (
    actor: PrincipalLoader.Actor,
    operation: Journal.OperationRecord,
    stepIdx: number,
    decision: RecoveryDecision,
    now: number,
  ) {
    const tag = Arr.findFirst(operation.steps, (step) => step.idx === stepIdx).pipe(
      Option.map((step) => step.tag),
      Option.getOrNull,
    );
    const detail = yield* encodeRecovery({ decision, step: stepIdx, tag });
    return yield* fileHistory(actor, operation, "operation.recovered", detail, now);
  });

  const recoverIn = Effect.fn("OperationRunner.recoverIn")(function* (
    { actor, operation }: RecoveryProof,
    decision: RecoveryDecision,
    now: number,
  ) {
    const operationId = operation.id;
    const step = Arr.findFirst(
      operation.steps,
      (candidate) => candidate.state === "needs_attention",
    );
    if (!Lifecycle.recoveryOf(operation).includes(decision)) {
      return yield* OperationNotRecoverable.make({ operationId, state: operation.state });
    }
    const move = yield* Lifecycle.plan(operation, {
      _tag: decision === "retry" ? "Retry" : "Abandon",
    });
    if (move._tag === "Stayed") {
      return yield* OperationNotRecoverable.make({ operationId, state: operation.state });
    }
    const stepIdx = Option.orElse(step, () =>
      Arr.findFirst(
        operation.steps,
        (candidate) => candidate.state === "cancelled" || candidate.state === "failed",
      ),
    ).pipe(Option.match({ onNone: () => 0, onSome: (value) => value.idx }));
    yield* Journal.enter(operation, move, now);
    if (move.next._tag === "running") {
      yield* Journal.setStepState(operationId, stepIdx, "waiting", now);
    }
    const { events } = yield* exec.announced(operationId, now);
    const appended = yield* recordRecovery(actor, operation, stepIdx, decision, now);
    const recorded: RecordedOperation = {
      events: [...events, appended],
      hotUpdates: [exec.fork(operationId)],
    };
    return recorded;
  });

  const abandonBuildIn: Shape["abandonBuildIn"] = Effect.fn("OperationRunner.abandonBuildIn")(
    function* (proof, now) {
      const { project, resource: buildId } = proof.targets;
      const sql = yield* ReadSql;
      const row = yield* sql`
        SELECT operation_id FROM build WHERE id = ${buildId} AND project_id = ${project}
      `.pipe(Rows.oneOption(BuildOperation));
      if (Option.isNone(row)) return yield* NotFound.make({ resource: buildId });
      const found = yield* Journal.readOperation(row.value.operation_id);
      if (
        Option.isNone(found) ||
        found.value.kind !== "build" ||
        found.value.scope !== Access.projectScope(project) ||
        !Equal.equals(found.value.input, { buildId }) ||
        !Equal.equals(found.value.requiredChecks, [
          { action: "build.create", targets: { project } },
        ])
      ) {
        return yield* NotFound.make({ resource: buildId });
      }
      return yield* recoverIn({ actor: proof.actor, operation: found.value }, "abandon", now);
    },
  );

  const awaitOperation: Shape["awaitOperation"] = Effect.fn("OperationRunner.awaitOperation")(
    function* (operationId) {
      const fiber = yield* FiberMap.get(exec.fibers, operationId);
      if (Option.isSome(fiber)) yield* Fiber.await(fiber.value);
      const found = yield* readDb.read(Journal.readOperation(operationId));
      return yield* Effect.fromOption(found, notFound(operationId));
    },
  );

  const recover: Shape["recover"] = Effect.fn("OperationRunner.recover")(function* <E>(
    principal: PrincipalLoader.Principal,
    operationId: Ids.OperationId,
    decision: RecoveryDecision,
    ready: Effect.Effect<void, E> = Effect.void,
  ) {
    const existing = yield* readDb.read(Journal.readOperation(operationId));
    const initial = yield* Effect.fromOption(existing, notFound(operationId));
    const checks = Arr.isReadonlyArrayNonEmpty(initial.requiredChecks)
      ? initial.requiredChecks
      : ([NODE_ADMIN] as const);
    yield* authorizer.runRecorded(
      principal,
      checks,
      Effect.fn("OperationRunner.recoverBody")(function* (proof) {
        yield* ready;
        const now = yield* Clock.currentTimeMillis;
        const found = yield* Journal.readOperation(operationId);
        const operation = yield* Effect.fromOption(found, notFound(operationId));
        if (!Equal.equals(operation.requiredChecks, initial.requiredChecks))
          return yield* notFound(operationId)();
        const recorded = yield* recoverIn({ actor: proof.actor, operation }, decision, now);
        return { result: undefined, ...recorded };
      }),
    );
    if (decision === "abandon") return yield* awaitOperation(operationId);
    return yield* readDb.read(exec.readOrDie(operationId));
  });

  return { submit, submitSystem, resumeAll, recover, abandonBuildIn, awaitOperation };
});
