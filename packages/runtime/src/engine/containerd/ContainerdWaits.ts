import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import type { EngineFailure } from "../EngineErrors.ts";
import { Tasks, TaskStatus } from "./ContainerdMessages.ts";
import type * as Grpc from "./Grpc.ts";
import { SIGKILL } from "./Signals.ts";

/** containerd's `UnknownExitStatus`: the process ended while nothing could record how. */
export const UNKNOWN_EXIT = 255;
const DISCARD_TIMEOUT = "10 seconds";

interface ProcessKey {
  readonly container_id: string;
  readonly exec_id?: string;
}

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
    Effect.flatMap(connection.call(Tasks.Get, process, ask), ({ process: found }) =>
      found?.status === TaskStatus.stopped
        ? Effect.succeed(found.exit_status)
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
