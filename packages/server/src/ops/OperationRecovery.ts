import { Access, Ids, type Events } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Spans from "@alloco/core/fibers/Spans.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import type { Forbidden } from "#access/AccessErrors.ts";
import { type RunFailure, Authorizer } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { type StoreFailure, NotFound } from "#store/StoreErrors.ts";

import * as Journal from "./Journal.ts";
import type { OperationDriver } from "./OperationDriver.ts";
import { OperationNotRecoverable } from "./OperationErrors.ts";
import { fileHistory } from "./OperationHistory.ts";
import * as Lifecycle from "./OperationLifecycle.ts";
import type { OperationRunner } from "./OperationRunner.ts";
import { type RecordedOperation, NODE_ADMIN } from "./OperationSubmission.ts";
import { notFound, type OperationTransitions } from "./OperationTransitions.ts";
import { within, type StepExecution } from "./StepExecution.ts";

export type RecoveryDecision = "retry" | "abandon";

export type RecoverFailure =
  | RunFailure<NotFound | OperationNotRecoverable | Forbidden>
  | StoreFailure;

/** History payload for recovery; intentionally omits operation error strings that may contain worker output. */
const RecoveryDetail = Schema.Struct({
  decision: Schema.Literals(["retry", "abandon"]),
  step: Schema.Int,
  tag: Schema.NullOr(Schema.String),
});

const encodeRecoveryJson = Schema.encodeEffect(Schema.fromJsonString(RecoveryDetail));

const encodeRecovery = (detail: typeof RecoveryDetail.Type) =>
  Effect.orDie(encodeRecoveryJson(detail));

type Shape = OperationRunner["Service"];

const BuildOperation = Schema.Struct({ operation_id: Ids.OperationId });

interface RecoveryProof {
  readonly actor: PrincipalLoader.Caller;
  readonly operation: Journal.OperationRecord;
}

interface OperationRecoveryDependencies {
  readonly fibers: OperationDriver["fibers"];
  readonly readOrDie: OperationTransitions["readOrDie"];
  readonly fork: OperationDriver["fork"];
  readonly claimDrive: OperationDriver["claimDrive"];
  readonly cleanup: StepExecution["cleanup"];
  readonly settleDrive: OperationDriver["settleDrive"];
  readonly driveLoop: OperationDriver["driveLoop"];
  readonly clearDrive: OperationDriver["clearDrive"];
  readonly abandons: OperationDriver["abandons"];
  readonly driveState: OperationDriver["driveState"];
  readonly announced: OperationTransitions["announced"];
}

export const makeOperationRecovery = Effect.fnUntraced(function* ({
  fibers,
  readOrDie,
  fork,
  claimDrive,
  cleanup,
  settleDrive,
  driveLoop,
  clearDrive,
  abandons,
  driveState,
  announced,
}: OperationRecoveryDependencies) {
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;

  const adopt = Effect.fn("OperationRunner.adopt")(function* (operationId: Ids.OperationId) {
    if (yield* FiberMap.has(fibers, operationId)) return false;
    const operation = yield* readDb.read(readOrDie(operationId));
    // Running, or its end already decided (an abandon or step failure interrupted by a crash or
    // failed cleanup): either way, drive it on.
    if (operation.state === "running" || Lifecycle.endingOf(operation)) {
      yield* fork(operationId);
      return true;
    }
    const dirty = Arr.filter(operation.steps, (step) => step.writers.length > 0);
    if (dirty.length === 0) return false;
    const token = yield* claimDrive(operationId);
    if (token === undefined) return false;
    const cleaned = yield* Deferred.make<void>();
    yield* Background.run(
      fibers,
      operationId,
    )(
      Effect.gen(function* () {
        yield* Effect.forEach(dirty, (step) => cleanup(operationId, step.idx, "resume"), {
          concurrency: 1,
          discard: true,
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) => Effect.logError("operation cleanup stopped", cause),
          ),
          Effect.ensuring(Deferred.succeed(cleaned, undefined)),
        );
        if ((yield* settleDrive(operationId, token)) === "loop") {
          yield* driveLoop(operationId, token).pipe(Spans.ownTrace("OperationRunner.driveLoop"));
        }
      }).pipe(
        Effect.onInterrupt(() => clearDrive(operationId, token)),
        within(operationId),
      ),
    );
    yield* Deferred.await(cleaned);
    return false;
  });

  const resumeAll: Shape["resumeAll"] = Effect.gen(function* () {
    const active = yield* readDb.read(Journal.listActive);
    // An operation that cannot be adopted (defect or failed read) is logged and left for the next
    // pass; the others still resume, so their locks are not blocked by it.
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
    // Refuse while an abandon is in progress; an abandon stopped by a failed cleanup may be
    // retried.
    const ending =
      (yield* Ref.get(abandons)).has(operationId) ||
      (Lifecycle.endingOf(operation) && (yield* Ref.get(driveState)).has(operationId));
    if (ending || (decision === "retry" && Option.isNone(step))) {
      return yield* OperationNotRecoverable.make({ operationId, state: operation.state });
    }
    const move = yield* Lifecycle.plan(
      operation,
      { _tag: decision === "retry" ? "Retry" : "Abandon" },
      now,
    );
    if (move._tag === "Stayed") {
      return yield* OperationNotRecoverable.make({ operationId, state: operation.state });
    }
    const stepIdx = Option.orElse(step, () =>
      Arr.findFirst(
        operation.steps,
        (candidate) => candidate.state === "cancelled" || candidate.state === "failed",
      ),
    ).pipe(Option.match({ onNone: () => 0, onSome: (value) => value.idx }));
    let events: ReadonlyArray<Events.EventDraft> = [];
    if (decision === "retry") {
      // Keep the worker record: `runStep` removes the worker (outside SQLite) before the new
      // attempt.
      yield* Journal.setStepState(operationId, stepIdx, "waiting", now);
      yield* Journal.setOperationState(operationId, "running", null, now);
      const updated = yield* announced(operationId, now);
      yield* Lifecycle.check(updated.result, move.next);
      events = updated.events;
    }
    const appended = yield* recordRecovery(actor, operation, stepIdx, decision, now);
    const claim =
      decision === "abandon" ? [Ref.update(abandons, (all) => new Set([...all, operationId]))] : [];
    const recorded: RecordedOperation = {
      events: [...events, appended],
      hotUpdates: [...claim, fork(operationId)],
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
    return yield* readDb.read(readOrDie(operationId));
  });

  const awaitOperation: Shape["awaitOperation"] = Effect.fn("OperationRunner.awaitOperation")(
    function* (operationId) {
      const fiber = yield* FiberMap.get(fibers, operationId);
      if (Option.isSome(fiber)) yield* Fiber.await(fiber.value);
      const found = yield* readDb.read(Journal.readOperation(operationId));
      return yield* Effect.fromOption(found, notFound(operationId));
    },
  );

  return { resumeAll, recover, abandonBuildIn, awaitOperation };
});
