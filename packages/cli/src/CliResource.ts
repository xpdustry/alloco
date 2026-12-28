/** Declarative builders for `/v1`-backed CLI commands and subcommand groups. */
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";

import * as Calls from "./ApiCalls.ts";
import type * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import * as Render from "./CliRender.ts";

/** Groups subcommands under a single parent command with its description. */
export const group = <
  const Name extends string,
  const Subs extends ReadonlyArray<Command.Command.Any>,
>(
  name: Name,
  description: string,
  subcommands: Subs,
) =>
  Command.make(name).pipe(
    Command.withDescription(description),
    Command.withSubcommands(subcommands),
  );

/** A read-only command (`Calls.read`) with its description attached. */
export const readCmd = <
  const Name extends string,
  const Config extends Command.Command.Config,
  A,
  E,
  R,
  R2,
>(
  name: Name,
  description: string,
  config: Config,
  request: (api: Client.V1, args: Command.Command.Config.Infer<Config>) => Effect.Effect<A, E, R>,
  show: (answer: A) => Effect.Effect<void, never, R2>,
  hints?: Calls.Hints,
) =>
  Command.make(name, config, (args) => Calls.read((api) => request(api, args), show, hints)).pipe(
    Command.withDescription(description),
  );

/** A mutating command (`Calls.send`) that prints its response with `show`. */
export const sendCmd = <
  const Name extends string,
  const Config extends Command.Command.Config,
  A,
  E,
  R,
  R2,
>(
  name: Name,
  description: string,
  config: Config,
  request: (api: Client.V1, args: Command.Command.Config.Infer<Config>) => Effect.Effect<A, E, R>,
  show: (answer: A) => Effect.Effect<void, never, R2>,
  hints?: Calls.Hints,
) =>
  Command.make(name, config, (args) =>
    Calls.send((api) => request(api, args), hints).pipe(Effect.flatMap(show)),
  ).pipe(Command.withDescription(description));

/** A delete/remove/revoke command (`Calls.send`) that reports completion via `Render.done`. */
export const deleteCmd = <
  const Name extends string,
  const Config extends Command.Command.Config,
  A,
  E,
  R,
>(
  name: Name,
  description: string,
  config: Config,
  request: (api: Client.V1, args: Command.Command.Config.Infer<Config>) => Effect.Effect<A, E, R>,
  done: (
    args: Command.Command.Config.Infer<Config>,
    result: A,
  ) => readonly [line: string, wire?: object],
  hints?: Calls.Hints,
) =>
  Command.make(name, config, (args) =>
    Calls.send((api) => request(api, args), hints).pipe(
      Effect.flatMap((result) => {
        const [line, wire] = done(args, result);
        return Render.done(line, wire);
      }),
    ),
  ).pipe(Command.withDescription(description));

/** A revision-guarded update command (`Calls.revise`), automatically adding `--revision`. */
export const revisedCmd = <
  const Name extends string,
  const Config extends Command.Command.Config,
  A,
  E1,
  R1,
  E2,
  R2,
  R3,
>(
  name: Name,
  description: string,
  config: Config,
  currentRevision: (
    api: Client.V1,
    args: Command.Command.Config.Infer<{ readonly args: Config }>["args"],
  ) => Effect.Effect<number, E1, R1>,
  request: (
    api: Client.V1,
    args: Command.Command.Config.Infer<{ readonly args: Config }>["args"],
    revision: number,
  ) => Effect.Effect<A, E2, R2>,
  show: (answer: A) => Effect.Effect<void, never, R3>,
) =>
  Command.make(name, { args: config, revision: Args.revision }, ({ args, revision }) =>
    Calls.revise(
      revision,
      (api) => currentRevision(api, args),
      (api, based) => request(api, args, based),
    ).pipe(Effect.flatMap(show)),
  ).pipe(Command.withDescription(description));
