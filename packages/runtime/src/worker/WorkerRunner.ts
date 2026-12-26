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
import * as Result from "effect/Result";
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
import {
  buildWorkerCreateSpec,
  classifyFailure,
  deadlineMsOf,
  stepLabels,
  type WorkerRequest,
} from "./WorkerSpecs.ts";

type WorkerPhase = "created" | "running" | "exited";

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

export interface WorkerHooks<E, R> {
  readonly onCreated?: (containerId: ContainerId) => Effect.Effect<void, E, R>;
  /** Commits the deadline before dispatch. A crash after this point can lose the start reply. */
  readonly beforeStart?: (
    containerId: ContainerId,
    deadlineAt: number,
  ) => Effect.Effect<void, E, R>;
  readonly onExited?: (result: WorkerResult) => Effect.Effect<void, E, R>;
  readonly onTimedOut?: (timeout: WorkerTimeoutRecord) => Effect.Effect<void, E, R>;
}

interface Seen {
  readonly phase: WorkerPhase;
  readonly startedAt: number | undefined;
  readonly finishedAt: number | undefined;
}

interface Shape {
  /** Creates, starts, awaits, harvests, and removes a worker; fails on non-zero exit. */
  readonly run: <E = never, R = never>(
    request: WorkerRequest,
    hooks?: WorkerHooks<E, R>,
  ) => Effect.Effect<WorkerResult, WorkerError | E, R>;
  /** Resumes a worker from a recorded checkpoint, removing any stray containers for the step. */
  readonly resume: <E = never, R = never>(
    request: WorkerRequest,
    from: WorkerResume,
    hooks?: WorkerHooks<E, R>,
  ) => Effect.Effect<WorkerResult, WorkerError | E, R>;
  readonly findContainer: (
    operationId: Ids.OperationId,
    stepIdx: number,
  ) => Effect.Effect<Option.Option<ContainerId>, EngineFailure>;
  readonly findContainers: (
    operationId: Ids.OperationId,
    stepIdx: number,
  ) => Effect.Effect<ReadonlyArray<ContainerId>, EngineFailure>;
  readonly inspectPhase: (
    containerId: ContainerId,
  ) => Effect.Effect<WorkerPhase, WorkerVanished | EngineFailure>;
  readonly create: (
    request: WorkerRequest,
  ) => Effect.Effect<ContainerId, WorkerInvalidSpec | EngineFailure>;
  readonly start: (containerId: ContainerId) => Effect.Effect<void, WorkerVanished | EngineFailure>;
  readonly stopAndKill: (containerId: ContainerId) => Effect.Effect<void, EngineFailure>;
  /** Reads exit code and the last `maxLogBytes` of UTF-8 logs. */
  readonly harvest: (
    containerId: ContainerId,
    maxLogBytes?: number,
  ) => Effect.Effect<WorkerResult, WorkerVanished | WorkerUnstoppable | EngineFailure>;
  /** Force-removes the container; succeeds if already gone. */
  readonly remove: (containerId: ContainerId) => Effect.Effect<void, EngineFailure>;
}

export class WorkerRunner extends Context.Service<WorkerRunner, Shape>()(
  "alloco/worker/WorkerRunner",
) {}

const STOP_GRACE_SECONDS = 10;
const DEFAULT_MAX_LOG_BYTES = 64 * 1024;
// Bound wait after SIGKILL so processes stuck in kernel D-state or wedged shims surface as WorkerUnstoppable.
const KILL_WAIT = Duration.seconds(30);
const HARVEST_TIMEOUT = Duration.seconds(60);

const phaseOf = (status: string): WorkerPhase => {
  if (status === "created") return "created";
  return status === "running" || status === "paused" || status === "restarting"
    ? "running"
    : "exited";
};

const epochMillis = (iso: string | null): number | undefined =>
  iso === null
    ? undefined
    : Option.getOrUndefined(Option.map(DateTime.make(iso), DateTime.toEpochMillis));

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

/** Read-only jobs, scratch replaced from the start, and preparation of an unmounted volume. */
// A second restore can report mutated:false after the first already emptied the volume.
const repeatable = new Set<WorkerRequest["kind"]>([
  "resolve-user",
  "restore-check",
  "backup-copy",
  "backup-pack",
  "seed",
  "hand-over",
  "permissions",
]);

const neverDispatched = (found: Seen) => found.phase === "created" && found.startedAt === undefined;

const lostTask = (found: Seen) =>
  found.phase === "created" || (found.phase === "exited" && found.finishedAt === undefined);

const noHooks: WorkerHooks<never, never> = {};

const make = Effect.gen(function* () {
  const engine = yield* Engine;

  const vanished = (containerId: ContainerId) => () =>
    Effect.fail(WorkerVanished.make({ containerId }));

  const findContainers: Shape["findContainers"] = (operationId, stepIdx) =>
    Effect.map(engine.listContainers(stepLabels(operationId, stepIdx)), (found) =>
      Arr.map(Arr.filter(found, isStepWorker), (container) => container.id),
    );

  const findContainer: Shape["findContainer"] = (operationId, stepIdx) =>
    Effect.map(findContainers(operationId, stepIdx), Arr.head);

  const seen = (containerId: ContainerId) =>
    engine.inspectContainer(containerId).pipe(
      Effect.map((inspect): Seen => ({
        phase: phaseOf(inspect.state.status),
        startedAt: epochMillis(inspect.state.startedAt),
        finishedAt: epochMillis(inspect.state.finishedAt),
      })),
      Effect.catchTags({ EngineNotFound: vanished(containerId) }),
    );

  const observe = Effect.fnUntraced(function* (id: ContainerId, deadlineAt: number) {
    const remaining = deadlineAt - (yield* Clock.currentTimeMillis);
    if (remaining <= 0) return yield* confirm(seen(id));
    return yield* seen(id).pipe(
      retryOffline,
      Effect.timeoutOrElse({
        duration: Duration.millis(remaining),
        orElse: () => Effect.succeed(null),
      }),
    );
  });

  const inspectPhase: Shape["inspectPhase"] = (containerId) =>
    Effect.map(seen(containerId), (found) => found.phase);

  const create: Shape["create"] = Effect.fn("WorkerRunner.create")(function* (request) {
    const spec = buildWorkerCreateSpec(request, engine.installation);
    if (Result.isFailure(spec)) return yield* spec.failure;
    const mounts = yield* workerMounts(engine, request).pipe(
      Effect.catchTags({
        VolumeLost: (lost) =>
          Effect.fail(WorkerInvalidSpec.make({ kind: request.kind, reason: lost.message })),
      }),
    );
    return yield* engine.createContainer({ ...spec.success, mounts });
  });

  const start: Shape["start"] = (containerId) =>
    engine.startContainer(containerId, "worker").pipe(
      Effect.catchTags({
        EngineNotFound: vanished(containerId),
      }),
    );

  const remove: Shape["remove"] = (containerId) =>
    engine.removeContainer(containerId, { force: true }).pipe(
      Effect.catchTags({
        EngineNotFound: () => Effect.void,
      }),
    );

  const readLogs = (containerId: ContainerId, maxLogBytes: number) => {
    const read = Effect.gen(function* () {
      let kept: Array<Masking.MaskedBytes> = [];
      let bytes = 0;
      yield* engine.logs(containerId).pipe(
        Bounded.each(({ chunk }) =>
          Effect.sync(() => {
            kept.push(chunk);
            bytes += chunk.length;
            if (bytes < 2 * maxLogBytes) return;
            kept = [Masking.tailOf(kept, maxLogBytes)];
            bytes = maxLogBytes;
          }),
        ),
        Effect.catchTags({
          EngineNotFound: vanished(containerId),
        }),
      );
      return Masking.decode(Masking.tailOf(kept, maxLogBytes));
    });
    return read.pipe(
      retryOffline,
      Effect.timeoutOrElse({
        duration: HARVEST_TIMEOUT,
        orElse: () =>
          Effect.fail(
            EngineOffline.make({
              operation: "worker logs",
              containerId,
              cause: "the log stream never ended",
            }),
          ),
      }),
    );
  };

  const harvest: Shape["harvest"] = Effect.fn("WorkerRunner.harvest")(function* (
    containerId,
    maxLogBytes = DEFAULT_MAX_LOG_BYTES,
  ) {
    const { state } = yield* engine
      .inspectContainer(containerId)
      .pipe(Effect.catchTags({ EngineNotFound: vanished(containerId) }), confirm);
    if (state.status !== "exited" || state.finishedAt === null)
      return yield* vanished(containerId)();
    const logs = yield* readLogs(containerId, maxLogBytes);
    return { containerId, exitCode: state.exitCode, logs };
  });

  const stopAndKill: Shape["stopAndKill"] = Effect.fn("WorkerRunner.stopAndKill")(
    function* (containerId) {
      yield* engine.stopContainer(containerId, { timeoutSeconds: STOP_GRACE_SECONDS }).pipe(
        Effect.catchTags({
          EngineNotFound: () => Effect.void,
        }),
      );
      const afterStop = yield* inspectPhase(containerId).pipe(
        Effect.catchTags({ WorkerVanished: () => Effect.succeed(null) }),
      );
      if (afterStop === "running") {
        yield* engine.killContainer(containerId).pipe(
          Effect.catchTags({
            EngineNotFound: () => Effect.void,
            EngineConflict: () => Effect.void,
          }),
        );
        yield* engine.waitContainer(containerId).pipe(
          Effect.catchTags({
            EngineNotFound: () => Effect.void,
          }),
          Effect.timeoutOption(KILL_WAIT),
        );
      }
    },
  );

  // Remove all step-labeled containers except `kept` so recreated strays are never adopted.
  const removeStrays = Effect.fn("WorkerRunner.removeStrays")(function* (
    request: WorkerRequest,
    kept: ContainerId | undefined,
  ) {
    const found = yield* findContainers(request.operationId, request.stepIdx);
    const strays = Arr.filter(found, (id) => id !== kept);
    yield* Effect.forEach(strays, (id) => Effect.andThen(stopAndKill(id), remove(id)), {
      concurrency: 1,
      discard: true,
    });
  });

  const finishTimeout = Effect.fn("WorkerRunner.finishTimeout")(function* <E, R>(
    containerId: ContainerId,
    deadlineAt: number,
    startedAt: number | undefined,
    hooks: WorkerHooks<E, R>,
  ) {
    const confirmed = yield* stopAndKill(containerId).pipe(
      Effect.andThen(inspectPhase(containerId)),
      confirm,
    );
    if (confirmed === "running") return yield* WorkerUnstoppable.make({ containerId });
    const logs = yield* readLogs(containerId, DEFAULT_MAX_LOG_BYTES);
    const now = yield* Clock.currentTimeMillis;
    const timeout: WorkerTimeoutRecord = {
      containerId,
      deadlineAt,
      durationMs: Math.max(0, now - (startedAt ?? deadlineAt)),
      logs,
    };
    if (hooks.onTimedOut !== undefined) yield* hooks.onTimedOut(timeout);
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
    if (hooks.onExited !== undefined) yield* hooks.onExited(result);
    return yield* finish(result);
  });

  const follow = Effect.fn("WorkerRunner.follow")(function* <E, R>(
    containerId: ContainerId,
    deadlineAt: number,
    hooks: WorkerHooks<E, R>,
    found: Seen,
  ) {
    if (
      found.phase === "exited" &&
      found.finishedAt !== undefined &&
      found.finishedAt < deadlineAt
    ) {
      return yield* afterExit(containerId, hooks);
    }
    const now = yield* Clock.currentTimeMillis;
    if (found.phase === "running" && now < deadlineAt) {
      const exited = yield* engine
        .waitContainer(containerId)
        .pipe(
          Effect.catchTags({ EngineNotFound: vanished(containerId) }),
          retryOffline,
          Effect.timeoutOption(Duration.millis(deadlineAt - now)),
        );
      if (Option.isSome(exited)) return yield* afterExit(containerId, hooks);
    }
    return yield* finishTimeout(containerId, deadlineAt, found.startedAt, hooks);
  });

  const launch = Effect.fn("WorkerRunner.launch")(function* <E, R>(
    request: WorkerRequest,
    containerId: ContainerId,
    hooks: WorkerHooks<E, R>,
  ) {
    const begun = yield* Clock.currentTimeMillis;
    const deadlineAt = begun + deadlineMsOf(request);
    if (hooks.beforeStart !== undefined) {
      yield* hooks.beforeStart(containerId, deadlineAt);
    }
    const remaining = deadlineAt - (yield* Clock.currentTimeMillis);
    if (remaining <= 0) return yield* finishTimeout(containerId, deadlineAt, begun, hooks);
    const found = yield* start(containerId).pipe(
      Effect.catchTags({ EngineOffline: () => Effect.void }),
      Effect.andThen(observe(containerId, deadlineAt)),
      Loops.repeat({
        while: (state) => state !== null && neverDispatched(state),
        schedule: Schedule.spaced("250 millis"),
      }),
      Effect.timeoutOrElse({
        duration: Duration.millis(remaining),
        orElse: () => Effect.succeed(null),
      }),
    );
    if (found === null) return yield* finishTimeout(containerId, deadlineAt, begun, hooks);
    if (lostTask(found)) return yield* vanished(containerId)();
    return yield* follow(containerId, deadlineAt, hooks, found);
  });

  const recover = Effect.fn("WorkerRunner.recover")(function* <E, R>(
    request: WorkerRequest,
    from: Extract<WorkerCheckpoint, { phase: "created" | "started" }>,
    hooks: WorkerHooks<E, R>,
  ) {
    const { containerId } = from;
    if (from.phase === "created") {
      const found = yield* seen(containerId);
      if (found.phase === "created") return yield* launch(request, containerId, hooks);
      // A paused backup starts its copy outside the runner, while its writers are frozen.
      const deadlineAt =
        (found.startedAt ?? (yield* Clock.currentTimeMillis)) + deadlineMsOf(request);
      return yield* follow(containerId, deadlineAt, hooks, found);
    }
    const { deadlineAt } = from;
    const found = yield* observe(containerId, deadlineAt);
    if (found === null)
      return yield* finishTimeout(
        containerId,
        deadlineAt,
        deadlineAt - deadlineMsOf(request),
        hooks,
      );
    // A reboot erases the shim, including its exit status, even if Start already ran.
    if (lostTask(found)) {
      if (!neverDispatched(found) && !repeatable.has(request.kind))
        return yield* vanished(containerId)();
      return yield* launch(request, containerId, hooks);
    }
    return yield* follow(containerId, deadlineAt, hooks, found);
  });

  const resume: Shape["resume"] = Effect.fn("WorkerRunner.resume")(function* <E, R>(
    request: WorkerRequest,
    from: WorkerResume,
    hooks: WorkerHooks<E, R> = noHooks,
  ) {
    if (from.phase === "started") {
      // Arm the recorded worker's deadline immediately while clearing strays concurrently;
      // wait for stray cleanup before returning so the step stays locked until duplicates exit.
      return yield* Attached.during(
        Effect.result(removeStrays(request, from.containerId)),
        Effect.fnUntraced(function* (strays) {
          const result = yield* Effect.result(recover(request, from, hooks));
          const cleaned = yield* Fiber.join(strays);
          if (result._tag === "Failure") return yield* Effect.fail(result.failure);
          if (cleaned._tag === "Failure") return yield* cleaned.failure;
          return result.success;
        }),
      );
    }
    yield* removeStrays(request, from.phase === "fresh" ? undefined : from.containerId);
    switch (from.phase) {
      case "fresh": {
        const containerId = yield* create(request);
        if (hooks.onCreated !== undefined) yield* hooks.onCreated(containerId);
        return yield* launch(request, containerId, hooks);
      }
      case "created":
        return yield* recover(request, from, hooks);
      case "exited":
        return yield* finish({
          containerId: from.containerId,
          exitCode: from.exitCode,
          logs: from.logs,
        });
      case "timed_out":
        yield* remove(from.containerId);
        return yield* WorkerTimedOut.make({
          containerId: from.containerId,
          deadlineAt: from.deadlineAt,
          durationMs: from.durationMs,
          logs: from.logs,
        });
    }
  });

  const run: Shape["run"] = (request, hooks) => resume(request, { phase: "fresh" }, hooks);

  return WorkerRunner.of({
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
  });
});

export const layer = Layer.effect(WorkerRunner, make);
