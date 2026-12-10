/** The node's own Docker Hub account, for pulls from Docker Hub no organisation's integration covers. */
import { System } from "@alloco/contract";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import * as Client from "./Client.ts";
import * as Input from "./Input.ts";
import * as Render from "./Render.ts";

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
  Command.withDescription("Show the node's Docker Hub account; the token never shows (Node full)"),
);

/** Saves `username` (null clears) on the revision given, or the one read right before. */
const save = Effect.fn("DockerHub.save")(function* (
  username: string | null,
  token: Option.Option<Redacted.Redacted<string>>,
  revision: Option.Option<number>,
) {
  const api = yield* Client.connect;
  const based = Option.isSome(revision)
    ? revision.value
    : (yield* Calls.call(api.system.getDockerHubCredential())).revision;
  const saved = yield* Calls.sendOn(api, (client) =>
    client.system.updateDockerHubCredential({
      payload: {
        revision: based,
        username,
        ...Args.some("credential", Option.map(token, Redacted.value)),
      },
    }),
  );
  yield* showAccount(saved);
});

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
    "Set the Docker Hub account the node pulls with when no organisation's registry integration covers docker.io; the token is needed the first time (Node full)",
  ),
);

const accountClear = Command.make("clear", { revision: Args.revision }, ({ revision }) =>
  save(null, Option.none(), revision),
).pipe(Command.withDescription("Pull from Docker Hub anonymously again (Node full)"));

export const dockerHub = Command.make("docker-hub").pipe(
  Command.withDescription(
    "The node's Docker Hub account, sparing anonymous pull limits (Node full)",
  ),
  Command.withSubcommands([accountGet, accountSet, accountClear]),
);
