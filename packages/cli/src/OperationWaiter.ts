/**
 * Check for conflicting wait flags before connecting so an invalid command cannot start work.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { usage } from "./CliErrors.ts";
import * as Settings from "./CliSettings.ts";

export const waits = Effect.gen(function* () {
  const noWait = yield* Settings.NoWait;
  const timeout = yield* Settings.Timeout;
  if (noWait && Option.isSome(timeout)) {
    return yield* usage("pass --no-wait or --timeout, not both");
  }
  return !noWait;
});
