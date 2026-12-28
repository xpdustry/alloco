import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { EngineConflict, EngineError, type EngineFailure, EngineOffline } from "../EngineErrors.ts";
import { Containers, Tasks, TaskStatus, type Timestamp, Version } from "./ContainerdMessages.ts";
import * as Restarts from "./ContainerdRestarts.ts";
import type * as Grpc from "./Grpc.ts";
import { SIGKILL } from "./Signals.ts";

/** containerd's `UnknownExitStatus`: the process ended while nothing could record how. */
export const UNKNOWN_EXIT = 255;
const DISCARD_TIMEOUT = "10 seconds";
const KILL_TIMEOUT = "30 seconds";

export const askOf = (operation: string, id: string): Grpc.Ask => ({
  operation,
  target: { kind: "container", id },
});

export const listContainers = (
  connection: Grpc.Connection,
  operation: string,
  filters?: ReadonlyArray<string>,
) =>
  connection
    .stream(Containers.ListStream, filters === undefined ? {} : { filters }, { operation })
    .pipe(
      Stream.runCollect,
      Effect.map((answers) =>
        Arr.flatMap(answers, ({ container }) => (container === undefined ? [] : [container])),
      ),
    );

export const deleteTask = (connection: Grpc.Connection, operation: string, id: string) =>
  connection.call(Tasks.Delete, { container_id: id }, askOf(operation, id)).pipe(
    // A shim that died fails the call until containerd has cleaned up after it.
    Bounded.retry({
      times: 8,
      while: (error) => error._tag === "EngineError",
      schedule: Schedule.spaced("250 millis"),
    }),
    Effect.asVoid,
    Effect.catchTags({ EngineNotFound: () => Effect.void }),
  );

export const killAndWait = (
  connection: Grpc.Connection,
  operation: string,
  id: string,
  timeout: Duration.Input = KILL_TIMEOUT,
) =>
  connection.call(Tasks.Kill, { container_id: id, signal: SIGKILL }, askOf(operation, id)).pipe(
    Effect.asVoid,
    Effect.catchTags({ EngineNotFound: () => Effect.void }),
    Effect.andThen(exitOf(connection, { container_id: id }, askOf(operation, id))),
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        EngineError.make({ operation, detail: `Container ${id} did not end after SIGKILL.` }),
    }),
    Effect.asVoid,
  );

const OLDEST_MAJOR = 2;

export const readVersion = (connection: Grpc.Connection) =>
  Effect.map(
    connection.call(Version.Version, {}, { operation: "version" }),
    (answer) => answer.version,
  );

export const requireSupportedVersion = Effect.fnUntraced(function* (found: string) {
  const major = Number(/^v?(?<major>\d+)\./u.exec(found)?.groups?.["major"]);
  if (major >= OLDEST_MAJOR) return;
  return yield* EngineError.make({
    operation: "version",
    detail: `containerd ${found} is too old. alloco needs ${OLDEST_MAJOR}.0 or newer.`,
  });
});

export const relabel = (
  connection: Grpc.Connection,
  operation: string,
  id: string,
  labels: Readonly<Record<string, string>>,
) =>
  Effect.asVoid(
    connection.call(Containers.Update, Restarts.relabelled(id, labels), askOf(operation, id)),
  );

interface ProcessKey {
  readonly container_id: string;
  readonly exec_id?: string;
}

type Status = (typeof TaskStatus)[keyof typeof TaskStatus];
type Stopped = typeof TaskStatus.stopped;
export type Process =
  | { readonly status: Exclude<Status, Stopped>; readonly pid: number }
  | {
      readonly status: Stopped;
      readonly pid: number;
      readonly exitCode: number;
      readonly exitedAt: Timestamp | undefined;
    };

/** Tasks.List skips failed reads. Even Get can return UNKNOWN when the shim times out. */
export const processOf = Effect.fnUntraced(function* (
  connection: Grpc.Connection,
  key: ProcessKey,
  ask: Grpc.Ask,
): Effect.fn.Return<Process | null, EngineFailure> {
  const answer = yield* connection
    .call(Tasks.Get, key, ask)
    .pipe(Effect.catchTags({ EngineNotFound: () => Effect.succeed(null) }));
  if (answer === null) return null;
  const process = answer.process;
  switch (process?.status) {
    case TaskStatus.created:
    case TaskStatus.running:
    case TaskStatus.paused:
    case TaskStatus.pausing:
      return { status: process.status, pid: process.pid };
    case TaskStatus.stopped:
      return {
        status: process.status,
        pid: process.pid,
        exitCode: process.exit_status,
        exitedAt: process.exited_at,
      };
    case undefined:
    default:
      return yield* EngineOffline.make({
        operation: ask.operation,
        cause: `containerd returned status ${process?.status}`,
        containerId: key.container_id,
      });
  }
});

/** Start may have reached the shim even when its reply never reached us. */
export const startTask = (connection: Grpc.Connection, id: string, pid: number, ask: Grpc.Ask) => {
  const key = { container_id: id };
  return connection.call(Tasks.Start, key, ask).pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      Effect.flatMap(processOf(connection, key, ask), (task) =>
        task?.status === TaskStatus.running && task.pid === pid ? Effect.void : Effect.fail(error),
      ),
    ),
  );
};

/**
 * The exit code of a container's process, or of a command in it. The shim outlives containerd, so
 * a wait that a restart of containerd cut short is asked again. When the shim itself died, containerd
 * no longer knows the process or reports it as stopped.
 */
export const exitOf = (
  connection: Grpc.Connection,
  process: ProcessKey,
  ask: Grpc.Ask,
): Effect.Effect<number, EngineFailure> => {
  const recorded = (failure: EngineFailure) =>
    Effect.flatMap(processOf(connection, process, ask), (found) =>
      found === null
        ? Effect.succeed(UNKNOWN_EXIT)
        : found.status === TaskStatus.stopped
          ? Effect.succeed(found.exitCode)
          : Effect.fail(failure),
    );
  return connection.call(Tasks.Wait, process, { ...ask, timeout: "unbounded" }).pipe(
    Effect.map(({ exit_status }) => exit_status),
    Effect.catchTags({
      EngineError: recorded,
      EngineConflict: recorded,
      EngineBadRequest: recorded,
    }),
    Loops.retry({
      while: (error) => error._tag === "EngineOffline",
      schedule: Schedule.spaced("250 millis"),
    }),
    Effect.catchTags({ EngineNotFound: () => Effect.succeed(UNKNOWN_EXIT) }),
  );
};

/** Only an exec has an ID of its own. A task's container ID can already name the next run. */
export const discard = (
  connection: Grpc.Connection,
  process: Required<ProcessKey>,
  ask: Grpc.Ask,
) =>
  connection
    .call(Tasks.Kill, { ...process, signal: SIGKILL }, ask)
    .pipe(
      Effect.andThen(exitOf(connection, process, ask)),
      Effect.timeout(DISCARD_TIMEOUT),
      Effect.ignore,
      Effect.andThen(connection.call(Tasks.DeleteProcess, process, ask)),
      Effect.ignore,
    );

/**
 * What containerd says to the loser when two clients start one container: its bundle or its task
 * exists, the other one's delete ended the shim, or that delete took the bundle of a new shim.
 * Only the second has a gRPC code of its own.
 */
const TAKEN =
  /^(?:mkdir \S+: file exists|task \S+: already exists|failed to delete task: ttrpc: closed|failed to start shim: .*no such file or directory)/u;

const isTaken = (error: EngineFailure) => "detail" in error && TAKEN.test(error.detail);

/** Retry containerd's create races. Only a stopped task can be replaced. */
export const untilTaskIsFree = <A, E extends EngineFailure, R>(
  starting: (
    free: <E2, R2>(
      operation: string,
      id: string,
      task: { readonly status: number } | null,
      remove: Effect.Effect<void, E2, R2>,
    ) => Effect.Effect<void, E2 | EngineConflict, R2>,
  ) => Effect.Effect<A, E, R>,
) =>
  Bounded.retry(
    Effect.suspend(() =>
      starting((operation, id, task, remove) => {
        if (task === null) return Effect.void;
        return task.status === TaskStatus.stopped
          ? remove
          : EngineConflict.make({
              operation,
              detail: `Container ${id} already has a task. Check its state before retrying.`,
            });
      }),
    ),
    { while: isTaken, schedule: Schedule.spaced("250 millis"), times: 40 },
  );
