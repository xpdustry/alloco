import { Command } from "effect/cli";

import { invite, member, role, share } from "./AccessCommands.ts";
import { alert } from "./AlertCommands.ts";
import { auth, check } from "./AuthCommands.ts";
import { backup } from "./BackupCommands.ts";
import { build } from "./BuildCommands.ts";
import * as Settings from "./CliSettings.ts";
import { domain } from "./DomainCommands.ts";
import { file } from "./FileCommands.ts";
import { gateway, port } from "./GatewayCommands.ts";
import { health } from "./HealthCommands.ts";
import { integration } from "./IntegrationCommands.ts";
import { keyPatch, managed } from "./ManagedFileCommands.ts";
import { mod } from "./ModCommands.ts";
import { history, operation } from "./OperationCommands.ts";
import { org, project } from "./OrgCommands.ts";
import { overview } from "./OverviewCommand.ts";
import { recipe } from "./RecipeCommands.ts";
import { volume } from "./StorageCommands.ts";
import { people, system } from "./SystemCommands.ts";
import { token } from "./TokenCommands.ts";
import { unit } from "./UnitCommands.ts";
import { variable } from "./VariableCommands.ts";

const commands = [
  overview,
  health,
  auth,
  org,
  member,
  role,
  invite,
  share,
  project,
  unit,
  volume,
  file,
  managed,
  mod,
  keyPatch,
  backup,
  variable,
  port,
  domain,
  gateway,
  integration,
  people,
  system,
  build,
  operation,
  alert,
  history,
  token,
  check,
] as const;

/**
 * What an agent needs before guessing: most calls are these few commands, and most refused ones
 * mixed up arguments and flags. Every line here is checked against a node before it ships.
 */
const AGENT_GUIDE = `For agents: when the alloco MCP server is connected, prefer its tools. Use this CLI for
shell work: pipes and loops, secrets written to files, whole logs, file transfers.

Most used:
  alloco overview                                IDs and states of all you can see
  alloco unit get UNIT                           state, limits, process, ports, domains
  alloco unit logs UNIT [RUN] --limit 200        the latest run's output by default
  alloco unit exec UNIT -- CMD [ARGS...]         run a command in the container
  alloco unit restart UNIT                       waits until it is ready again
  alloco unit edit UNIT edit.json                restart it to apply process changes
  alloco variable list --unit UNIT               or --project PROJECT
  alloco variable reveal --unit UNIT KEY > FILE  a secret, kept out of your context

Arguments and flags:
  What a command acts on is an argument: unit get UNIT, never --unit UNIT.
  Where it acts is a flag: variable list --unit UNIT, port list --unit UNIT.
  unit list and volume list also take their project as an argument: unit list PROJECT.
  A flag takes its value after a space or =. --json goes on any command.
  Anything starting with - that is not a flag goes after --.`;

/** `recipeExtras` join the remote `recipe` group, such as the local `recipe test`. */
export const root = <
  const Others extends ReadonlyArray<Command.Command.Any>,
  const RecipeExtras extends ReadonlyArray<Command.Command.Any> = readonly [],
>(
  others: Others,
  recipeExtras?: RecipeExtras,
) =>
  Command.make("alloco").pipe(
    Command.withDescription(
      `${AGENT_GUIDE}\n\nManage an alloco node over /v1. Commands wait by default. Use --no-wait to return on acceptance or --timeout 5m to wait up to five minutes. Stopping the wait leaves the work running. Exit codes are 0 success, 1 error, 2 invalid input, 3 denied, 4 not found, 5 conflict, 7 operation failed, 8 outcome unknown, 130 interrupted.`,
    ),
    Command.withSubcommands([...commands, recipe(recipeExtras ?? []), ...others]),
    Command.withGlobalFlags(Settings.all),
  );
