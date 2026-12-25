/**
 * The compressions running now: how far each is, and whether a person asked it to stop. Kept in
 * memory only: a restart forgets a request not delivered yet, and the resumed step registers again.
 *
 * A request only ever becomes SIGTERMs to the step's worker. The worker alone decides whether it
 * stopped with nothing made or had its archive in place first, and its result ends the operation.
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

import { Authorizer, type RunFailure } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";

import { NotCompressing } from "../StorageErrors.ts";

interface Compression {
  readonly stopAsked: Deferred.Deferred<void>;
  progress: Option.Option<AllocoWorker.Progress>;
}

type Step = Pick<StepDefinitions.StepContext, "operationId" | "stepIdx">;

interface Shape {
  /** Runs a step's `work`, reading its worker's progress and passing it a stop meanwhile. */
  readonly during: <A, E, R>(step: Step, work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly progressOf: (
    operationId: Ids.OperationId,
  ) => Effect.Effect<Option.Option<AllocoWorker.Progress>>;
  /** Asks a running compression to stop, and returns before it has: how it ends says whether it did. */
  readonly stop: (
    principal: Principal,
    operation: Pick<Runtime.Operation, "id" | "scope" | "state">,
  ) => Effect.Effect<void, RunFailure | NotCompressing>;
}

export class Compressions extends Context.Service<Compressions, Shape>()(
  "alloco/storage/Compressions",
) {}

/** A worker's output as it is shown once it ended: its progress only meant something while it ran. */
export const shownOutput = AllocoWorker.withoutProgress;

/** A signal can come before the worker listens, or be lost with the engine: it is sent until it ends. */
const AGAIN = Schedule.spaced("1 second");

const isTenantScope = Schema.is(Access.TenantScope);

const make = Effect.gen(function* () {
  const engine = yield* Engine;
  const workers = yield* WorkerRunner;
  const authorizer = yield* Authorizer;
  const running = new Map<Ids.OperationId, Compression>();

  /** Does `act` to the step's worker, whenever there is one, over and over. */
  const toWorker = <E>(step: Step, act: (id: ContainerId) => Effect.Effect<void, E>) =>
    workers.findContainer(step.operationId, step.stepIdx).pipe(
      // Looked for once a second for as long as the compression runs, up to hours: untraced, as
      // the looks only add noise. What is done to the worker is traced, each round on its own.
      Effect.withTracerEnabled(false),
      Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: act })),
      Effect.ignore,
      Loops.repeat({ schedule: AGAIN }),
    );

  const following = (step: Step, compression: Compression) =>
    toWorker(step, (id) =>
      engine.logs(id, { follow: true }).pipe(
        Stream.map((output) => output.chunk),
        Stream.decodeText,
        Stream.splitLines,
        Loops.each((line) =>
          Effect.sync(() => {
            const told = AllocoWorker.progressOf(line);
            if (Option.isSome(told)) compression.progress = told;
          }),
        ),
      ),
    );

  const stopping = (step: Step, compression: Compression) =>
    Effect.andThen(
      Deferred.await(compression.stopAsked),
      toWorker(step, (id) => engine.killContainer(id, "SIGTERM")),
    );

  const during: Shape["during"] = (step, work) =>
    Effect.acquireUseRelease(
      Effect.map(Deferred.make<void>(), (stopAsked) => {
        const compression: Compression = { stopAsked, progress: Option.none() };
        running.set(step.operationId, compression);
        return compression;
      }),
      (compression) =>
        work.pipe(Attached.alongside(following(step, compression), stopping(step, compression))),
      () => Effect.sync(() => running.delete(step.operationId)),
    );

  const stop: Shape["stop"] = Effect.fn("Compressions.stop")(function* (principal, operation) {
    const { id, scope, state } = operation;
    const place = isTenantScope(scope) ? Access.parseScope(scope) : undefined;
    if (place?.kind === "unit") {
      yield* authorizer.authorize(principal, "files.write", { unit: place.id });
    }
    const compression = running.get(id);
    if (compression === undefined) return yield* NotCompressing.make({ state });
    yield* Deferred.succeed(compression.stopAsked, undefined);
  });

  return Compressions.of({
    during,
    progressOf: (operationId) =>
      Effect.sync(() =>
        Option.flatMap(
          Option.fromUndefinedOr(running.get(operationId)),
          (compression) => compression.progress,
        ),
      ),
    stop,
  });
});

export const layer = Layer.effect(Compressions, make);
