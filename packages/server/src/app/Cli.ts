import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import { Command, Flag } from "effect/cli";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as EffectExit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";

import * as Client from "#cli/api/Client.ts";
import * as Commands from "#cli/api/Commands.ts";
import * as Credentials from "#cli/api/Credentials.ts";
import * as Exit from "#cli/api/Exit.ts";
import * as McpSetup from "#cli/api/McpSetup.ts";
import * as Render from "#cli/api/Render.ts";
import * as Settings from "#cli/api/Settings.ts";
import * as Offline from "#cli/recipe/Offline.ts";
import * as RecipeCommand from "#cli/recipe/RecipeCommand.ts";
import { installCommand } from "#cli/system/InstallCommand.ts";
import { recoverCommand } from "#cli/system/RecoverCommand.ts";
import { selfUpdateCommand } from "#cli/system/SelfUpdateCommand.ts";
import { updateCommand } from "#cli/system/UpdateCommand.ts";
import * as UpdateNotice from "#cli/system/UpdateNotice.ts";
import * as Attached from "#fibers/Attached.ts";
import * as McpServer from "#mcp/Server.ts";

const SESSION_FLAG = "unsafe-person-session";

const MINT_A_TOKEN = [
  "Connect this agent in the panel with a one-time code.",
  "  alloco mcp setup --url <panel-url>",
  "Or mint a token with explicit grants.",
  "  alloco token mint --name agent --grant project:prj_k7m4t9=operator --expires-at 30d",
  "  ALLOCO_TOKEN=<secret> alloco mcp",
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
 * Forks the stdio MCP server as a child fiber because closing stdin ends the transport by
 * interrupting its fiber; routes logs to stderr so stdout carries only protocol frames.
 */
/**
 * Serves `server` until stdin closes, which interrupts it: exit 0. One that stops on its own exits
 * 1 with its cause on stderr, reported here so nothing but protocol ever reaches stdout.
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

const recipeTest = RecipeCommand.testCommand((args) =>
  Effect.flatMap(Offline.test(args), (code) =>
    code === Exit.EXIT.ok ? Effect.void : Exit.CliExit.make({ code }),
  ),
);

export const command = Commands.root(
  [
    mcp,
    installCommand(),
    updateCommand(Settings.Json),
    recoverCommand(Settings.Json),
    selfUpdateCommand(Settings.Json),
  ],
  [recipeTest],
);

export const run = (argv: ReadonlyArray<string>) => Exit.run(command, argv);

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const main = run(argv).pipe(
    Effect.tap(() => UpdateNotice.after(argv)),
    Effect.provideService(Logger.LogToStderr, true),
    Effect.provide([NodeServices.layer, NodeHttpClient.layerNodeHttp]),
  );
  NodeRuntime.runMain(main, { teardown: Exit.teardown });
}
