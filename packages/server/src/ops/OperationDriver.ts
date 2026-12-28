import { Ids, OperationSteps, Printable } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as DriveSlot from "@alloco/core/machines/DriveSlot.ts";
import type * as Machine from "@alloco/core/machines/Machine.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { ReadDb } from "#store/ReadDb.ts";

import * as Journal from "./Journal.ts";
import { Operation, next } from "./OperationLifecycle.ts";
import { failureOf, type OperationTransitions } from "./OperationTransitions.ts";
import { within, type StepExecution } from "./StepExecution.ts";

const isSafety = Schema.is(
  Schema.Struct({ kind: Schema.Literal("safety"), backupId: Ids.BackupId }),
);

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

  const move = DriveSlot.make<Ids.OperationId>();
  const fibers = yield* FiberMap.make<Ids.OperationId>();

  const failAbandon = (operation: Journal.OperationRecord, reason: string) => {
    const failure = Option.getOrUndefined(failureOf(operation));
    const why = Printable.line(reason);
    const error = failure === undefined ? why : `${failure}\n${why}`;
    return transition(operation.id, { _tag: "Blocked" }, { error });
  };

  const finish = Effect.fn("OperationRunner.finish")(function* (
    operation: Journal.OperationRecord,
  ) {
    const id = operation.id;
    const failure = Option.getOrUndefined(failureOf(operation));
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
    yield* transition(id, (current) => ({ _tag: "Cleaned", vacant: current.steps.length === 0 }), {
      error: message,
      write: (now, next) => (next._tag === "failed" ? leftByFailure(operation, now) : Effect.void),
    });
  });

  const stopWorkers = Effect.fn("OperationRunner.stopWorkers")(function* (
    operation: Journal.OperationRecord,
    action: Extract<ReturnType<typeof next>, { _tag: "StopWorkers" }>,
  ) {
    const operationId = operation.id;
    for (const step of action.steps) {
      const stopped = yield* Effect.result(stopStepWorker(operationId, step, "abandon"));
      if (Result.isFailure(stopped)) {
        yield* failAbandon(operation, stopped.failure.message);
        return false;
      }
    }
    if (action.cancel.length > 0) {
      // Point of no return: mark active steps cancelled before cleanup discards anything, so a
      // crash or cleanup failure can never allow a retry after its inputs are gone.
      yield* transition(
        operationId,
        { _tag: "WorkersStopped" },
        {
          write: (now) =>
            Effect.forEach(
              action.cancel,
              (step) => Journal.setStepState(operationId, step.idx, "cancelled", now),
              {
                concurrency: 1,
                discard: true,
              },
            ),
        },
      );
    }

    return true;
  });

  const drive = Effect.fn("OperationRunner.drive")(function* (operationId: Ids.OperationId) {
    let progress: Machine.Progress = "fresh";
    // oxlint-disable-next-line alloco/no-span-around-loop -- a pass per step of one operation, which ends: this span is that operation's trace.
    while (true) {
      const found = yield* readDb.read(Journal.readOperation(operationId));
      if (Option.isNone(found)) return;
      const operation = found.value;
      const action = next(operation, progress);
      switch (action._tag) {
        case "Wait":
          return;
        case "StopWorkers": {
          const stopped = yield* stopWorkers(operation, action);
          if (!stopped) return;
          progress = "stopped";
          continue;
        }
        case "Cleanup": {
          for (const step of action.steps) {
            const cleaned = yield* cleanup(operationId, step.idx, "abandon");
            if (!cleaned) {
              yield* failAbandon(operation, `abandon cleanup failed for step ${step.tag}`);
              return;
            }
          }

          progress = "cleaned";
          continue;
        }
        case "Finish":
          return yield* finish(operation);
        case "Verify":
          yield* reverify(operation);
          progress = "verified";
          continue;
        case "RunStep":
          progress = (yield* runStep(operationId, action.step)) ? "verified" : "fresh";
          continue;
        case "Complete":
          yield* transition(operationId, (current) => ({
            _tag: "Completed",
            verified: Option.isNone(Journal.currentStep(current)),
          }));
          return;
      }
    }
  });

  const claimDrive = (id: Ids.OperationId) =>
    Effect.sync(() => {
      const token = Symbol(id);
      return move(id, "Claim", token) ? token : undefined;
    });

  const settleDrive = (id: Ids.OperationId, token: symbol) =>
    Effect.sync(() => (move(id, "Settle", token) ? "loop" : "exit"));

  const clearDrive = (id: Ids.OperationId, token: symbol) =>
    Effect.sync(() => {
      move(id, "Interrupt", token);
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
        const mode = Operation.modes[operation.phase._tag];
        if (mode === "wait") return;
        const reason = Arr.join(
          Arr.map(Cause.prettyErrors(cause), (error) => error.message),
          "; ",
        );
        const error = Printable.line(`the operation's driver failed: ${reason}`);
        if (mode === "unwind") {
          yield* failAbandon(operation, error);
          return;
        }
        const step = Journal.currentStep(operation);
        if (Option.isNone(step)) return;
        yield* transition(
          operationId,
          { _tag: "Attention" },
          {
            error,
            write: (now) =>
              Journal.setStepState(operationId, step.value.idx, "needs_attention", now),
          },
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

  return { fork, fibers, claimDrive, settleDrive, driveLoop, clearDrive };
});

export type OperationDriver = Effect.Success<ReturnType<typeof makeOperationDriver>>;
