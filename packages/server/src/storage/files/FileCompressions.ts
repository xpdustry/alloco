/**
 * The compressions running now: how far each is, and whether a person asked it to stop. The worker
 * decides whether it stopped in time, and its result ends the operation.
 */
import { Access, type Ids, type Runtime } from "@alloco/contract";
import * as Attached from "@alloco/core/fibers/Attached.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import { WorkerRunner } from "@alloco/runtime/worker/WorkerRunner.ts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import { Conflict } from "#store/StoreErrors.ts";

export const shownOutput = AllocoWorker.withoutProgress;

const isTenantScope = Schema.is(Access.TenantScope);

const make = Effect.gen(function* () {
  const engine = yield* Engine;
  const workers = yield* WorkerRunner;
  const authorizer = yield* Authorizer;
  const running = new Map<
    Ids.OperationId,
    {
      readonly stopAsked: Deferred.Deferred<void>;
      progress: Option.Option<AllocoWorker.Progress>;
    }
  >();

  /** Runs a step's `work`, meanwhile reading its worker's progress and passing on a stop. */
  const during = <A, E, R>(
    { operationId, stepIdx }: Pick<StepDefinitions.StepContext, "operationId" | "stepIdx">,
    work: Effect.Effect<A, E, R>,
  ) => {
    /** Again each second: the worker may not be there yet, or not listen yet. */
    const withWorker = <E2>(act: (id: ContainerId) => Effect.Effect<void, E2>) =>
      workers
        .findContainer(operationId, stepIdx)
        .pipe(
          Effect.withTracerEnabled(false),
          Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: act })),
          Effect.ignore,
          Loops.repeat({ schedule: Schedule.spaced("1 second") }),
        );
    return Effect.acquireUseRelease(
      Effect.map(Deferred.make<void>(), (stopAsked) => {
        const compression = { stopAsked, progress: Option.none<AllocoWorker.Progress>() };
        running.set(operationId, compression);
        return compression;
      }),
      (compression) => {
        const following = withWorker((id) =>
          engine.logs(id, { follow: true }).pipe(
            Stream.map(({ chunk }) => chunk),
            Stream.decodeText,
            Stream.splitLines,
            Loops.each((line) =>
              Effect.sync(() => {
                const progress = AllocoWorker.progressOf(line);
                if (Option.isSome(progress)) compression.progress = progress;
              }),
            ),
          ),
        );
        const stopping = Effect.andThen(
          Deferred.await(compression.stopAsked),
          withWorker((id) => engine.killContainer(id, "SIGTERM")),
        );
        return work.pipe(Attached.alongside(following, stopping));
      },
      () => Effect.sync(() => running.delete(operationId)),
    );
  };

  const progressOf = (operationId: Ids.OperationId) =>
    Effect.sync(() => running.get(operationId)?.progress ?? Option.none());

  /** Answers before the compression has stopped: how its operation ends tells if it did. */
  const stop = Effect.fn("Compressions.stop")(function* (
    principal: Principal,
    { id, scope, state }: Pick<Runtime.Operation, "id" | "scope" | "state">,
  ) {
    const place = isTenantScope(scope) ? Access.parseScope(scope) : undefined;
    if (place?.kind === "unit") {
      yield* authorizer.authorize(principal, "files.write", { unit: place.id });
    }
    const compression = running.get(id);
    if (compression === undefined) {
      return yield* Conflict.make({
        code: "operation_not_stoppable",
        detail:
          state === "running"
            ? "This operation cannot be stopped now."
            : `This operation is ${state}. There is nothing left to stop.`,
      });
    }
    yield* Deferred.succeed(compression.stopAsked, undefined);
  });

  return { during, progressOf, stop };
});

export class FileCompressions extends Context.Service<FileCompressions>()(
  "alloco/storage/FileCompressions",
  {
    make,
  },
) {}

export const layer = Layer.effect(FileCompressions, FileCompressions.make);
