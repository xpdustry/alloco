import {
  Access,
  Ids,
  MissingRights,
  Refusals,
  SESSION_COOKIE,
  SessionEndpoints,
} from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { Cookies } from "effect/http";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import { CliExit, EXIT, stop, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Credentials from "./CredentialStore.ts";
import * as Input from "./FileInput.ts";
import { promptPassword } from "./PasswordPrompt.ts";

const showSignedIn = Render.answer(Access.SignedIn, (signedIn) => [
  `signed in as ${signedIn.person.username} (session ${signedIn.sessionId}, expires ${Render.when(signedIn.expiresAt)})`,
]);

/** The permissions held on the node, in catalog order. */
const nodePermissions = (held: ReadonlyArray<Access.Permission>) =>
  held.length === 0 ? "none" : Arr.join(held, ", ");

const viaOf = (me: typeof Access.Me.Type) => {
  if (me.tokenId === null) return `session ${Render.orDash(me.sessionId)}`;
  return me.followsOwner ? `token ${me.tokenId} (same as your account)` : `token ${me.tokenId}`;
};

const showMe = Render.answer(SessionEndpoints.MeSnapshot, (me) => [
  ...Render.fields([
    ["person", `${me.person.username} (${me.person.id})`],
    ["node", nodePermissions(me.node)],
    ["via", viaOf(me)],
  ]),
  ...(me.tokenId !== null && !me.followsOwner && !Arr.contains(me.node, "node.read")
    ? ["Node health requires node.read. Request it with `alloco token extend-url --add node.read`."]
    : []),
]);

const isPassword = Schema.is(Access.Login.fields.password);

const signIn = Effect.fn("Auth.signIn")(function* (
  connection: Credentials.Connection,
  username: string,
  password: Redacted.Redacted<string>,
) {
  if (!isPassword(Redacted.value(password))) {
    return yield* usage("the password must be 1 to 1024 characters");
  }
  const api = yield* Client.make({ server: connection.server, credential: Option.none() });
  const [signedIn, response] = yield* Calls.call(
    api.auth.login({
      payload: { username, password: Redacted.value(password) },
      responseMode: "decoded-and-response",
    }),
  );
  const secret = Cookies.getValue(response.cookies, SESSION_COOKIE);
  if (Option.isNone(secret)) {
    return yield* stop(EXIT.failed, "error: node did not return a session cookie");
  }
  yield* Credentials.write({
    server: connection.server.origin,
    username,
    credential: { kind: "session", secret: secret.value },
  });
  yield* showSignedIn(signedIn);
  yield* Credentials.warnIfOverridden(connection.server.origin, secret.value);
});

const storeToken = Effect.fn("Auth.storeToken")(function* (
  connection: Credentials.Connection,
  given: Option.Option<Redacted.Redacted<string>>,
) {
  const credential = yield* Option.isSome(given)
    ? Effect.asSome(Credentials.tokenOf(given.value, "--token-file or --token-env"))
    : Credentials.envToken;
  if (Option.isNone(credential)) {
    return yield* usage(
      "pass --username to sign in, or --token-file (- for stdin), --token-env or ALLOCO_TOKEN to store a token",
    );
  }
  const api = yield* Client.make({ server: connection.server, credential });
  const me = yield* Calls.call(api.auth.me());
  yield* Credentials.write({
    server: connection.server.origin,
    username: me.person.username,
    credential: { kind: "token", secret: Redacted.value(credential.value.secret) },
  });
  yield* showMe(me);
  yield* Credentials.warnIfOverridden(
    connection.server.origin,
    Redacted.value(credential.value.secret),
  );
});

const passwordFlags = Input.secretFlags("password", "the account's password");
const tokenFlags = Input.secretFlags("token", "an agent token to store");

const login = Command.make(
  "login",
  {
    username: Flag.String("username").pipe(
      Flag.withDescription(
        "Username to sign in with. Asks for the password unless ALLOCO_PASSWORD, --password-file or --password-env gives it",
      ),
      Flag.optional,
    ),
    passwordFile: passwordFlags.file,
    passwordEnv: passwordFlags.env,
    tokenFile: tokenFlags.file,
    tokenEnv: tokenFlags.env,
  },
  ({ username, passwordFile, passwordEnv, tokenFile, tokenEnv }) =>
    Effect.gen(function* () {
      const connection = yield* Credentials.resolve;
      yield* Credentials.forgetElsewhere;
      const token = yield* Input.secret("token", { file: tokenFile, env: tokenEnv });
      const password = yield* Input.secret("password", { file: passwordFile, env: passwordEnv });
      if (Option.isNone(username)) {
        if (Option.isSome(password)) return yield* usage("pass --username with the password");
        return yield* storeToken(connection, token);
      }
      if (Option.isSome(token)) {
        return yield* usage("pass --username to sign in or a token to store, not both");
      }
      const fromEnv = yield* Config.option(Config.Redacted("ALLOCO_PASSWORD"));
      const known = Option.orElse(password, () => fromEnv);
      const secret = Option.isSome(known)
        ? known.value
        : yield* promptPassword(
            "Password",
            "set ALLOCO_PASSWORD, or pass --password-file (- for stdin) or --password-env, to sign in without a terminal",
          );
      yield* signIn(connection, username.value, secret);
    }),
).pipe(
  Command.withDescription(
    "Sign in with a password or verify a token and save credentials to config.json (0600)",
  ),
);

/**
 * Ends the stored login on the node it was made on: a session signs out, a token revokes itself.
 * Says why it could not, so the person knows it may still work.
 */
const endOnNode = Effect.fn("Auth.endOnNode")(function* (stored: Credentials.Stored) {
  const server = yield* Credentials.parseServer(stored.server);
  const { kind, secret } = stored.credential;
  const api = yield* Client.make({
    server,
    credential: Option.some({ kind, secret: Redacted.make(secret) }),
  });
  const failed = yield* api.auth.logout().pipe(
    Effect.as(Option.none<Refusals.Refusal>()),
    Effect.catch((error) => Effect.asSome(Refusals.read(error))),
  );
  if (Option.isNone(failed)) return "ended";
  const refused = failed.value;
  if (refused._tag === "unanswered") return "unknown";
  // A login the node no longer takes is already over.
  if ((refused._tag === "problem" || refused._tag === "status") && refused.status === 401) {
    return "kept";
  }
  const why =
    refused._tag === "unreachable"
      ? `could not reach ${server.origin}`
      : `${server.origin} did not end it (${refused._tag === "problem" || refused._tag === "status" ? `HTTP ${refused.status}` : refused.message})`;
  yield* Render.err(
    `warning: ${why}: the stored ${kind} still works until it expires${kind === "token" ? " or is revoked in the panel" : ""}`,
  );
  return "kept";
});

const logout = Command.make("logout", {}, () =>
  Effect.gen(function* () {
    const stored = yield* Credentials.read;
    const end = Option.isSome(stored) ? yield* endOnNode(stored.value) : "kept";
    const isToken = Option.isSome(stored) && stored.value.credential.kind === "token";
    const at = yield* Credentials.remove;
    if (end === "unknown") {
      return yield* Calls.refuseWith({
        code: EXIT.waitTimedOut,
        wire: { title: "sent, end unknown", config: at, revoked: null },
        lines: [
          `error: the node did not answer, so the ${isToken ? "token" : "session"} may still work`,
          `  removed stored credentials at ${at}`,
          isToken
            ? "  revoke it under Account → Agent tokens in the panel if it is still listed"
            : "  it ends when it expires",
        ],
      });
    }
    const revoked = end === "ended" && isToken;
    // The same token may sit in an agent's config or another machine: none of them works now.
    const said = revoked ? "revoked the token, so it stops working everywhere it is used; " : "";
    yield* Render.done(`signed out; ${said}removed stored credentials at ${at}`, {
      config: at,
      revoked,
    });
  }),
).pipe(
  Command.withDescription(
    "Remove local credentials and end the stored session or revoke the stored token everywhere",
  ),
);

const whoami = Command.make("whoami", {}, () => Calls.read((api) => api.auth.me(), showMe)).pipe(
  Command.withAlias("status"),
  Command.withDescription("Show the current authenticated identity"),
);

const showSessions = Render.answer(Access.SessionList, (list) =>
  Render.table(
    ["SESSION", "CURRENT", "LAST SEEN", "EXPIRES"],
    Arr.map(list.sessions, (session) => [
      session.id,
      session.current ? "yes" : "",
      Render.when(session.lastSeenAt),
      Render.when(session.expiresAt),
    ]),
  ),
);

const sessionsList = Command.make("list", {}, () =>
  Calls.read((api) => api.auth.listSessions(), showSessions),
).pipe(Command.withDescription("List your active sessions, newest first"));

const sessionsRevoke = Command.make(
  "revoke",
  {
    session: Args.argument("session", Ids.SessionId, "Session ID (ses_...)"),
  },
  ({ session }) =>
    Calls.send((api) => api.auth.revokeSession({ params: { sessionId: session } })).pipe(
      Effect.andThen(Render.done(`revoked ${session}`, { sessionId: session })),
    ),
).pipe(Command.withDescription("Revoke one of your sessions"));

const sessions = Command.make("sessions").pipe(
  Command.withDescription("Manage your active sessions"),
  Command.withSubcommands([sessionsList, sessionsRevoke]),
);

export const auth = Command.make("auth").pipe(
  Command.withDescription("Sign in and manage your sessions"),
  Command.withSubcommands([login, logout, whoami, sessions]),
);

const target = <T>(name: string, schema: Schema.Codec<T, unknown>) =>
  Args.flag(name, schema, `Target ${name} ID`).pipe(Flag.optional);

/** What ends a denial in text; the wire keeps the decision as it came. */
interface Next {
  /** Its `extendUrl` as a person can open it. */
  readonly link: string | null;
  /** What to do where no link would. */
  readonly advice: string;
}

const nextOf = Effect.fn("Auth.nextOf")(function* (decision: Access.CapabilityDecision) {
  const { extendUrl, missing } = decision;
  const next: Next =
    extendUrl === null
      ? { link: null, advice: yield* Credentials.adviceOn(missing) }
      : { link: yield* Credentials.absoluteLink(extendUrl), advice: "" };
  return next;
});

const showDecision = (nexts: ReadonlyArray<Next>) =>
  Render.answer(Access.CheckResult, (result) =>
    Arr.flatMap(result.decisions, (decision, index) => {
      const { advice, link } = nexts[index] ?? { advice: "", link: null };
      return [
        `${decision.status}${decision.reason === null ? "" : `: ${decision.reason}`}`,
        ...Arr.map(decision.missing, (right) => `  missing: ${MissingRights.spell(right)}`),
        ...(link === null ? [] : ["  the token's owner can add it at:", link]),
        ...(advice === "" ? [] : [`  hint: ${advice}`]),
      ];
    }),
  );

const DECISION_EXIT = { allow: EXIT.ok, deny: EXIT.denied } as const;

export const check = Command.make(
  "check",
  {
    action: Args.argument(
      "action",
      Access.Action,
      "Action name (e.g. power.restart, files.write, gateway.reconcile)",
    ),
    org: target("org", Ids.OrgId),
    project: target("project", Ids.ProjectId),
    unit: target("unit", Ids.UnitId),
    volume: target("volume", Ids.VolumeId),
    resource: target("resource", Ids.AnyId),
  },
  ({ action, org, project, unit, volume, resource }) =>
    Effect.gen(function* () {
      const api = yield* Client.connect;
      const targets: Access.Targets = {
        ...Args.some("org", org),
        ...Args.some("project", project),
        ...Args.some("unit", unit),
        ...Args.some("volume", volume),
        ...Args.some("resource", resource),
      };
      const result = yield* Calls.call(
        api.access.check({ payload: { checks: [{ action, targets }] } }),
      );
      const nexts = yield* Effect.forEach(result.decisions, nextOf, { concurrency: 1 });
      yield* showDecision(nexts)(result);
      const status = result.decisions[0]?.status ?? "deny";
      if (status !== "allow") return yield* CliExit.make({ code: DECISION_EXIT[status] });
    }),
).pipe(
  Command.withDescription(
    "Check permissions without running the action (exit 0 if allowed, 3 if denied). If only the token lacks permission, the owner can review the request at the printed link.",
  ),
);
