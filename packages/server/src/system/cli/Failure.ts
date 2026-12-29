import { CliError } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

export const usage = (message: string) =>
  Console.error(`error: ${message}`).pipe(
    Effect.andThen(Effect.fail(CliError.ValidationError.make({ message }))),
  );
