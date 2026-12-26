import { Access, Ids } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { SqlError } from "effect/sql";
import * as Stream from "effect/Stream";

import type { ActionTargets, SystemAction } from "#access/ActionTargets.ts";
import type { Authorized, RunFailure } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import type { CommitFailure } from "#store/Commit.ts";
import { type StoreFailure, NotFound } from "#store/StoreErrors.ts";
import type { Tx } from "#store/WriteSql.ts";

import * as Journal from "./Journal.ts";
import type { RestoreLocks } from "./Locks.ts";
import { makeOperationDriver } from "./OperationDriver.ts";
import { type OperationBusy, OperationNotRecoverable } from "./OperationErrors.ts";
import {
  type RecoveryDecision,
  type RecoverFailure,
  makeOperationRecovery,
} from "./OperationRecovery.ts";
import {
  type Submission,
  type RecordedOperation,
  makeOperationSubmission,
} from "./OperationSubmission.ts";
import { makeOperationTransitions } from "./OperationTransitions.ts";
import * as StepDefinitions from "./StepDefinitions.ts";
import { makeStepExecution } from "./StepExecution.ts";

type SubmissionFor<A, E, S extends StepDefinitions.Spec> = Submission<E, S> &
  ("volume.restore" extends A ? { readonly locks: RestoreLocks } : unknown);

export interface Shape<S extends StepDefinitions.Spec = StepDefinitions.AllSpecs> {
  /** Persists the operation, its steps, and its locks in one gated transaction, then launches a driver fiber. */
  readonly submit: <A extends Access.Action, E = never, P = never>(
    principal: PrincipalLoader.Principal,
    action: A,
    targets: ActionTargets[A],
    submission: SubmissionFor<A, E, S>,
    underStartBarrier?: <B, F>(submit: Effect.Effect<B, F>) => Effect.Effect<B, F | P>,
  ) => Effect.Effect<Ids.OperationId, RunFailure<OperationBusy | E> | P>;
  readonly submitSystem: <
    A extends Access.Action | SystemAction,
    T extends Access.Targets,
    E = never,
  >(
    reason: string,
    action: A,
    targets: T,
    submission: SubmissionFor<A, E, S>,
  ) => Effect.Effect<Ids.OperationId, OperationBusy | CommitFailure | E>;
  /** Adopts unfinished operations after boot or engine reconnect, continuing running ones and resuming quiesced writers. */
  readonly resumeAll: Effect.Effect<ReadonlyArray<Ids.OperationId>, StoreFailure | CommitFailure>;
  /**
   * Applies a `retry` or `abandon` decision to a `needs_attention` operation after re-checking its
   * stored `requiredChecks`, then `ready`. Abandon awaits completion before returning.
   */
  readonly recover: <E = never>(
    principal: PrincipalLoader.Principal,
    operationId: Ids.OperationId,
    decision: RecoveryDecision,
    ready?: Effect.Effect<void, E>,
  ) => Effect.Effect<Journal.OperationRecord, RecoverFailure | E>;
  readonly abandonBuildIn: (
    proof: Authorized<"build.cancel", ActionTargets["build.cancel"], PrincipalLoader.Caller>,
    now: number,
  ) => Effect.Effect<RecordedOperation, NotFound | OperationNotRecoverable | SqlError.SqlError, Tx>;
  /** Awaits the active driver fiber for `operationId` (if any) and returns its persisted record. */
  readonly awaitOperation: (
    operationId: Ids.OperationId,
  ) => Effect.Effect<Journal.OperationRecord, NotFound | StoreFailure>;
  /** Best-effort wake-up stream of unit IDs whose operation hold changed after commit. */
  readonly holdChanges: Stream.Stream<Ids.UnitId>;
}

export class OperationRunner extends Context.Service<OperationRunner, Shape>()(
  "alloco/ops/OperationRunner",
) {}

const make = Effect.fn("OperationRunner.make")(function* (registry: StepDefinitions.StepRegistry) {
  const { readOrDie, commitFor, transition, announced, unitsHeldBy, announceHolds, holdChanged } =
    yield* makeOperationTransitions;
  const { stopStepWorker, cleanup, leftByFailure, reverify, runStep } = yield* makeStepExecution({
    registry,
    readOrDie,
    commitFor,
    transition,
  });
  const { fork, fibers, claimDrive, settleDrive, driveLoop, clearDrive, abandons, driveState } =
    yield* makeOperationDriver({
      transition,
      stopStepWorker,
      cleanup,
      leftByFailure,
      reverify,
      runStep,
      readOrDie,
    });
  const { submit, submitSystem } = yield* makeOperationSubmission({
    announced,
    unitsHeldBy,
    announceHolds,
    fork,
  });
  const { resumeAll, recover, abandonBuildIn, awaitOperation } = yield* makeOperationRecovery({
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
  });

  return {
    submit,
    submitSystem,
    resumeAll,
    recover,
    abandonBuildIn,
    awaitOperation,
    holdChanges: Stream.fromPubSub(holdChanged),
  } satisfies Shape<StepDefinitions.Spec>;
});

export const layer = (registry: StepDefinitions.ProductionRegistry) =>
  Layer.effect(OperationRunner, make(registry));

export const layerTest = <R>(
  tag: Context.Service<R, Shape<StepDefinitions.Spec>>,
  registry: StepDefinitions.StepRegistry,
) => Layer.effect(tag, make(registry));
