import type { MissingRights } from "@alloco/contract/pure";
import { CliError, Flag, GlobalFlag } from "effect/cli";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as Seconds from "./Seconds.ts";

export const Server = GlobalFlag.Setting("server")({
  flag: Flag.String("server").pipe(
    Flag.withMetavar("URL"),
    Flag.withDescription("Node URL (or ALLOCO_URL; default: stored login)"),
    Flag.optional,
  ),
});

export const Token = GlobalFlag.Setting("token")({
  flag: Flag.Redacted("token").pipe(
    Flag.withMetavar("SECRET"),
    Flag.withDescription("Agent token (or ALLOCO_TOKEN; default: stored login)"),
    Flag.optional,
  ),
});

export const Json = GlobalFlag.Setting("json")({
  flag: Flag.Boolean("json").pipe(
    Flag.withDescription("Print machine-readable JSON"),
    Flag.withDefault(false),
  ),
});

/**
 * `--no-wait`: return once the node accepted what a command starts. Every command that starts an
 * operation, or a server's start, stop or restart, waits for its end otherwise.
 */
export const NoWait = GlobalFlag.Setting("no-wait")({
  flag: Flag.Boolean("no-wait").pipe(
    Flag.withDescription("Return when the node accepts the change"),
    Flag.withDefault(false),
  ),
});

const spanOf = (given: string) => {
  const seconds = Seconds.parse(given);
  return seconds !== undefined
    ? Effect.succeed(Duration.seconds(seconds))
    : Effect.fail(
        CliError.ValidationError.make({
          message: `invalid --timeout "${given}": expected ${Seconds.EXAMPLES}`,
        }),
      );
};

export const Timeout = GlobalFlag.Setting("timeout")({
  flag: Flag.String("timeout").pipe(
    Flag.withMetavar("DURATION"),
    Flag.withDescription("Limit the wait (e.g. 30s, 5m or 1h30m) without cancelling the work"),
    Flag.mapEffect(spanOf),
    Flag.optional,
  ),
});

/**
 * What this run's last `Credentials.resolve` found: the node it called, whether as a person or a
 * token, and a login it left out because it is for another node. `Exit.run` gives each run its own; outside one nothing is kept.
 */
interface Resolved {
  origin?: string;
  caller?: MissingRights.Caller;
  elsewhere?: string;
}
export const Resolved = Context.Reference<Resolved | undefined>(
  "alloco/cli/api/Settings/Resolved",
  {
    defaultValue: () => undefined,
  },
);

export const all = [Server, Token, Json, NoWait, Timeout] as const;
