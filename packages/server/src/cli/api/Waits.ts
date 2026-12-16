/**
 * Whether a command waits for what it starts: always, unless `--no-wait`. Every connection checks
 * it first, so flags that contradict each other never leave a change behind them.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { usage } from "./Exit.ts";
import * as Settings from "./Settings.ts";

export const waits = Effect.gen(function* () {
  const noWait = yield* Settings.NoWait;
  const timeout = yield* Settings.Timeout;
  if (noWait && Option.isSome(timeout)) {
    return yield* usage("pass --no-wait or --timeout, not both");
  }
  return !noWait;
});
