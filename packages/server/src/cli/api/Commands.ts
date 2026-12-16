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
import { recipe } from "./Recipes.ts";
import * as Settings from "./Settings.ts";
import { volume } from "./Storage.ts";
import { people, system } from "./System.ts";
import { token } from "./Tokens.ts";
import { unit } from "./Units.ts";
import { variable } from "./Variables.ts";

const commands = [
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
      "Control an alloco node over /v1. A command that starts an operation waits for its end, each help saying what that end is; --no-wait returns once the node accepted it, --timeout 5m stops waiting after that long. Exit codes: 0 ok, 1 error, 2 usage, 3 denied, 4 not found, 5 conflict, 7 operation failed, 8 accepted but stopped waiting before the end was known (timed out, lost the node, or a read was refused; the operation keeps running), 130 interrupted.",
    ),
    Command.withSubcommands([...commands, recipe(recipeExtras ?? []), ...others]),
    Command.withGlobalFlags(Settings.all),
  );
