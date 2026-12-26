import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

import { EngineConflict, type EngineFailure, EngineOffline } from "../EngineErrors.ts";
import { Tasks, TaskStatus, type Timestamp } from "./ContainerdMessages.ts";
import type * as Grpc from "./Grpc.ts";
import { SIGKILL } from "./Signals.ts";

/** containerd's `UnknownExitStatus`: the process ended while nothing could record how. */
export const UNKNOWN_EXIT = 255;
const DISCARD_TIMEOUT = "10 seconds";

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

/** Ends a process that may or may not have started: containerd only deletes one that is not running. */
export const discard = (connection: Grpc.Connection, process: ProcessKey, ask: Grpc.Ask) =>
  connection
    .call(Tasks.Kill, { ...process, signal: SIGKILL }, ask)
    .pipe(
      Effect.andThen(exitOf(connection, process, ask)),
      Effect.timeout(DISCARD_TIMEOUT),
      Effect.ignore,
      Effect.andThen(
        process.exec_id === undefined
          ? connection.call(Tasks.Delete, { container_id: process.container_id }, ask)
          : connection.call(Tasks.DeleteProcess, process, ask),
      ),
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

/** Runs `abandon` when `creating` fails, unless the task belongs to something else. */
export const abandoning = <A, E extends EngineFailure, R, R2>(
  creating: Effect.Effect<A, E, R>,
  abandon: Effect.Effect<unknown, never, R2>,
) =>
  Effect.onError(creating, (cause) =>
    Option.exists(Cause.findErrorOption(cause), isTaken) ? Effect.void : abandon,
  );

const TRIES = 40;
const TRIES_BEFORE_ABANDONED = 20;

/**
 * Starts again when containerd's restart monitor, or a client that was killed, is creating the same
 * task. `starting` must find the container running once the other one has started it, and run
 * `free` before it creates a task. A task that nothing started within 5 seconds is abandoned.
 */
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
  Effect.suspend(() => {
    let tries = 0;
    return Bounded.retry(
      Effect.suspend(() => {
        tries += 1;
        return starting((operation, id, task, remove) => {
          if (task === null) return Effect.void;
          return task.status === TaskStatus.created && tries <= TRIES_BEFORE_ABANDONED
            ? EngineConflict.make({ operation, detail: `task ${id}: already exists` })
            : remove;
        });
      }),
      { while: isTaken, schedule: Schedule.spaced("250 millis"), times: TRIES },
    );
  });
