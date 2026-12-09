import { Command } from "effect/cli";

import { invite, member, role, share } from "./Access.ts";
import { auth, check } from "./Auth.ts";
import { backup } from "./Backups.ts";
import { build } from "./Builds.ts";
import { file } from "./Files.ts";
import { domain, gateway, port } from "./Gateway.ts";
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
      "Control an alloco node over /v1. Exit codes: 0 ok, 1 error, 2 usage, 3 denied, 4 not found, 5 conflict.",
    ),
    Command.withSubcommands([...commands, recipe(recipeExtras ?? []), ...others]),
    Command.withGlobalFlags(Settings.all),
  );
