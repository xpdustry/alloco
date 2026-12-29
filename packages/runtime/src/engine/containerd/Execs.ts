import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Attached from "@alloco/core/fibers/Attached.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import type { EngineFailure } from "../EngineErrors.ts";
import type * as Consoles from "./Consoles.ts";
import * as Api from "./ContainerdMessages.ts";
import * as Records from "./ContainerExtensionCodecs.ts";
import { aboutContainer, type Connection } from "./Grpc.ts";
import type * as Tasks from "./Tasks.ts";

/** The shim takes an ID once, even across a restart of alloco, so two checks never run at a time. */
const HEALTH = "alloco-health";

/** Runs commands in containers. They belong to `owner`, not to the caller that started them. */
export const make = (dependencies: {
  readonly connection: Pick<Connection, "call">;
  readonly tasks: ReturnType<typeof Tasks.make>;
  readonly consoles: Pick<ReturnType<typeof Consoles.make>, "command">;
  readonly owner: Scope.Scope;
}) => {
  const { connection, tasks, consoles, owner } = dependencies;

  /**
   * Closing the caller's scope leaves the command running: its output is then read and dropped,
   * since a full pipe would stop it.
   */
  const run = Effect.fnUntraced(function* (
    operation: string,
    id: string,
    process: Records.Process,
    exec_id = Crypto.randomHex(16),
  ) {
    const pipes = yield* Scope.fork(owner);
    const close = Scope.close(pipes, Exit.void);
    const discard = Effect.andThen(tasks.discard(operation, id, exec_id), close);
    const exited = yield* Deferred.make<number, EngineFailure>();
    const released = yield* Deferred.make<void>();

    const begin = Effect.gen(function* () {
      const command = consoles.command(operation, id, Crypto.randomHex(16));
      const { paths, output } = yield* Scope.provide(command, pipes);
      const ask = aboutContainer(operation, id);
      const spec = yield* Records.packProcess(operation, process);
      yield* connection.call(Api.Tasks.Exec, { container_id: id, exec_id, ...paths, spec }, ask);
      const { pid } = yield* connection.call(Api.Tasks.Start, { container_id: id, exec_id }, ask);
      yield* tasks.exit(operation, id, exec_id).pipe(
        Effect.exit,
        Effect.flatMap((exit) => Deferred.done(exited, exit)),
        Background.forkIn(owner),
      );
      const unread = Effect.ignore(Bounded.drain(output));
      yield* Deferred.await(released).pipe(
        Effect.andThen(Attached.alongside(unread)(Deferred.await(exited))),
        Effect.matchEffect({
          onSuccess: () => Effect.andThen(tasks.forget(operation, id, exec_id), close),
          onFailure: () => discard,
        }),
        Background.forkIn(owner),
      );
      return { output, pid };
    });
    const { output, pid } = yield* Effect.acquireRelease(
      Effect.onError(begin, () => discard),
      () => Deferred.succeed(released, undefined),
    );
    return {
      pid,
      output,
      exitCode: Deferred.await(exited),
      /** `null` while it runs. */
      exited: Effect.flatMap(Deferred.isDone(exited), (isDone) =>
        isDone ? Deferred.await(exited) : Effect.succeed(null),
      ),
    };
  });

  /** Whether `process` ends well within `timeout`. One that does not is killed. */
  const check = Effect.fnUntraced(function* (
    id: string,
    process: Records.Process,
    timeout: Duration.Duration,
  ) {
    const operation = "check health";
    const { output, exitCode } = yield* run(operation, id, process, HEALTH);
    return yield* exitCode.pipe(
      Attached.alongside(Effect.ignore(Bounded.drain(output))),
      Effect.map((code) => code === 0),
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () => Effect.as(tasks.discard(operation, id, HEALTH), false),
      }),
    );
  }, Effect.scoped);

  return { run, check };
};
