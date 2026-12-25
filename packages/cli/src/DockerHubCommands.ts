/** The node's own Docker Hub account, for pulls from Docker Hub no organisation's integration covers. */
import { System } from "@alloco/contract";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Args from "./CliArgs.ts";
import * as Render from "./CliRender.ts";
import * as Input from "./FileInput.ts";

const showAccount = Render.answer(System.DockerHubCredential, (account) =>
  Render.fields([
    ["username", Render.orDash(account.username)],
    ["token", account.hasCredential ? "set" : "-"],
    ["revision", String(account.revision)],
  ]),
);

const Username = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));

const accountGet = Command.make("get", {}, () =>
  Calls.read((api) => api.system.getDockerHubCredential(), showAccount),
).pipe(
  Command.withDescription(
    "Show the node's Docker Hub account; the token never shows (node.settings)",
  ),
);

/** Saves `username` (null clears) on the revision given, or the one read right before. */
const save = (
  username: string | null,
  token: Option.Option<Redacted.Redacted<string>>,
  revision: Option.Option<number>,
) =>
  Calls.revise(
    revision,
    (api) => Effect.map(api.system.getDockerHubCredential(), (read) => read.revision),
    (api, based) =>
      api.system.updateDockerHubCredential({
        payload: {
          revision: based,
          username,
          ...Args.some("credential", Option.map(token, Redacted.value)),
        },
      }),
  ).pipe(Effect.flatMap(showAccount));

const accountSet = Command.make(
  "set",
  {
    username: Args.flag("username", Username, "Docker Hub username"),
    ...Input.secretFlags("token", "the Docker Hub access token"),
    revision: Args.revision,
  },
  ({ username, file, env, revision }) =>
    Effect.flatMap(Input.secret("token", { file, env }), (token) =>
      save(username, token, revision),
    ),
).pipe(
  Command.withDescription(
    "Set the Docker Hub account the node pulls with when no organisation's registry integration covers docker.io; the token is needed the first time (node.settings)",
  ),
);

const accountClear = Command.make("clear", { revision: Args.revision }, ({ revision }) =>
  save(null, Option.none(), revision),
).pipe(Command.withDescription("Pull from Docker Hub anonymously again (node.settings)"));

export const dockerHub = Command.make("docker-hub").pipe(
  Command.withDescription(
    "The node's Docker Hub account, sparing anonymous pull limits (node.settings)",
  ),
  Command.withSubcommands([accountGet, accountSet, accountClear]),
);
