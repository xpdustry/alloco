import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import type * as Console from "effect/Console";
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
