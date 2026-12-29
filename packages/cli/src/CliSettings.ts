import { CliError, Flag, GlobalFlag } from "effect/cli";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as Durations from "./Durations.ts";

export const Server = GlobalFlag.Setting("server")({
  flag: Flag.String("server").pipe(
    Flag.withMetavar("URL"),
    Flag.withDescription("Node URL (or ALLOCO_URL; default: stored login)"),
    Flag.optional,
  ),
});

export const Json = GlobalFlag.Setting("json")({
  flag: Flag.Boolean("json").pipe(
    Flag.withDescription("Print machine-readable JSON"),
    Flag.withDefault(false),
  ),
});

export const NoWait = GlobalFlag.Setting("no-wait")({
  flag: Flag.Boolean("no-wait").pipe(
    Flag.withDescription("Return when the node accepts the change"),
    Flag.withDefault(false),
  ),
});

export const Timeout = GlobalFlag.Setting("timeout")({
  flag: Flag.String("timeout").pipe(
    Flag.withMetavar("DURATION"),
    Flag.withDescription("Stop waiting after this long (30s, 5m); the work goes on"),
    Flag.mapEffect((given) => {
      const seconds = Durations.secondsIn(given);
      return Number.isNaN(seconds)
        ? Effect.fail(
            CliError.ValidationError.make({ message: `--timeout: expected ${Durations.EXAMPLE}` }),
          )
        : Effect.succeed(Duration.seconds(seconds));
    }),
    Flag.optional,
  ),
});

export const all = [Server, Json, NoWait, Timeout] as const;
