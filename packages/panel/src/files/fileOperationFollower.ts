import type { Ids, Runtime } from "@alloco/contract";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { UNCONFIRMED } from "../ui/problem.ts";
import { CANCELLED, type FileProblem, fileProblem, fileProblemOf } from "./fileProblem.ts";
import type { FilesClient } from "./filesHttpClient.ts";

const POLL = Duration.millis(250);

const RETRIES = Schedule.max([
  Schedule.min([Schedule.exponential(POLL), Schedule.spaced("5 seconds")]),
  Schedule.during("1 minute"),
]);

const isTransient = ({ status }: FileProblem) =>
  status === null || status === 502 || status === 503 || status === 504;

const failureOf = ({ state, problem, error }: Runtime.Operation) => {
  if (problem !== null) {
    const failure = fileProblemOf(problem);
    if (failure.code === "compression_stopped") return { ...failure, code: CANCELLED };
    return failure.code === "compression_unconfirmed" ? { ...failure, unconfirmed: true } : failure;
  }
  const title =
    state === "needs_attention"
      ? "The operation needs attention"
      : `The operation ended ${state.replaceAll("_", " ")}`;
  return fileProblem(title, error);
};

export const followOperation = Effect.fn("followOperation")(function* (
  { operations }: Pick<FilesClient["Service"], "operations">,
  operationId: Ids.OperationId,
  onProgress: (progress: Runtime.Operation["progress"]) => Effect.Effect<void> = () => Effect.void,
) {
  const read = operations.getOperation({ params: { operationId } }).pipe(
    Effect.mapBoth({ onSuccess: ({ operation }) => operation, onFailure: fileProblemOf }),
    Effect.retry({ schedule: RETRIES, while: isTransient }),
    Effect.mapError(({ requestId }): FileProblem => ({ ...UNCONFIRMED, requestId })),
  );
  const ended = yield* read.pipe(
    Effect.tap(({ progress }) => onProgress(progress)),
    Effect.repeat({
      schedule: Schedule.spaced(POLL),
      until: ({ finishedAt, state }) => finishedAt !== null || state === "needs_attention",
    }),
  );
  if (ended.state !== "done") return yield* Effect.fail(failureOf(ended));
});

/** Asks until the node takes it: it refuses until the worker that packs the archive has started. */
export const stopOperation = (
  { operations }: FilesClient["Service"],
  operationId: Ids.OperationId,
) =>
  operations.cancelOperation({ params: { operationId } }).pipe(
    Effect.mapError(fileProblemOf),
    Effect.retry({
      schedule: Schedule.spaced(POLL),
      while: (problem) => problem.code === "operation_not_stoppable" || isTransient(problem),
    }),
    Effect.ignore,
  );
