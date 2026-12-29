/** The processes of containers, and of commands in them, through containerd's task API. */
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { EngineConflict, EngineError, type EngineFailure, EngineOffline } from "../EngineErrors.ts";
import * as Api from "./ContainerdMessages.ts";
import { aboutContainer, type Connection } from "./Grpc.ts";
import { SIGKILL } from "./Signals.ts";

/** containerd's `UnknownExitStatus`: the process ended while nothing could record how. */
export const UNKNOWN_EXIT = 255;
const KILL_TIMEOUT = "30 seconds";
const DISCARD_TIMEOUT = "10 seconds";
const RETRY = Schedule.spaced("250 millis");

const { TaskStatus } = Api;
type Status = (typeof TaskStatus)[keyof typeof TaskStatus];
export interface Process {
  readonly status: Status;
  readonly pid: number;
  /** Means nothing before it `stopped`. */
  readonly exitCode: number;
  readonly exitedAt: Api.Timestamp | undefined;
}

const isStatus = (status: number | undefined): status is Status =>
  Object.values(TaskStatus).some((known) => known === status);

/**
 * What containerd says to the loser when two clients start one container: its bundle or its task
 * exists, the other one's delete ended the shim, or that delete took the bundle of a new shim.
 * Only the second has a gRPC code of its own.
 */
const TAKEN =
  /^(?:mkdir \S+: file exists|task \S+: already exists|failed to delete task: ttrpc: closed|failed to start shim: .*no such file or directory)/u;

/** Tries a start again that lost such a race. */
export const retryingRaces = <A, R>(start: Effect.Effect<A, EngineFailure, R>) =>
  Bounded.retry(start, {
    while: (error) => "detail" in error && TAKEN.test(error.detail),
    schedule: RETRY,
    times: 40,
  });

export const make = ({ call }: Pick<Connection, "call">) => {
  /** `null` for one containerd does not know. Even `Get` can answer UNKNOWN, when the shim is slow. */
  const find = Effect.fnUntraced(function* (operation: string, container_id: string, exec_id = "") {
    const answer = yield* call(
      Api.Tasks.Get,
      { container_id, exec_id },
      aboutContainer(operation, container_id),
    ).pipe(Effect.catchTags({ EngineNotFound: () => Effect.succeed(null) }));
    if (answer === null) return null;
    const {
      status,
      pid = 0,
      exit_status: exitCode = 0,
      exited_at: exitedAt,
    } = answer.process ?? {};
    if (!isStatus(status)) {
      return yield* EngineOffline.make({
        operation,
        cause: `containerd returned status ${status}`,
        containerId: container_id,
      });
    }
    return { status, pid, exitCode, exitedAt } satisfies Process;
  });

  /** Start may have reached the shim even when its reply never reached us. */
  const start = (operation: string, id: string, pid: number) =>
    call(Api.Tasks.Start, { container_id: id }, aboutContainer(operation, id)).pipe(
      Effect.asVoid,
      Effect.catch((error) =>
        Effect.flatMap(find(operation, id), (task) =>
          task?.status === TaskStatus.running && task.pid === pid
            ? Effect.void
            : Effect.fail(error),
        ),
      ),
    );

  /**
   * The exit code. The shim outlives containerd, so a wait that a restart of containerd cut short
   * is asked again. When the shim itself died, containerd no longer knows the process or reports
   * it as stopped.
   */
  const exit = (operation: string, container_id: string, exec_id = "") =>
    call(
      Api.Tasks.Wait,
      { container_id, exec_id },
      { ...aboutContainer(operation, container_id), timeout: "unbounded" },
    ).pipe(
      Effect.map(({ exit_status }) => exit_status),
      Effect.catchIf(
        (error) => error._tag !== "EngineOffline" && error._tag !== "EngineNotFound",
        (error) =>
          Effect.flatMap(find(operation, container_id, exec_id), (found) => {
            if (found === null) return Effect.succeed(UNKNOWN_EXIT);
            return found.status === TaskStatus.stopped
              ? Effect.succeed(found.exitCode)
              : Effect.fail(error);
          }),
      ),
      Loops.retry({ while: (error) => error._tag === "EngineOffline", schedule: RETRY }),
      Effect.catchTags({ EngineNotFound: () => Effect.succeed(UNKNOWN_EXIT) }),
    );

  const signal = (operation: string, container_id: string, number: number, exec_id = "") =>
    Effect.asVoid(
      call(
        Api.Tasks.Kill,
        { container_id, exec_id, signal: number },
        aboutContainer(operation, container_id),
      ),
    );

  /** Kills the process and waits for its end. */
  const kill = (operation: string, id: string) =>
    signal(operation, id, SIGKILL).pipe(
      Effect.catchTags({ EngineNotFound: () => Effect.void }),
      Effect.andThen(
        Effect.timeoutOrElse(exit(operation, id), {
          duration: KILL_TIMEOUT,
          orElse: () =>
            EngineError.make({ operation, detail: `Container ${id} did not end after SIGKILL.` }),
        }),
      ),
      Effect.asVoid,
    );

  const remove = (operation: string, id: string) =>
    call(Api.Tasks.Delete, { container_id: id }, aboutContainer(operation, id)).pipe(
      // A shim that died fails the call until containerd has cleaned up after it.
      Bounded.retry({
        times: 8,
        while: (error) => error._tag === "EngineError",
        schedule: RETRY,
      }),
      Effect.asVoid,
      Effect.catchTags({ EngineNotFound: () => Effect.void }),
    );

  /** Makes room for a new task. Only a stopped one can be replaced. */
  const replace = (operation: string, id: string, task: Pick<Process, "status"> | null) => {
    if (task === null) return Effect.void;
    return task.status === TaskStatus.stopped
      ? remove(operation, id)
      : EngineConflict.make({
          operation,
          detail: `Container ${id} already has a task. Check its state before retrying.`,
        });
  };

  /** containerd refuses to forget a command that still runs. */
  const forget = (operation: string, container_id: string, exec_id: string) =>
    Effect.ignore(
      call(
        Api.Tasks.DeleteProcess,
        { container_id, exec_id },
        aboutContainer(operation, container_id),
      ),
    );

  /** Ends a command and forgets it. Only a command has an ID that no later run has. */
  const discard = (operation: string, container_id: string, exec_id: string) =>
    signal(operation, container_id, SIGKILL, exec_id).pipe(
      Effect.andThen(exit(operation, container_id, exec_id)),
      Effect.timeout(DISCARD_TIMEOUT),
      Effect.ignore,
      Effect.andThen(forget(operation, container_id, exec_id)),
    );

  return { find, start, exit, signal, kill, remove, replace, discard, forget };
};
