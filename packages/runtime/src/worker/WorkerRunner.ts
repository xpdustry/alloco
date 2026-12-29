import type { Ids } from "@alloco/contract";
import * as Attached from "@alloco/core/fibers/Attached.ts";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { Engine } from "#engine/Engine.ts";
import { type EngineFailure, EngineOffline } from "#engine/EngineErrors.ts";
import { ContainerId } from "#engine/EngineTypes.ts";
import { isStepWorker } from "#engine/Labels.ts";
import * as Masking from "#engine/Masking.ts";
import { workerMounts } from "#engine/VolumePresence.ts";

import {
  WorkerInvalidSpec,
  type WorkerOutcomeFailure,
  WorkerTimedOut,
  WorkerUnstoppable,
  WorkerVanished,
} from "./WorkerErrors.ts";
import { lostTask, neverDispatched, recoveryOf, type Seen } from "./WorkerRecovery.ts";
import {
  buildWorkerCreateSpec,
  classifyFailure,
  deadlineMsOf,
  stepLabels,
  type WorkerRequest,
} from "./WorkerSpecs.ts";

export interface WorkerResult {
  readonly containerId: ContainerId;
  readonly exitCode: number;
  readonly logs: Masking.MaskedText;
}

export interface WorkerTimeoutRecord {
  readonly containerId: ContainerId;
  readonly deadlineAt: number;
  readonly durationMs: number;
  readonly logs: Masking.MaskedText;
}

export type WorkerError =
  | WorkerOutcomeFailure
  | WorkerInvalidSpec
  | WorkerUnstoppable
  | EngineFailure;

export const WorkerCheckpoint = Schema.Union([
  Schema.Struct({ phase: Schema.Literal("created"), containerId: ContainerId }),
  Schema.Struct({
    phase: Schema.Literal("started"),
    containerId: ContainerId,
    deadlineAt: Schema.Int,
  }),
  Schema.Struct({
    phase: Schema.Literal("exited"),
    containerId: ContainerId,
    exitCode: Schema.Int,
    logs: Masking.MaskedText,
  }),
  Schema.Struct({
    phase: Schema.Literal("timed_out"),
    containerId: ContainerId,
    deadlineAt: Schema.Int,
    durationMs: Schema.Int,
    logs: Masking.MaskedText,
  }),
]);
export type WorkerCheckpoint = typeof WorkerCheckpoint.Type;

export type WorkerResume = { readonly phase: "fresh" } | WorkerCheckpoint;

interface WorkerHooks<E, R> {
  readonly onCreated?: (containerId: ContainerId) => Effect.Effect<void, E, R>;
  /** Commits the deadline before dispatch. A crash after this point can lose the start reply. */
  readonly beforeStart?: (
    containerId: ContainerId,
    deadlineAt: number,
  ) => Effect.Effect<void, E, R>;
  readonly onExited?: (result: WorkerResult) => Effect.Effect<void, E, R>;
  readonly onTimedOut?: (timeout: WorkerTimeoutRecord) => Effect.Effect<void, E, R>;
}

const STOP_GRACE_SECONDS = 10;
const MAX_LOG_BYTES = 64 * 1024;
// Bound wait after SIGKILL so processes stuck in kernel D-state or wedged shims surface as WorkerUnstoppable.
const KILL_WAIT = Duration.seconds(30);
const HARVEST_TIMEOUT = Duration.seconds(60);

const phaseOf = (status: string): Seen["phase"] => {
  if (status === "created") return "created";
  return ["running", "paused", "restarting"].includes(status) ? "running" : "exited";
};

const epochMillis = (iso: string | null) =>
  Option.getOrUndefined(
    Option.map(Option.flatMap(Option.fromNullOr(iso), DateTime.make), DateTime.toEpochMillis),
  );

const retryOffline = <A, E extends EngineFailure | WorkerVanished | WorkerUnstoppable>(
  read: Effect.Effect<A, E>,
) =>
  read.pipe(
    Loops.retry({
      while: (error) => error._tag === "EngineOffline",
      schedule: Schedule.spaced("250 millis"),
    }),
  );

/** A stuck shim needs intervention. A node-wide outage can be waited out. */
const confirm = <A, E extends EngineFailure | WorkerVanished>(read: Effect.Effect<A, E>) =>
  Effect.suspend(() => {
    let since: number | undefined;
    return read.pipe(
      Effect.catchIf(
        (error): error is E & EngineOffline => error._tag === "EngineOffline",
        (error) =>
          Effect.gen(function* () {
            if (error.containerId === undefined) {
              since = undefined;
              return yield* error;
            }
            const now = yield* Clock.currentTimeMillis;
            since ??= now;
            if (now - since < Duration.toMillis(KILL_WAIT)) return yield* error;
            return yield* WorkerUnstoppable.make({ containerId: error.containerId });
          }),
      ),
      retryOffline,
    );
  });

const orGone = <A, E extends EngineFailure>(effect: Effect.Effect<A, E>) =>
  Effect.catchTags(effect, { EngineNotFound: () => Effect.void });

const make = Effect.gen(function* () {
  const engine = yield* Engine;

  /** Of an effect on the container: its absence means the result is lost. */
  const orVanished =
    (containerId: ContainerId) =>
    <A, E extends EngineFailure>(effect: Effect.Effect<A, E>) =>
      Effect.catchTags(effect, {
        EngineNotFound: () => Effect.fail(WorkerVanished.make({ containerId })),
      });

  const findContainers = (operationId: Ids.OperationId, stepIdx: number) =>
    Effect.map(engine.listContainers(stepLabels(operationId, stepIdx)), (found) =>
      Arr.map(Arr.filter(found, isStepWorker), ({ id }) => id),
    );

  const findContainer = (operationId: Ids.OperationId, stepIdx: number) =>
    Effect.map(findContainers(operationId, stepIdx), Arr.head);

  const seen = (containerId: ContainerId) =>
    engine.inspectContainer(containerId).pipe(
      Effect.map(({ state }): Seen => ({
        phase: phaseOf(state.status),
        startedAt: epochMillis(state.startedAt),
        finishedAt: epochMillis(state.finishedAt),
      })),
      orVanished(containerId),
    );

  const inspectPhase = (containerId: ContainerId) =>
    Effect.map(seen(containerId), ({ phase }) => phase);

  /** `null` when the engine does not answer before the deadline. */
  const observe = Effect.fnUntraced(function* (id: ContainerId, deadlineAt: number) {
    const remaining = deadlineAt - (yield* Clock.currentTimeMillis);
    if (remaining <= 0) return yield* confirm(seen(id));
    return yield* retryOffline(seen(id)).pipe(
      Effect.timeoutOption(remaining),
      Effect.map(Option.getOrNull),
    );
  });

  const create = Effect.fn("WorkerRunner.create")(function* (request: WorkerRequest) {
    const spec = yield* Effect.fromResult(buildWorkerCreateSpec(request, engine.installation));
    const mounts = yield* workerMounts(engine, request).pipe(
      Effect.catchTags({
        VolumeLost: ({ message }) =>
          WorkerInvalidSpec.make({ kind: request.kind, reason: message }),
      }),
    );
    return yield* engine.createContainer({ ...spec, mounts });
  });

  const start = (containerId: ContainerId) =>
    orVanished(containerId)(engine.startContainer(containerId, "worker"));

  const remove = (containerId: ContainerId) =>
    orGone(engine.removeContainer(containerId, { force: true }));

  /** The last bytes of the output, masked before they are cut. */
  const readLogs = (containerId: ContainerId) => {
    const read = Effect.suspend(() => {
      let kept: Array<Masking.MaskedBytes> = [];
      let bytes = 0;
      return engine.logs(containerId).pipe(
        Bounded.each(({ chunk }) =>
          Effect.sync(() => {
            kept.push(chunk);
            bytes += chunk.length;
            if (bytes < 2 * MAX_LOG_BYTES) return;
            kept = [Masking.tailOf(kept, MAX_LOG_BYTES)];
            bytes = MAX_LOG_BYTES;
          }),
        ),
        orVanished(containerId),
        Effect.map(() => Masking.decode(Masking.tailOf(kept, MAX_LOG_BYTES))),
      );
    });
    const cause = "the log stream never ended";
    return retryOffline(read).pipe(
      Effect.timeoutOrElse({
        duration: HARVEST_TIMEOUT,
        orElse: () => EngineOffline.make({ operation: "worker logs", containerId, cause }),
      }),
    );
  };

  const harvest = Effect.fn("WorkerRunner.harvest")(function* (containerId: ContainerId) {
    const { state } = yield* engine
      .inspectContainer(containerId)
      .pipe(orVanished(containerId), confirm);
    if (state.status !== "exited" || state.finishedAt === null) {
      return yield* WorkerVanished.make({ containerId });
    }
    const logs = yield* readLogs(containerId);
    return { containerId, exitCode: state.exitCode, logs };
  });

  const stopAndKill = Effect.fn("WorkerRunner.stopAndKill")(function* (containerId: ContainerId) {
    yield* orGone(engine.stopContainer(containerId, { timeoutSeconds: STOP_GRACE_SECONDS }));
    const phase = yield* inspectPhase(containerId).pipe(
      Effect.catchTags({ WorkerVanished: () => Effect.succeed("exited") }),
    );
    if (phase !== "running") return;
    yield* engine
      .killContainer(containerId)
      .pipe(orGone, Effect.catchTags({ EngineConflict: () => Effect.void }));
    yield* orGone(engine.waitContainer(containerId)).pipe(Effect.timeoutOption(KILL_WAIT));
  });

  /** Removes the step's other containers, so that none of them is ever taken for its worker. */
  const removeStrays = Effect.fn("WorkerRunner.removeStrays")(function* (
    { operationId, stepIdx }: WorkerRequest,
    kept?: ContainerId,
  ) {
    const found = yield* findContainers(operationId, stepIdx);
    yield* Effect.forEach(
      Arr.filter(found, (id) => id !== kept),
      (id) => Effect.andThen(stopAndKill(id), remove(id)),
      { concurrency: 1, discard: true },
    );
  });

  const finishTimeout = Effect.fn("WorkerRunner.finishTimeout")(function* <E, R>(
    containerId: ContainerId,
    deadlineAt: number,
    startedAt: number,
    hooks: WorkerHooks<E, R>,
  ) {
    const phase = yield* stopAndKill(containerId).pipe(
      Effect.andThen(inspectPhase(containerId)),
      confirm,
    );
    if (phase === "running") return yield* WorkerUnstoppable.make({ containerId });
    const logs = yield* readLogs(containerId);
    const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);
    const timeout = { containerId, deadlineAt, durationMs, logs };
    yield* hooks.onTimedOut?.(timeout) ?? Effect.void;
    yield* remove(containerId);
    return yield* WorkerTimedOut.make(timeout);
  });

  const finish = Effect.fn("WorkerRunner.finish")(function* (result: WorkerResult) {
    yield* remove(result.containerId);
    const failure = classifyFailure(result.exitCode, result.logs);
    if (failure !== undefined) return yield* failure;
    return result;
  });

  const afterExit = Effect.fn("WorkerRunner.afterExit")(function* <E, R>(
    containerId: ContainerId,
    hooks: WorkerHooks<E, R>,
  ) {
    const result = yield* harvest(containerId);
    yield* hooks.onExited?.(result) ?? Effect.void;
    return yield* finish(result);
  });

  const follow = Effect.fn("WorkerRunner.follow")(function* <E, R>(
    containerId: ContainerId,
    deadlineAt: number,
    hooks: WorkerHooks<E, R>,
    { phase, startedAt, finishedAt }: Seen,
  ) {
    const remaining = deadlineAt - (yield* Clock.currentTimeMillis);
    if (phase === "running" && remaining > 0) {
      const exited = yield* engine
        .waitContainer(containerId)
        .pipe(orVanished(containerId), retryOffline, Effect.timeoutOption(remaining));
      if (Option.isSome(exited)) return yield* afterExit(containerId, hooks);
    }
    if (phase === "exited" && finishedAt !== undefined && finishedAt < deadlineAt) {
      return yield* afterExit(containerId, hooks);
    }
    return yield* finishTimeout(containerId, deadlineAt, startedAt ?? deadlineAt, hooks);
  });

  const launch = Effect.fn("WorkerRunner.launch")(function* <E, R>(
    request: WorkerRequest,
    containerId: ContainerId,
    hooks: WorkerHooks<E, R>,
  ) {
    const begun = yield* Clock.currentTimeMillis;
    const deadlineAt = begun + deadlineMsOf(request);
    yield* hooks.beforeStart?.(containerId, deadlineAt) ?? Effect.void;
    const remaining = deadlineAt - (yield* Clock.currentTimeMillis);
    if (remaining <= 0) return yield* finishTimeout(containerId, deadlineAt, begun, hooks);
    // The reply to a start may be lost, and so may the start itself.
    const found = yield* start(containerId).pipe(
      Effect.catchTags({ EngineOffline: () => Effect.void }),
      Effect.andThen(observe(containerId, deadlineAt)),
      Loops.repeat({
        while: (state) => state !== null && neverDispatched(state),
        schedule: Schedule.spaced("250 millis"),
      }),
      Effect.timeoutOption(remaining),
      Effect.map(Option.getOrNull),
    );
    if (found === null) return yield* finishTimeout(containerId, deadlineAt, begun, hooks);
    if (lostTask(found)) return yield* WorkerVanished.make({ containerId });
    return yield* follow(containerId, deadlineAt, hooks, found);
  });

  const recover = Effect.fn("WorkerRunner.recover")(function* <E, R>(
    request: WorkerRequest,
    from: Extract<WorkerCheckpoint, { phase: "created" | "started" }>,
    hooks: WorkerHooks<E, R>,
  ) {
    const { containerId } = from;
    const allowed = deadlineMsOf(request);
    const recorded = from.phase === "started" ? from.deadlineAt : undefined;
    const found = yield* recorded === undefined
      ? seen(containerId)
      : observe(containerId, recorded);
    const now = yield* Clock.currentTimeMillis;
    // A paused backup starts its copy outside the runner, while its writers are frozen.
    const deadlineAt = recorded ?? (found?.startedAt ?? now) + allowed;
    if (found === null) {
      return yield* finishTimeout(containerId, deadlineAt, deadlineAt - allowed, hooks);
    }
    switch (recoveryOf(from.phase, request.kind, found)) {
      case "vanished":
        return yield* WorkerVanished.make({ containerId });
      case "launch":
        return yield* launch(request, containerId, hooks);
      case "follow":
        return yield* follow(containerId, deadlineAt, hooks, found);
    }
  });

  /** Goes on from the recorded checkpoint, and removes every other container of the step. */
  const resume = Effect.fn("WorkerRunner.resume")(function* <E = never, R = never>(
    request: WorkerRequest,
    from: WorkerResume,
    hooks: WorkerHooks<E, R> = {},
  ) {
    if (from.phase === "started") {
      // The recorded deadline runs on while strays go. The step ends only once they are gone.
      return yield* Attached.during(
        Effect.result(removeStrays(request, from.containerId)),
        Effect.fnUntraced(function* (strays) {
          const result = yield* Effect.result(recover(request, from, hooks));
          const cleaned = yield* Fiber.join(strays);
          const value = yield* Effect.fromResult(result);
          yield* Effect.fromResult(cleaned);
          return value;
        }),
      );
    }
    yield* removeStrays(request, from.phase === "fresh" ? undefined : from.containerId);
    switch (from.phase) {
      case "fresh": {
        const containerId = yield* create(request);
        yield* hooks.onCreated?.(containerId) ?? Effect.void;
        return yield* launch(request, containerId, hooks);
      }
      case "created":
        return yield* recover(request, from, hooks);
      case "exited": {
        const { containerId, exitCode, logs } = from;
        return yield* finish({ containerId, exitCode, logs });
      }
      case "timed_out": {
        const { containerId, deadlineAt, durationMs, logs } = from;
        yield* remove(containerId);
        return yield* WorkerTimedOut.make({ containerId, deadlineAt, durationMs, logs });
      }
    }
  });

  /** Creates, starts, awaits and removes a worker. Fails when it exits with anything but 0. */
  const run = <E = never, R = never>(request: WorkerRequest, hooks?: WorkerHooks<E, R>) =>
    resume(request, { phase: "fresh" }, hooks);

  return {
    run,
    resume,
    findContainer,
    findContainers,
    inspectPhase,
    create,
    start,
    stopAndKill,
    harvest,
    remove,
  };
});

export class WorkerRunner extends Context.Service<WorkerRunner>()("alloco/worker/WorkerRunner", {
  make,
}) {}

export const layer = Layer.effect(WorkerRunner, make);
