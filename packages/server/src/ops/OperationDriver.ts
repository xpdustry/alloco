import { Ids, OperationSteps, Printable } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { ReadDb } from "#store/ReadDb.ts";

import * as Journal from "./Journal.ts";
import { endingOf } from "./OperationLifecycle.ts";
import {
  stateEnded,
  failureOf,
  stateDone,
  type OperationTransitions,
} from "./OperationTransitions.ts";
import { within, type StepExecution } from "./StepExecution.ts";

const isSafety = Schema.is(
  Schema.Struct({ kind: Schema.Literal("safety"), backupId: Ids.BackupId }),
);

const withoutId = (all: ReadonlySet<Ids.OperationId>, id: Ids.OperationId) => {
  const next = new Set(all);
  next.delete(id);
  return next;
};

interface OperationDriverDependencies {
  readonly transition: OperationTransitions["transition"];
  readonly stopStepWorker: StepExecution["stopStepWorker"];
  readonly cleanup: StepExecution["cleanup"];
  readonly leftByFailure: StepExecution["leftByFailure"];
  readonly reverify: StepExecution["reverify"];
  readonly runStep: StepExecution["runStep"];
  readonly readOrDie: OperationTransitions["readOrDie"];
}

export const makeOperationDriver = Effect.fnUntraced(function* ({
  transition,
  stopStepWorker,
  cleanup,
  leftByFailure,
  reverify,
  runStep,
  readOrDie,
}: OperationDriverDependencies) {
  const readDb = yield* ReadDb;

  /**
   * Abandons requested on this boot that have not yet cancelled the operation's steps. Until
   * then nothing is discarded, so a restart may safely forget the request. After that, the
   * journal records it (`endingOf`).
   */
  const abandons = yield* Ref.make<ReadonlySet<Ids.OperationId>>(new Set());

  const driveState = yield* Ref.make<
    ReadonlyMap<Ids.OperationId, { readonly token: symbol; readonly state: "running" | "rerun" }>
  >(new Map());

  const fibers = yield* FiberMap.make<Ids.OperationId>();

  /**
   * Stops every step's worker and runs every cleanup, then releases the locks and ends the
   * operation `cancelled` (or `failed`, for a step failure). If anything fails, the operation
   * waits on a person with the reason and keeps everything held. Before its steps are cancelled a
   * retry is still possible; after that, the next `resumeAll` retries the abandon.
   */
  const abandon = Effect.fn("OperationRunner.abandon")(function* (
    operation: Journal.OperationRecord,
    failure?: string,
  ) {
    const id = operation.id;
    const failAbandon = (reason: string) =>
      transition(id, { _tag: "Blocked" }, (now) =>
        Journal.setOperationState(
          id,
          "needs_attention",
          Arr.join([...(failure === undefined ? [] : [failure]), Printable.line(reason)], "\n"),
          now,
        ),
      );
    for (const step of operation.steps) {
      const stopped = yield* Effect.result(stopStepWorker(id, step, false));
      if (Result.isFailure(stopped)) {
        yield* failAbandon(`abandon could not stop worker: ${stopped.failure.message}`);
        return;
      }
      if (!stopped.success) {
        yield* failAbandon("abandon could not confirm worker exit");
        return;
      }
    }
    const needsCleanup = Arr.filter(
      operation.steps,
      (step) =>
        step.writers.length > 0 ||
        step.state === "needs_attention" ||
        step.state === "running" ||
        step.state === "cancelled" ||
        step.state === "failed",
    );
    const toCancel = Arr.filter(
      needsCleanup,
      (step) => step.state === "needs_attention" || step.state === "running",
    );
    if (toCancel.length > 0) {
      // Point of no return: mark active steps cancelled before cleanup discards anything, so a
      // crash or cleanup failure can never allow a retry after its inputs are gone.
      yield* transition(id, { _tag: "WorkersStopped" }, (now) =>
        Effect.forEach(toCancel, (step) => Journal.setStepState(id, step.idx, "cancelled", now), {
          concurrency: 1,
          discard: true,
        }),
      );
    }
    for (const step of needsCleanup) {
      const cleaned = yield* cleanup(id, step.idx, "abandon");
      if (!cleaned) {
        yield* failAbandon(`abandon cleanup failed for step ${step.tag}`);
        return;
      }
    }
    const copies = Arr.flatMap(operation.steps, ({ tag, state, checkpoint: { input } }) =>
      tag === OperationSteps.BACKUP.store && state === "done" && isSafety(input)
        ? [input.backupId]
        : [],
    );
    const error = failure ?? operation.error;
    const message =
      copies.length > 0 && operation.kind.startsWith("unit.")
        ? `${error ?? ""}\nSafety backups: ${Arr.join(copies, ", ")}.`.trim()
        : error;
    yield* transition(
      id,
      (current) => ({ _tag: "Cleaned", vacant: current.steps.length === 0 }),
      (now, next) => {
        if (next._tag !== "failed" && next._tag !== "cancelled")
          return Effect.die("Cleanup did not finish the operation");
        return Effect.andThen(
          stateEnded(id, { state: next._tag, error: message }, now),
          next._tag === "failed" ? leftByFailure(operation, now) : Effect.succeed([]),
        );
      },
    );
  });

  const drive = Effect.fn("OperationRunner.drive")(function* (operationId: Ids.OperationId) {
    // False again after a step that did not finish: a retry may have landed during its cleanup.
    let verified = false;
    // oxlint-disable-next-line alloco/no-span-around-loop -- a pass per step of one operation, which ends: this span is that operation's trace.
    while (true) {
      if ((yield* Ref.get(abandons)).has(operationId)) {
        return yield* Effect.flatMap(
          readDb.read(Journal.readOperation(operationId)),
          Option.match({
            onNone: () => Effect.void,
            onSome: (operation) =>
              operation.state === "needs_attention"
                ? abandon(operation, Option.getOrUndefined(failureOf(operation)))
                : Effect.void,
          }),
        ).pipe(Effect.ensuring(Ref.update(abandons, (all) => withoutId(all, operationId))));
      }
      const found = yield* readDb.read(Journal.readOperation(operationId));
      if (Option.isNone(found)) return;
      const operation = found.value;
      if (endingOf(operation)) {
        return yield* abandon(operation, Option.getOrUndefined(failureOf(operation)));
      }
      if (operation.state !== "running") return;
      if (!verified) {
        verified = true;
        yield* reverify(operation);
        continue;
      }
      const step = Journal.currentStep(operation);
      if (Option.isNone(step)) {
        yield* transition(
          operationId,
          (current) => ({
            _tag: "Completed",
            verified: Option.isNone(Journal.currentStep(current)),
          }),
          (now) => stateDone(operationId, now),
        );
        return;
      }
      verified = yield* runStep(operationId, step.value);
    }
  });

  const claimDrive = (operationId: Ids.OperationId) =>
    Ref.modify(driveState, (current) => {
      const next = new Map(current);
      const existing = next.get(operationId);
      if (existing !== undefined) {
        next.set(operationId, { token: existing.token, state: "rerun" });
        return [undefined, next] as const;
      }
      const token = Symbol(operationId);
      next.set(operationId, { token, state: "running" });
      return [token, next] as const;
    });

  const settleDrive = (operationId: Ids.OperationId, token: symbol) =>
    Ref.modify(driveState, (current) => {
      const existing = current.get(operationId);
      if (existing?.token !== token) return ["exit" as const, current];
      const next = new Map(current);
      if (existing.state === "rerun") {
        next.set(operationId, { token, state: "running" });
        return ["loop" as const, next];
      }
      next.delete(operationId);
      return ["exit" as const, next];
    });

  const clearDrive = (operationId: Ids.OperationId, token: symbol) =>
    Ref.update(driveState, (current) => {
      if (current.get(operationId)?.token !== token) return current;
      const next = new Map(current);
      next.delete(operationId);
      return next;
    });

  // An operation can run for hours, polling as it goes: it starts its own trace, linked to the
  // request, boot or resume pass that launched it, rather than grow that one.
  const driveLoop = Effect.fnUntraced(function* (operationId: Ids.OperationId, token: symbol) {
    let keepGoing = true;
    while (keepGoing) {
      yield* drive(operationId).pipe(
        Effect.catchCauseIf((cause) => !Cause.hasInterrupts(cause), stopShort(operationId)),
      );
      keepGoing = (yield* settleDrive(operationId, token)) === "loop";
    }
  });

  /**
   * Handles a driver failure outside any step. An operation left `running` would claim a driver it
   * no longer has, so it is set to wait on a person with the reason. One whose end is already
   * decided keeps its steps as they are, for the next `resumeAll` to finish. If even that write
   * fails, it stays `running` for the next `resumeAll` to drive.
   */
  const stopShort = (operationId: Ids.OperationId) =>
    Effect.fn("OperationRunner.stopShort")(
      function* (cause: Cause.Cause<Effect.Error<ReturnType<typeof drive>>>) {
        yield* Effect.logError("operation driver failed", cause);
        const operation = yield* readDb.read(readOrDie(operationId));
        if (operation.state !== "running") return;
        const step = Journal.currentStep(operation);
        if (Option.isNone(step)) return;
        const reason = Arr.join(
          Arr.map(Cause.prettyErrors(cause), (error) => error.message),
          "; ",
        );
        if (endingOf(operation)) {
          const why = Printable.line(`the operation's driver failed: ${reason}`);
          const failure = Option.getOrUndefined(failureOf(operation));
          yield* transition(operationId, { _tag: "Blocked" }, (now) =>
            Journal.setOperationState(
              operationId,
              "needs_attention",
              failure === undefined ? why : `${failure}\n${why}`,
              now,
            ),
          );
          return;
        }
        yield* transition(operationId, { _tag: "Attention" }, (now) =>
          Effect.andThen(
            Journal.setStepState(operationId, step.value.idx, "needs_attention", now),
            Journal.setOperationState(
              operationId,
              "needs_attention",
              Printable.line(`the operation's driver failed: ${reason}`),
              now,
            ),
          ),
        );
      },
      Effect.catchCause((cause) =>
        Effect.logError("operation left running for the next resume", cause),
      ),
    );

  /** Launches a driver fiber or queues a guaranteed re-drive if one is already finishing. */
  const fork = (operationId: Ids.OperationId) =>
    Effect.flatMap(claimDrive(operationId), (token) =>
      token === undefined
        ? Effect.void
        : driveLoop(operationId, token).pipe(
            Effect.onInterrupt(() => clearDrive(operationId, token)),
            within(operationId),
            // Its own trace, linked to the request, boot or resume pass that started it.
            Background.run(fibers, operationId, { trace: "OperationRunner.driveLoop" }),
          ),
    );

  return { fork, fibers, claimDrive, settleDrive, driveLoop, clearDrive, abandons, driveState };
});

export type OperationDriver = Effect.Success<ReturnType<typeof makeOperationDriver>>;
