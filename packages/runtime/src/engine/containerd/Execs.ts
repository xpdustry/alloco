import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Attached from "@alloco/core/fibers/Attached.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { EngineError, EngineFailure } from "../EngineErrors.ts";
import type { OutputChunk } from "../EngineTypes.ts";
import type * as Consoles from "./Consoles.ts";
import { Tasks } from "./ContainerdMessages.ts";
import { discard, exitOf } from "./ContainerdWaits.ts";
import * as Records from "./ContainerExtensionCodecs.ts";
import type * as Grpc from "./Grpc.ts";
import type { Process } from "./OciSpec.ts";
import { SIGKILL } from "./Signals.ts";

interface Running {
  readonly pid: number;
  readonly output: Stream.Stream<OutputChunk, EngineError>;
  readonly exitCode: Effect.Effect<number, EngineFailure>;
  readonly exited: Effect.Effect<number | null, EngineFailure>;
  readonly kill: Effect.Effect<void, EngineFailure>;
}

/** Runs commands in containers. They belong to `owner`, not to the caller that started them. */
export const make = (dependencies: {
  readonly connection: Grpc.Connection;
  readonly consoles: ReturnType<typeof Consoles.make>;
  readonly owner: Scope.Scope;
}) => {
  const { connection, consoles, owner } = dependencies;

  /**
   * Closing the caller's scope leaves the command running: its output is then read and dropped,
   * since a full pipe would stop it.
   */
  const run = Effect.fnUntraced(function* (
    operation: string,
    id: string,
    process: Process,
    probe?: "health",
  ) {
    const ioId = Crypto.randomHex(16);
    // The shim reserves an exec ID atomically, even across a restart of alloco.
    const exec_id = probe === "health" ? "alloco-health" : ioId;
    const key = { container_id: id, exec_id };
    const ask: Grpc.Ask = { operation, target: { kind: "container", id } };
    const resources = yield* Scope.fork(owner);
    const close = Scope.close(resources, Exit.void);
    const forget = Effect.andThen(
      Effect.ignore(connection.call(Tasks.DeleteProcess, key, ask)),
      close,
    );
    // DeleteProcess refuses a running exec.
    const abandon =
      probe === "health" ? forget : Effect.andThen(discard(connection, key, ask), close);
    const reserve = Effect.gen(function* () {
      const { paths, output } = yield* Scope.provide(
        consoles.command(operation, id, ioId),
        resources,
      );
      const spec = yield* Records.process.pack(operation, process);
      // Only our watcher uses this ID, so a previous engine can leave a probe in its way.
      yield* connection
        .call(Tasks.Exec, { ...key, ...paths, spec }, ask)
        .pipe(
          Effect.tapErrorTag("EngineConflict", () =>
            probe === "health" ? discard(connection, key, ask) : Effect.void,
          ),
        );
      return output;
    });

    const exited = yield* Deferred.make<number, EngineFailure>();
    const released = yield* Deferred.make<void>();
    const begin = Effect.gen(function* () {
      const output = yield* Effect.onError(reserve, () => (probe === "health" ? forget : close));
      const { pid } = yield* Effect.onError(connection.call(Tasks.Start, key, ask), () => abandon);
      yield* exitOf(connection, key, ask).pipe(
        Effect.exit,
        Effect.flatMap((exit) => Deferred.done(exited, exit)),
        Background.forkIn(owner),
      );
      const unread = Effect.ignore(Bounded.drain(output));
      yield* Deferred.await(released).pipe(
        Effect.andThen(Attached.alongside(unread)(Deferred.await(exited))),
        Effect.matchEffect({ onSuccess: () => forget, onFailure: () => abandon }),
        Background.forkIn(owner),
      );
      return { output, pid };
    });
    const { output, pid } = yield* Effect.acquireRelease(begin, () =>
      Deferred.succeed(released, undefined),
    );
    return {
      pid,
      output,
      exitCode: Deferred.await(exited),
      exited: Effect.flatMap(Deferred.isDone(exited), (isDone) =>
        isDone ? Deferred.await(exited) : Effect.succeed(null),
      ),
      kill: Effect.asVoid(connection.call(Tasks.Kill, { ...key, signal: SIGKILL }, ask)),
    } satisfies Running;
  });

  return { run };
};
