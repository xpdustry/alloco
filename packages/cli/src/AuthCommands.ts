import { Access, Ids, SESSION_COOKIE } from "@alloco/contract";
import { Argument, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { Cookies } from "effect/http";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import { CliExit, EXIT, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Credentials from "./CredentialStore.ts";
import * as Input from "./FileInput.ts";
import { promptPassword } from "./PasswordPrompt.ts";

const passwordOr = Effect.fn("Auth.passwordOr")(function* (source: Input.SecretSource) {
  const given = yield* Input.secret("password", source);
  const env = yield* Config.option(Config.Redacted("ALLOCO_PASSWORD"));
  const known = Option.orElse(given, () => env);
  if (Option.isSome(known)) return known.value;
  return yield* promptPassword(
    "Password",
    "pass --password-file (- for stdin) or --password-env, or set ALLOCO_PASSWORD",
  );
});

const signIn = Effect.fn("Auth.signIn")(function* (
  server: URL,
  username: string,
  password: Redacted.Redacted<string>,
) {
  const none = { server, credential: Option.none(), elsewhere: Option.none() };
  const api = yield* Client.make(none);
  const [, response] = yield* api.auth.login({
    payload: { username, password: Redacted.value(password) },
    responseMode: "decoded-and-response",
  });
  const secret = Cookies.getValue(response.cookies, SESSION_COOKIE);
  if (Option.isNone(secret)) {
    return yield* stop(EXIT.failed, "error: the node did not return a session cookie");
  }
  return { kind: "session", secret: Redacted.make(secret.value) } as const;
});

export const login = Calls.command(
  "login",
  "Sign in with a password, or store an agent token, for the commands after this one",
  {
    username: Flag.String("username").pipe(
      Flag.withDescription("Username to sign in with; asks for the password at a terminal"),
      Flag.optional,
    ),
    password: Input.secretFlags("password", "the account's password"),
    token: Input.secretFlags("token", "an agent token to store"),
  },
  Effect.fn("Auth.login")(function* ({ username, password, token }) {
    const { server, credential } = yield* Credentials.resolve;
    const given = yield* Input.secret("token", token);
    if (Option.isSome(username) && Option.isSome(given)) {
      return yield* usage("pass --username or a token, not both");
    }
    const held = Option.isSome(username)
      ? yield* Effect.flatMap(passwordOr(password), (secret) =>
          signIn(server, username.value, secret),
        )
      : Option.isSome(given)
        ? yield* Credentials.tokenOf(given.value, "--token-file or --token-env")
        : Option.getOrUndefined(Option.filter(credential, ({ kind }) => kind === "token"));
    if (held === undefined) {
      return yield* usage(
        "pass --username, or --token-file (- for stdin), --token-env or ALLOCO_TOKEN",
      );
    }
    const api = yield* Client.make({
      server,
      credential: Option.some(held),
      elsewhere: Option.none(),
    });
    const { person } = yield* api.auth.me();
    const stored = { server: server.origin, username: person.username, credential: held };
    const config = yield* Credentials.write(stored);
    yield* Calls.print({ person, config }, [`signed in as ${person.username}`]);
    yield* Credentials.warnIfOverridden(stored);
  }),
);

export const logout = Calls.command(
  "logout",
  "Forget the stored login and end it on its node: a session signs out, a token is revoked",
  {},
  Effect.fn("Auth.logout")(function* () {
    const stored = yield* Credentials.read;
    const config = yield* Credentials.remove;
    if (Option.isSome(stored)) {
      const { server, credential } = stored.value;
      const api = yield* Client.make({
        server: yield* Credentials.parseServer(server),
        credential: Option.some(credential),
        elsewhere: Option.none(),
      });
      yield* Effect.catch(api.auth.logout(), (error) =>
        Render.err(
          `warning: ${server} did not end the ${credential.kind}, which works until it expires: ${String(Render.at(error, "message") ?? Render.at(error, "title"))}`,
        ),
      );
    }
    yield* Calls.print({ ok: true, config }, [`signed out; removed ${config}`]);
  }),
);

const target = <T>(name: string, schema: Schema.Codec<T, string>) =>
  Flag.String(name).pipe(Flag.withSchema(schema), Flag.optional);

export const check = Calls.command(
  "check",
  "Say whether you may do an action, without doing it (exit 3 if not)",
  {
    action: Argument.Literals("action", Access.Action.literals).pipe(
      Argument.withDescription("Such as power.restart or files.write"),
    ),
    targets: {
      org: target("org", Ids.OrgId),
      project: target("project", Ids.ProjectId),
      unit: target("unit", Ids.UnitId),
      volume: target("volume", Ids.VolumeId),
      resource: target("resource", Ids.AnyId),
    },
  },
  Effect.fn("Auth.check")(function* ({ action, targets }) {
    const api = yield* Client.connect;
    const { decisions } = yield* api.access.check({
      payload: {
        checks: [
          {
            action,
            targets: {
              ...(Option.isSome(targets.org) ? { org: targets.org.value } : {}),
              ...(Option.isSome(targets.project) ? { project: targets.project.value } : {}),
              ...(Option.isSome(targets.unit) ? { unit: targets.unit.value } : {}),
              ...(Option.isSome(targets.volume) ? { volume: targets.volume.value } : {}),
              ...(Option.isSome(targets.resource) ? { resource: targets.resource.value } : {}),
            },
          },
        ],
      },
    });
    const [decision] = decisions;
    if (decision?.status === "allow") return yield* Calls.print({ decisions }, ["allow"]);
    const lines = decision === undefined ? [] : yield* Calls.missingLines(decision);
    yield* Calls.print({ decisions }, [`deny: ${decision?.reason ?? ""}`, ...lines]);
    return yield* CliExit.make({ code: EXIT.denied });
  }),
);
