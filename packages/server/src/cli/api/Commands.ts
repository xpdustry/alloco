import { Command } from "effect/cli";

import { invite, member, role, share } from "./Access.ts";
import { alert } from "./Alerts.ts";
import { auth, check } from "./Auth.ts";
import { backup } from "./Backups.ts";
import { build } from "./Builds.ts";
import { domain } from "./Domains.ts";
import { file } from "./Files.ts";
import { gateway, port } from "./Gateway.ts";
import { health } from "./Health.ts";
import { integration } from "./Integrations.ts";
import { keyPatch, managed } from "./Managed.ts";
import { history, operation } from "./Operations.ts";
import { org, project } from "./Orgs.ts";
import { overview } from "./Overview.ts";
import { recipe } from "./Recipes.ts";
import * as Settings from "./Settings.ts";
import { volume } from "./Storage.ts";
import { people, system } from "./System.ts";
import { token } from "./Tokens.ts";
import { unit } from "./Units.ts";
import { variable } from "./Variables.ts";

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
