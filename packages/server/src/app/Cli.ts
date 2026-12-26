import * as Client from "@alloco/cli/ApiClient.ts";
import * as Exit from "@alloco/cli/CliErrors.ts";
import * as Render from "@alloco/cli/CliRender.ts";
import * as Settings from "@alloco/cli/CliSettings.ts";
import * as Commands from "@alloco/cli/Commands.ts";
import * as Credentials from "@alloco/cli/CredentialStore.ts";
import * as McpSetup from "@alloco/cli/McpSetup.ts";
import * as Attached from "@alloco/core/fibers/Attached.ts";
import * as PublicClient from "@alloco/core/http/HttpClientConfig.ts";
import * as McpServer from "@alloco/mcp/McpServer.ts";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import { Command, Flag } from "effect/cli";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as EffectExit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";

import * as Offline from "#recipes/cli/Offline.ts";
import * as RecipeCommand from "#recipes/cli/RecipeCommand.ts";
import { installCommand } from "#system/cli/InstallCommand.ts";
import { nodeCommand } from "#system/cli/NodeCommand.ts";
import { recoverCommand } from "#system/cli/RecoverCommand.ts";
import { selfUpdateCommand } from "#system/cli/SelfUpdateCommand.ts";
import { live, type Platform, updateCommand } from "#system/cli/UpdateCommand.ts";
import * as UpdateNotice from "#system/cli/UpdateNotice.ts";
import * as HostBinary from "#system/HostBinary.ts";

const SESSION_FLAG = "unsafe-person-session";

const MINT_A_TOKEN = [
  "Connect this agent in the panel with a one-time code.",
  "  alloco mcp setup --url <panel-url>",
  "Or mint a token with explicit grants.",
  "  alloco token mint --name agent --grant project:prj_k7m4t9=operator --expires-at 30d",
  "Then store it, or set ALLOCO_TOKEN in the agent's environment.",
  "  alloco auth login --token-file <file>",
];

/**
 * Why `alloco mcp` will not serve, if it will not. An agent on a person's session holds every
 * right of that person, whereas a token holds only what it was granted, so it serves only on an
 * agent token unless told otherwise.
 */
const refusal = Effect.fn("Cli.refusal")(function* (
  credential: Option.Option<Credentials.Credential>,
  personSession: boolean,
) {
  if (Option.isNone(credential)) {
    const elsewhere = yield* Credentials.loginElsewhere;
    return Option.some([
      "error: alloco mcp needs an agent token, and none is configured.",
      ...Option.toArray(Option.map(elsewhere, (note) => `Note: ${note}`)),
      ...MINT_A_TOKEN,
    ]);
  }
  if (credential.value.kind === "token") return Option.none<ReadonlyArray<string>>();
  if (personSession) {
    yield* Console.error(
      `warning: alloco mcp is using your personal login (--${SESSION_FLAG}): the agent has all your permissions.`,
    );
    return Option.none<ReadonlyArray<string>>();
  }
  return Option.some([
    "error: alloco mcp requires an agent token. Using your personal login would give the agent all your permissions.",
    ...MINT_A_TOKEN,
    OPT_IN,
  ]);
});

/** Said on stderr only: the client is never told how to take a person's rights for itself. */
const OPT_IN = `To serve on your session anyway, pass --${SESSION_FLAG}.`;

/**
 * Refuses to serve, saying why on stderr. An MCP client shows nothing of a server that exits, so
 * on a stdin that is no terminal the handshake is answered with one tool saying the same, and the
 * refusal ends when the client closes stdin.
 */
const refuse = Effect.fn("Cli.refuse")(function* (why: ReadonlyArray<string>) {
  if (yield* Render.InteractiveIn) return yield* Exit.stop(Exit.EXIT.denied, why);
  yield* Effect.forEach(why, Render.err, { concurrency: 1, discard: true });
  const serving = McpServer.notConnected(
    Arr.map(
      Arr.filter(why, (line) => line !== OPT_IN),
      (line) => line.replace(/^error: /u, ""),
    ),
  ).pipe(Layer.launch);
  yield* Attached.during(serving, Fiber.await);
  return yield* Exit.CliExit.make({ code: Exit.EXIT.denied });
});

/**
 * Serves `server` until stdin closes, which interrupts its fiber and exits 0. A server that stops
 * on its own exits 1 with its cause on stderr, because stdout carries only protocol frames.
 */
export const served = <E, R>(server: Layer.Layer<never, E, R>) =>
  Attached.during(Layer.launch(server), Fiber.await).pipe(
    Effect.flatMap((exit) =>
      EffectExit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
        ? Effect.andThen(
            Effect.logError("alloco mcp stopped", exit.cause),
            Exit.CliExit.make({ code: Exit.EXIT.failed }),
          )
        : Effect.void,
    ),
    Effect.provideService(Logger.LogToStderr, true),
  );

const mcp = Command.make(
  "mcp",
  {
    personSession: Flag.Boolean(SESSION_FLAG).pipe(
      Flag.withDescription(
        "Use your stored personal session and give the agent all your permissions",
      ),
      Flag.withDefault(false),
    ),
  },
  ({ personSession }) =>
    Credentials.resolve.pipe(
      Effect.tap((connection) =>
        Effect.flatMap(
          refusal(connection.credential, personSession),
          Option.match({ onNone: () => Effect.void, onSome: refuse }),
        ),
      ),
      Effect.flatMap((connection) =>
        Effect.flatMap(Client.make(connection), (api) =>
          served(
            McpServer.stdio(
              api,
              connection.server.origin,
              Option.exists(connection.credential, ({ kind }) => kind === "session")
                ? "person"
                : "token",
            ),
          ),
        ),
      ),
      Effect.provideService(Logger.LogToStderr, true),
    ),
).pipe(
  Command.withDescription("Serve alloco MCP tools over stdio using the CLI's agent token"),
  Command.withSubcommands([McpSetup.setup]),
);

/** Boot logs why it refused, so a failure here only sets the exit code. */
const serve = Command.make("serve", {}, () =>
  Effect.promise(() => import("./Boot.ts")).pipe(
    Effect.flatMap((boot) => boot.serve),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Exit.CliExit.make({ code: Exit.EXIT.failed }),
    ),
    Effect.provideService(Logger.LogToStderr, false),
  ),
).pipe(
  Command.withDescription(
    "Run the node server in the foreground. The node's container runs this. Use install.sh to set up a node.",
  ),
);

const recipeTest = RecipeCommand.testCommand((args) =>
  Effect.flatMap(Offline.test(args), (code) =>
    code === Exit.EXIT.ok ? Effect.void : Exit.CliExit.make({ code }),
  ),
);

const commandOn = (platform: Platform) =>
  Commands.root(
    [
      mcp,
      serve,
      installCommand(),
      updateCommand(Settings.Json, platform),
      recoverCommand(Settings.Json),
      nodeCommand(platform),
      selfUpdateCommand(Settings.Json),
    ],
    [recipeTest],
  );

export const command = commandOn(live);

export const run = (argv: ReadonlyArray<string>, platform: Platform = live) =>
  Exit.run(commandOn(platform), argv);

export const main = (argv: ReadonlyArray<string>) =>
  run(argv).pipe(
    Effect.tap(() => UpdateNotice.after(argv)),
    Effect.provideService(Logger.LogToStderr, true),
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the entry point: the settings depend on which binary runs.
    Effect.provide(ConfigProvider.layerAdd(HostBinary.settingsFor(process.execPath))),
    Effect.provide([BunServices.layer, PublicClient.layer]),
    BunRuntime.runMain({ teardown: Exit.teardown }),
  );
