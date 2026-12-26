import { Access, type Events, type HistoryVerbs, Ids } from "@alloco/contract";
import { VolumeStartLocks } from "@alloco/core/locks/VolumeStartLocks.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import type { SystemAction } from "#access/ActionTargets.ts";
import { type Check, Authorizer } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import type { Tx } from "#store/WriteSql.ts";

import * as Holds from "./Holds.ts";
import * as Initiated from "./InitiatedOperations.ts";
import * as Journal from "./Journal.ts";
import * as Locks from "./Locks.ts";
import type { OperationDriver } from "./OperationDriver.ts";
import { OperationBusy } from "./OperationErrors.ts";
import { fileHistory } from "./OperationHistory.ts";
import type { Shape as Runner } from "./OperationRunner.ts";
import type { OperationTransitions } from "./OperationTransitions.ts";
import * as StepDefinitions from "./StepDefinitions.ts";

const VOLUME_PREFIX = "vol:";

export interface Submission<E = never, S extends StepDefinitions.Spec = StepDefinitions.AllSpecs> {
  readonly kind: string;
  /** Scope under which the operation's `operation.changed` events are published. */
  readonly scope: Events.EventScope;
  readonly steps: ReadonlyArray<StepDefinitions.Definition<S>>;
  readonly locks?: ReadonlyArray<Locks.ResourceLockKey> | undefined;
  /** Extra policy checks evaluated at submit and persisted so recovery re-enforces the exact same rights. */
  readonly requiredChecks?: ReadonlyArray<Check> | undefined;
  readonly refs?: Journal.OperationRefs | undefined;
  readonly input?: unknown;
  /** When `false`, skips launching a driver fiber immediately so `resumeAll` picks it up later. */
  readonly autoRun?: boolean | undefined;
  readonly beforeInsert?:
    | ((actor: PrincipalLoader.Actor, operationId: Ids.OperationId) => Effect.Effect<void, E, Tx>)
    | undefined;
  /** A History entry filed with the operation, under the submitter and the operation's scope. */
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

const isAccessAction = Schema.is(Access.Action);

export const NODE_ADMIN: Check = { action: "node.settings.update", targets: {} };

const encodeHistoryDetail = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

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

interface OperationSubmissionDependencies {
  readonly announced: OperationTransitions["announced"];
  readonly unitsHeldBy: OperationTransitions["unitsHeldBy"];
  readonly announceHolds: OperationTransitions["announceHolds"];
  readonly fork: OperationDriver["fork"];
}

export const makeOperationSubmission = Effect.fnUntraced(function* ({
  announced,
  unitsHeldBy,
  announceHolds,
  fork,
}: OperationSubmissionDependencies) {
  const startLocks = yield* VolumeStartLocks;
  const authorizer = yield* Authorizer;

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
    const { events } = yield* announced(id, now);
    const held = yield* unitsHeldBy(id);
    const restored = yield* Holds.restoredVolumes(id, now);
    return {
      result: id,
      events: [...written, ...filed, ...events, ...restored],
      hotUpdates: [
        announceHolds(held),
        Initiated.started(id),
        ...(submission.autoRun === false ? [] : [fork(id)]),
      ],
    };
  });

  const volumesOf = (submission: Submission<unknown, StepDefinitions.Spec>) =>
    Arr.filterMap(submission.locks ?? [], (key) =>
      Str.startsWith(VOLUME_PREFIX)(key)
        ? Result.succeed(key.slice(VOLUME_PREFIX.length))
        : Result.failVoid,
    );

  const submit: Shape["submit"] = (principal, action, targets, submission, underStartBarrier) => {
    const requiredChecks = checksForSubmit(action, targets, submission);
    const commit = authorizer.run(
      principal,
      action,
      targets,
      (proof) => create(proof.actor, requiredChecks, submission),
      { additionalChecks: submission.requiredChecks },
    );
    return startLocks.withVolumes(volumesOf(submission), underStartBarrier?.(commit) ?? commit);
  };

  const submitSystem: Shape["submitSystem"] = (reason, action, targets, submission) => {
    const requiredChecks = checksForSubmit(action, targets, submission);
    return startLocks
      .tryVolumes(
        volumesOf(submission),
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

  return { submit, submitSystem };
});
