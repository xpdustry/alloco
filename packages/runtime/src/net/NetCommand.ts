import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import { NetworkCommandFailed } from "./NetworkErrors.ts";

const TIMEOUT = Duration.seconds(10);
const DETAIL_CHARACTERS = 1000;

export interface Finished {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface Runner {
  readonly finish: (
    command: string,
    args: ReadonlyArray<string>,
    stdin?: string,
  ) => Effect.Effect<Finished, NetworkCommandFailed>;
  /** Fails unless the command exits 0. Returns what it printed. */
  readonly run: (
    command: string,
    args: ReadonlyArray<string>,
    stdin?: string,
  ) => Effect.Effect<string, NetworkCommandFailed>;
}

const nameOf = (command: string, args: ReadonlyArray<string>) => Arr.join([command, ...args], " ");

export const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const finish: Runner["finish"] = Effect.fn("Command.finish")(function* (command, args, stdin) {
    const failed = (detail: string) =>
      NetworkCommandFailed.make({ command: nameOf(command, args), exitCode: null, detail });
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(command, args, {
            stdin: stdin === undefined ? "ignore" : Stream.encodeText(Stream.make(stdin)),
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(child.stdout)),
            Stream.mkString(Stream.decodeText(child.stderr)),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return { stdout, stderr, exitCode };
      }),
    ).pipe(
      Effect.mapError((error) => failed(error.message)),
      Effect.timeoutOrElse({
        duration: TIMEOUT,
        orElse: () => Effect.fail(failed(`no exit within ${Duration.format(TIMEOUT)}`)),
      }),
    );
  });

  const run: Runner["run"] = (command, args, stdin) =>
    Effect.flatMap(finish(command, args, stdin), ({ exitCode, stdout, stderr }) =>
      exitCode === 0
        ? Effect.succeed(stdout)
        : NetworkCommandFailed.make({
            command: nameOf(command, args),
            exitCode,
            detail: Str.trim(stderr).slice(0, DETAIL_CHARACTERS),
          }),
    );

  return { finish, run } satisfies Runner;
});
