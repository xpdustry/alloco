import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";

import { NetworkFailed } from "./NetworkErrors.ts";

const TIMEOUT = Duration.seconds(10);
const DETAIL_CHARACTERS = 1000;

export const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  /** Runs the command to its end, whatever it exits with. */
  const finish = Effect.fn("Command.finish")(function* (
    command: string,
    args: ReadonlyArray<string>,
    stdin?: string,
  ) {
    const input = stdin === undefined ? "ignore" : Stream.encodeText(Stream.make(stdin));
    const finished = Effect.gen(function* () {
      const child = yield* spawner.spawn(ChildProcess.make(command, args, { stdin: input }));
      return yield* Effect.all(
        {
          stdout: Stream.mkString(Stream.decodeText(child.stdout)),
          stderr: Stream.mkString(Stream.decodeText(child.stderr)),
          exitCode: child.exitCode,
        },
        { concurrency: "unbounded" },
      );
    });
    return yield* finished.pipe(
      Effect.scoped,
      Effect.timeout(TIMEOUT),
      Effect.mapError(({ message }) =>
        NetworkFailed.make({ step: [command, ...args].join(" "), detail: message }),
      ),
    );
  });

  /** Fails unless the command exits 0. Returns what it printed. */
  const run = Effect.fn("Command.run")(function* (
    command: string,
    args: ReadonlyArray<string>,
    stdin?: string,
  ) {
    const { exitCode, stdout, stderr } = yield* finish(command, args, stdin);
    if (exitCode === 0) return stdout;
    return yield* NetworkFailed.make({
      step: [command, ...args].join(" "),
      detail: `exit ${exitCode}. ${stderr.trim().slice(0, DETAIL_CHARACTERS)}`,
    });
  });

  return { finish, run };
});
