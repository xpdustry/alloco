import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";

import { NetworkFailed } from "./NetworkErrors.ts";

/** The errors of Effect's sockets, whose message leaves out what the system said. */
interface SocketFailure {
  readonly message: string;
  readonly reason: object;
}
type Listen = Effect.Effect<void, SocketFailure, Scope.Scope>;

/** `name` says in errors what listens. */
export const make = Effect.fnUntraced(function* (name: string) {
  const parent = yield* Effect.scope;
  const open = new Map<string, Scope.Closeable>();

  const start = Effect.fnUntraced(function* (key: string, listen: Listen) {
    const scope = yield* Scope.fork(parent);
    yield* listen.pipe(
      Scope.provide(scope),
      Effect.mapError(({ reason, message }) => {
        const detail = "cause" in reason ? String(reason.cause) : message;
        return NetworkFailed.make({ step: `${name} ${key}`, detail });
      }),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
    open.set(key, scope);
  });

  /** Keeps exactly these listeners open. Returns those that fail, which the next call tries again. */
  return Effect.fnUntraced(function* (wanted: ReadonlyMap<string, Listen>) {
    for (const [key, scope] of open) {
      if (wanted.has(key)) continue;
      open.delete(key);
      yield* Scope.close(scope, Exit.void);
    }
    const failures = new Map<string, NetworkFailed>();
    for (const [key, listen] of wanted) {
      if (open.has(key)) continue;
      const started = yield* Effect.result(start(key, listen));
      if (Result.isFailure(started)) failures.set(key, started.failure);
    }
    return failures;
  });
});

export type Failures = ReadonlyMap<string, NetworkFailed>;
