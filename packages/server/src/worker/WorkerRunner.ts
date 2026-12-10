import type { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Engine } from "#engine/Engine.ts";
import { type EngineConflict, type EngineFailure, EngineOffline } from "#engine/Errors.ts";
import { isStepWorker } from "#engine/Labels.ts";
import { ContainerId } from "#engine/Objects.ts";
import { requirePresent } from "#engine/VolumePresence.ts";

import {
  WorkerInvalidSpec,
  type WorkerOutcomeFailure,
  WorkerTimedOut,
  WorkerUnstoppable,
  WorkerVanished,
} from "./Errors.ts";
import * as Masker from "./Masker.ts";
import {
  buildWorkerCreateSpec,
  classifyFailure,
  deadlineMsOf,
  stepLabels,
  type WorkerRequest,
} from "./Specs.ts";

type WorkerPhase = "created" | "running" | "exited";

export interface WorkerResult {
  readonly containerId: ContainerId;
  readonly exitCode: number;
  readonly logs: string;
}

export interface WorkerTimeoutRecord {
  readonly containerId: ContainerId;
  readonly deadlineAt: number;
  readonly durationMs: number;
  readonly logs: string;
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
    logs: Schema.String,
  }),
  Schema.Struct({
    phase: Schema.Literal("timed_out"),
    containerId: ContainerId,
    deadlineAt: Schema.Int,
    durationMs: Schema.Int,
    logs: Schema.String,
  }),
]);
export type WorkerCheckpoint = typeof WorkerCheckpoint.Type;

export type WorkerResume = { readonly phase: "fresh" } | WorkerCheckpoint;

export interface WorkerHooks<E, R> {
  /** Secrets masked from the logs before their tail is cut, so a cut never splits one. */
  readonly redact?: ReadonlyArray<Redacted.Redacted<string>>;
  readonly onCreated?: (containerId: ContainerId) => Effect.Effect<void, E, R>;
  readonly onStarted?: (containerId: ContainerId, deadlineAt: number) => Effect.Effect<void, E, R>;
  readonly onExited?: (result: WorkerResult) => Effect.Effect<void, E, R>;
  readonly onTimedOut?: (timeout: WorkerTimeoutRecord) => Effect.Effect<void, E, R>;
}

interface Seen {
  readonly phase: WorkerPhase;
  readonly startedAt: number | undefined;
  readonly exitCode: number;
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
  /** Waits for exit until `deadlineAt` (epoch ms); on timeout stops, kills, harvests, removes, and fails with `WorkerTimedOut` (or `WorkerUnstoppable` if still running). */
  readonly awaitUntil: (
    containerId: ContainerId,
    deadlineAt: number,
  ) => Effect.Effect<
    { readonly exitCode: number },
    WorkerVanished | WorkerTimedOut | WorkerUnstoppable | EngineFailure
  >;
  readonly stopAndKill: (containerId: ContainerId) => Effect.Effect<void, EngineFailure>;
  /** Reads exit code and the last `maxLogBytes` of UTF-8 logs, `redact` masked from them. */
  readonly harvest: (
    containerId: ContainerId,
    maxLogBytes?: number,
    redact?: ReadonlyArray<Redacted.Redacted<string>>,
  ) => Effect.Effect<WorkerResult, WorkerVanished | EngineFailure>;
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

// Docker returns 409 (before 404) while a container is already dead or being removed.
const isGoneConflict = (error: EngineConflict) =>
  /dead or marked for removal|marked for removal|removal of container .* is already in progress/iu.test(
    error.detail,
  );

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

interface LogTail {
  readonly bytes: Uint8Array;
  readonly truncated: boolean;
}

const emptyTail: LogTail = { bytes: new Uint8Array(0), truncated: false };

const appendTail =
  (max: number) =>
  (kept: LogTail, chunk: Uint8Array): LogTail => {
    if (max <= 0) {
      return { bytes: new Uint8Array(0), truncated: kept.truncated || chunk.length > 0 };
    }
    const total = kept.bytes.length + chunk.length;
    const joined = new Uint8Array(total);
    joined.set(kept.bytes);
    joined.set(chunk, kept.bytes.length);
    return total > max
      ? { bytes: joined.slice(total - max), truncated: true }
      : { bytes: joined, truncated: kept.truncated };
  };

/** Advances past orphaned UTF-8 continuation bytes (10xxxxxx) at the front of a truncated tail. */
const decodeTail = ({ bytes, truncated }: LogTail): string => {
  if (!truncated || bytes.length === 0) return decoder.decode(bytes);
  let start = 0;
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) {
    start += 1;
  }
  return decoder.decode(bytes.subarray(start));
};

const decoder = new TextDecoder("utf-8");

const noHooks: WorkerHooks<never, never> = {};

const make = Effect.gen(function* () {
  const engine = yield* Engine;

  const vanished = (containerId: ContainerId) => () =>
    Effect.fail(WorkerVanished.make({ containerId }));

  const vanishedIfGone = (containerId: ContainerId) => (error: EngineConflict) =>
    isGoneConflict(error) ? vanished(containerId)() : Effect.fail(error);

  const ignoreIfGone = (error: EngineConflict) =>
    isGoneConflict(error) ? Effect.void : Effect.fail(error);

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
        exitCode: inspect.state.exitCode,
      })),
      Effect.catchTags({ EngineNotFound: vanished(containerId) }),
    );

  const inspectPhase: Shape["inspectPhase"] = (containerId) =>
    Effect.map(seen(containerId), (found) => found.phase);

  const requireVolumes = (request: WorkerRequest) =>
    Effect.forEach(
      Arr.filter(request.mounts ?? [], (mount) => mount.type === "volume"),
      (mount) =>
        requirePresent(engine, mount.name).pipe(
          Effect.catchTags({
            VolumeLost: (lost) =>
              Effect.fail(WorkerInvalidSpec.make({ kind: request.kind, reason: lost.message })),
          }),
        ),
      { concurrency: 1, discard: true },
    );

  const create: Shape["create"] = Effect.fn("WorkerRunner.create")(function* (request) {
    const spec = buildWorkerCreateSpec(request, engine.installation);
    if (Result.isFailure(spec)) return yield* spec.failure;
    yield* requireVolumes(request);
    return yield* engine.createContainer(spec.success);
  });

  const start: Shape["start"] = (containerId) =>
    engine.startContainer(containerId).pipe(
      Effect.catchTags({
        EngineNotFound: vanished(containerId),
        EngineConflict: vanishedIfGone(containerId),
      }),
    );

  const remove: Shape["remove"] = (containerId) =>
    engine.removeContainer(containerId, { force: true }).pipe(
      Effect.catchTags({
        EngineNotFound: () => Effect.void,
        EngineConflict: ignoreIfGone,
      }),
    );

  const harvest: Shape["harvest"] = Effect.fn("WorkerRunner.harvest")(function* (
    containerId,
    maxLogBytes = DEFAULT_MAX_LOG_BYTES,
    redact = [],
  ) {
    const inspect = yield* engine
      .inspectContainer(containerId)
      .pipe(Effect.catchTags({ EngineNotFound: vanished(containerId) }));
    if (inspect.state.status === "removing" || inspect.state.status === "dead") {
      return yield* vanished(containerId)();
    }
    const masker = Masker.masker(redact);
    const chunks = new TextDecoder("utf-8");
    const encoder = new TextEncoder();
    const kept = (tail: LogTail, text: string) =>
      appendTail(maxLogBytes)(tail, encoder.encode(masker.push(text)));
    const tail = yield* engine.logs(containerId).pipe(
      Stream.runFold(
        () => emptyTail,
        (tail, output) => kept(tail, chunks.decode(output.chunk, { stream: true })),
      ),
      Effect.map((tail) => {
        const last = kept(tail, chunks.decode());
        return appendTail(maxLogBytes)(last, encoder.encode(masker.flush()));
      }),
      Effect.catchTags({
        EngineNotFound: vanished(containerId),
        EngineConflict: vanishedIfGone(containerId),
      }),
      Effect.timeoutOrElse({
        duration: HARVEST_TIMEOUT,
        orElse: () =>
          Effect.fail(
            EngineOffline.make({ operation: "worker logs", cause: "the log stream never ended" }),
          ),
      }),
    );
    return { containerId, exitCode: inspect.state.exitCode, logs: decodeTail(tail) };
  });

  const stopAndKill: Shape["stopAndKill"] = Effect.fn("WorkerRunner.stopAndKill")(
    function* (containerId) {
      yield* engine.stopContainer(containerId, { timeoutSeconds: STOP_GRACE_SECONDS }).pipe(
        Effect.catchTags({
          EngineNotFound: () => Effect.void,
          EngineConflict: ignoreIfGone,
        }),
      );
      const afterStop = yield* Effect.option(inspectPhase(containerId));
      if (Option.isSome(afterStop) && afterStop.value === "running") {
        yield* engine.killContainer(containerId).pipe(
          Effect.catchTags({
            EngineNotFound: () => Effect.void,
            EngineConflict: () => Effect.void,
          }),
        );
        yield* engine.waitContainer(containerId).pipe(
          Effect.catchTags({
            EngineNotFound: () => Effect.void,
            EngineConflict: ignoreIfGone,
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
    yield* stopAndKill(containerId);
    const confirmed = yield* inspectPhase(containerId);
    if (confirmed === "running") return yield* WorkerUnstoppable.make({ containerId });
    const result = yield* harvest(containerId, DEFAULT_MAX_LOG_BYTES, hooks.redact);
    const now = yield* Clock.currentTimeMillis;
    const timeout: WorkerTimeoutRecord = {
      containerId,
      deadlineAt,
      durationMs: Math.max(0, now - (startedAt ?? deadlineAt)),
      logs: result.logs,
    };
    if (hooks.onTimedOut !== undefined) yield* hooks.onTimedOut(timeout);
    yield* remove(containerId);
    return yield* WorkerTimedOut.make(timeout);
  });

  const waitOrTimeout = Effect.fn("WorkerRunner.waitOrTimeout")(function* <E, R>(
    containerId: ContainerId,
    deadlineAt: number,
    hooks: WorkerHooks<E, R>,
  ) {
    const found = yield* seen(containerId);
    if (found.phase === "exited") return { exitCode: found.exitCode };
    const now = yield* Clock.currentTimeMillis;
    const exited = yield* engine.waitContainer(containerId).pipe(
      Effect.catchTags({
        EngineNotFound: vanished(containerId),
        EngineConflict: vanishedIfGone(containerId),
      }),
      Effect.timeoutOption(Duration.millis(Math.max(0, deadlineAt - now))),
    );
    if (Option.isSome(exited)) return exited.value;
    return yield* finishTimeout(containerId, deadlineAt, found.startedAt, hooks);
  });

  const awaitUntil: Shape["awaitUntil"] = (containerId, deadlineAt) =>
    waitOrTimeout(containerId, deadlineAt, noHooks);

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
    const result = yield* harvest(containerId, DEFAULT_MAX_LOG_BYTES, hooks.redact);
    if (hooks.onExited !== undefined) yield* hooks.onExited(result);
    return yield* finish(result);
  });

  const fromStarted = Effect.fn("WorkerRunner.fromStarted")(function* <E, R>(
    containerId: ContainerId,
    deadlineAt: number,
    hooks: WorkerHooks<E, R>,
  ) {
    yield* waitOrTimeout(containerId, deadlineAt, hooks);
    return yield* afterExit(containerId, hooks);
  });

  /**
   * Runs `onStarted` while enforcing `deadlineAt` concurrently: a blocked checkpoint commit
   * (such as SQLITE_FULL backoff) cannot keep a runaway worker alive past its deadline.
   */
  const recordStartedWithDeadline = Effect.fn("WorkerRunner.recordStartedWithDeadline")(function* <
    E,
    R,
  >(
    containerId: ContainerId,
    deadlineAt: number,
    startedAt: number | undefined,
    hooks: WorkerHooks<E, R>,
  ) {
    if (hooks.onStarted === undefined) return yield* fromStarted(containerId, deadlineAt, hooks);
    const notify = hooks.onStarted;
    let expired = false;
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.forkScoped(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            yield* Effect.sleep(Duration.millis(Math.max(0, deadlineAt - now)));
            const phase = yield* Effect.option(inspectPhase(containerId));
            if (Option.isSome(phase) && phase.value === "running") {
              expired = true;
              yield* Effect.ignore(stopAndKill(containerId));
            }
          }),
        );
        yield* notify(containerId, deadlineAt);
      }),
    );
    return expired
      ? yield* finishTimeout(containerId, deadlineAt, startedAt, hooks)
      : yield* fromStarted(containerId, deadlineAt, hooks);
  });

  const launch = Effect.fn("WorkerRunner.launch")(function* <E, R>(
    request: WorkerRequest,
    containerId: ContainerId,
    hooks: WorkerHooks<E, R>,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    const deadlineAt = startedAt + deadlineMsOf(request);
    yield* start(containerId);
    return yield* recordStartedWithDeadline(containerId, deadlineAt, startedAt, hooks);
  });

  /** A container recorded as created may have started (or even exited) before the restart. */
  const fromCreated = Effect.fn("WorkerRunner.fromCreated")(function* <E, R>(
    request: WorkerRequest,
    containerId: ContainerId,
    hooks: WorkerHooks<E, R>,
  ) {
    const found = yield* seen(containerId);
    if (found.phase === "created") return yield* launch(request, containerId, hooks);
    if (found.phase === "exited") return yield* afterExit(containerId, hooks);
    const deadlineAt =
      (found.startedAt ?? (yield* Clock.currentTimeMillis)) + deadlineMsOf(request);
    return yield* recordStartedWithDeadline(containerId, deadlineAt, found.startedAt, hooks);
  });

  const resume: Shape["resume"] = Effect.fn("WorkerRunner.resume")(function* <E, R>(
    request: WorkerRequest,
    from: WorkerResume,
    hooks: WorkerHooks<E, R> = noHooks,
  ) {
    if (from.phase === "started") {
      // Arm the recorded worker's deadline immediately while clearing strays concurrently;
      // wait for stray cleanup before returning so the step stays locked until duplicates exit.
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const strays = yield* removeStrays(request, from.containerId).pipe(
            Effect.result,
            Effect.forkScoped,
          );
          const result = yield* Effect.gen(function* () {
            const found = yield* seen(from.containerId);
            if (found.phase === "exited") return yield* afterExit(from.containerId, hooks);
            if (found.phase === "created") yield* start(from.containerId);
            return yield* fromStarted(from.containerId, from.deadlineAt, hooks);
          }).pipe(Effect.result);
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
        return yield* fromCreated(request, from.containerId, hooks);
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
    awaitUntil,
    stopAndKill,
    harvest,
    remove,
  });
});

export const layer = Layer.effect(WorkerRunner, make);
