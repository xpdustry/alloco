import { capturing, exitCode } from "@alloco/cli/TestOutput.ts";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Arr from "effect/Array";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

interface Ran {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

export const ran = Effect.fn("ran")(function* <A, E, R>(
  run: Effect.Effect<A, E, R>,
  stdin: string | undefined,
  env: Readonly<Record<string, string>> = {},
) {
  const printed = capturing();
  const exit = yield* run.pipe(
    Effect.provideService(Console.Console, printed.console),
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test run is an entry point of its own, as a process would be.
    Effect.provide(
      Stdio.layerTest(
        stdin === undefined ? {} : { stdin: Stream.make(new TextEncoder().encode(stdin)) },
      ),
    ),
    Effect.provide([
      ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)),
      BunServices.layer,
      Client.layer,
    ]),
    Effect.exit,
  );
  const result: Ran = {
    code: exitCode(exit),
    out: Arr.join(printed.out, "\n"),
    err: Arr.join(printed.err, "\n"),
  };
  return result;
});
