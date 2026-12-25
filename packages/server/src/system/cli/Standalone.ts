import { VERSION } from "@alloco/contract";
import { CliError, Command, Flag, GlobalFlag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Runtime from "effect/Runtime";

import { installCommand } from "./InstallCommand.ts";
import { nodeCommand } from "./NodeCommand.ts";
import { recoverCommand } from "./RecoverCommand.ts";
import { live, liveEngine, type Platform, updateCommand } from "./UpdateCommand.ts";

const Json = GlobalFlag.Setting("json")({
  flag: Flag.Boolean("json").pipe(
    Flag.withDescription("Print output as JSON"),
    Flag.withDefault(false),
  ),
});

const rootOf = (platform?: Platform) =>
  Command.make("alloco").pipe(
    Command.withSubcommands([
      installCommand(),
      updateCommand(Json, platform),
      recoverCommand(Json),
      nodeCommand(platform ?? live, liveEngine),
    ]),
    Command.withGlobalFlags([Json]),
  );

export const run = (argv: ReadonlyArray<string>, platform?: Platform) =>
  Command.runWith(rootOf(platform), { version: VERSION })(argv).pipe(
    Effect.as(0),
    Effect.catchIf(CliError.isCliError, () => Effect.succeed(2)),
    Effect.catch((error) => Effect.as(Console.error(`error: ${error.message}`), 1)),
  );

export const teardown: Runtime.Teardown = (exit, onExit) =>
  onExit(
    Exit.match(exit, {
      onSuccess: (code) => (typeof code === "number" ? code : 0),
      onFailure: () => 1,
    }),
  );
