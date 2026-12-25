import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import type * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Runtime from "effect/Runtime";

export const capturing = () => {
  const out: Array<string> = [];
  const err: Array<string> = [];
  const ignore = () => undefined;
  const console: Console.Console = {
    assert: ignore,
    clear: ignore,
    count: ignore,
    countReset: ignore,
    debug: ignore,
    dir: ignore,
    dirxml: ignore,
    error: (...args) => err.push(Arr.join(Arr.map(args, String), " ")),
    group: ignore,
    groupCollapsed: ignore,
    groupEnd: ignore,
    info: ignore,
    log: (...args) => out.push(Arr.join(Arr.map(args, String), " ")),
    table: ignore,
    time: ignore,
    timeEnd: ignore,
    timeLog: ignore,
    trace: ignore,
    warn: ignore,
  };
  return { console, out, err };
};

export const exitCode = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isSuccess(exit) ? 0 : exit.cause.pipe(Cause.squash, Runtime.getErrorExitCode);

/** `capturing`, and a way to wait for a line on stderr. */
export const watched = () => {
  const printed = capturing();
  const waiting: Array<{ readonly seen: (line: string) => boolean; readonly go: () => void }> = [];
  const error = (...args: ReadonlyArray<unknown>) => {
    printed.console.error(...args);
    const line = printed.err.at(-1) ?? "";
    for (const waiter of waiting.filter((one) => one.seen(line))) {
      waiting.splice(waiting.indexOf(waiter), 1);
      waiter.go();
    }
  };
  const console = new Proxy(printed.console, {
    get: (target, key) => (key === "error" ? error : Reflect.get(target, key, target)),
  });
  const until = (seen: (line: string) => boolean): Effect.Effect<void> =>
    Effect.callback<void>((resume) => {
      if (printed.err.some(seen)) return resume(Effect.void);
      waiting.push({ seen, go: () => resume(Effect.void) });
    });
  return { out: printed.out, err: printed.err, console, until };
};
