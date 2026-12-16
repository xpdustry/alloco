import { Access, Ids, SESSION_COOKIE } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { Cookies } from "effect/http";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import * as Client from "./Client.ts";
import * as Credentials from "./Credentials.ts";
import { CliExit, EXIT, stop, usage } from "./Exit.ts";
import * as Render from "./Render.ts";

const showSignedIn = Render.answer(Access.SignedIn, (signedIn) => [
  `signed in as ${signedIn.person.username} (session ${signedIn.sessionId}, expires ${Render.when(signedIn.expiresAt)})`,
]);

/** The categories held on the node, strongest first as `Access.Levels` lists them. */
const nodeLevels = (levels: Access.Levels) => {
  const held = Arr.filter(Object.entries(levels), ([, level]) => level !== "none");
  return held.length === 0
    ? "none"
    : Arr.join(
        Arr.map(held, ([category, level]) => `${category} ${level}`),
        ", ",
      );
};

const showMe = Render.answer(Access.Me, (me) => [
  ...Render.fields([
    ["person", `${me.person.username} (${me.person.id})`],
    ["node", nodeLevels(me.node)],
    ["via", me.tokenId === null ? `session ${Render.orDash(me.sessionId)}` : `token ${me.tokenId}`],
  ]),
  ...(me.tokenId !== null && me.node.node === "none"
    ? ["Node health requires Node read. Request it with `alloco token extend-url --add node:read`."]
    : []),
]);

const signIn = Effect.fn("Auth.signIn")(function* (
  connection: Credentials.Connection,
  username: string,
  password: Redacted.Redacted<string>,
) {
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
});

const storeToken = Effect.fn("Auth.storeToken")(function* (connection: Credentials.Connection) {
  const credential = Option.filter(connection.credential, (held) => held.kind === "token");
  if (Option.isNone(credential)) {
    return yield* usage(
      "pass --username to sign in, or provide --token / ALLOCO_TOKEN to store a token",
    );
  }
  const api = yield* Client.make(connection);
  const me = yield* Calls.call(api.auth.me());
  yield* Credentials.write({
    server: connection.server.origin,
    username: me.person.username,
    credential: { kind: "token", secret: Redacted.value(credential.value.secret) },
  });
  yield* showMe(me);
});

const login = Command.make(
  "login",
  {
    username: Flag.String("username").pipe(
      Flag.withDescription("Username to sign in with (omit to store --token or ALLOCO_TOKEN)"),
      Flag.optional,
    ),
    password: Flag.Redacted("password").pipe(
      Flag.withDescription("Account password (or ALLOCO_PASSWORD)"),
      Flag.withFallbackConfig(Config.Redacted("ALLOCO_PASSWORD")),
      Flag.optional,
    ),
  },
  ({ username, password }) =>
    Effect.gen(function* () {
      const connection = yield* Credentials.resolve;
      yield* Credentials.forgetElsewhere;
      if (Option.isNone(username)) return yield* storeToken(connection);
      if (Option.isNone(password)) {
        return yield* usage("--password (or ALLOCO_PASSWORD) is required");
      }
      yield* signIn(connection, username.value, password.value);
    }),
).pipe(
  Command.withDescription(
    "Sign in with a password or verify a token and save credentials to config.json (0600)",
  ),
);

const logout = Command.make("logout", {}, () =>
  Effect.gen(function* () {
    const connection = yield* Credentials.resolve;
    const stored = yield* Credentials.read;
    const isSession = Option.exists(stored, (held) => held.credential.kind === "session");
    if (isSession && Option.isSome(connection.credential)) {
      const api = yield* Client.make(connection);
      yield* Effect.ignore(api.auth.logout());
    }
    const at = yield* Credentials.remove;
    yield* Render.done(`signed out; removed stored credentials at ${at}`, { config: at });
  }),
).pipe(
  Command.withDescription("Revoke the stored session on the node and remove local credentials"),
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

const showDecision = Render.answer(Access.CheckResult, (result) =>
  Arr.flatMap(result.decisions, (decision) => [
    `${decision.status}${decision.reason === null ? "" : `: ${decision.reason}`}`,
    ...Arr.map(decision.missing, (right) => `  missing: ${Calls.describeRight(right)}`),
    ...(decision.extendUrl === null
      ? []
      : ["  the token's owner can add it at:", decision.extendUrl]),
  ]),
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
      yield* showDecision(result);
      const status = result.decisions[0]?.status ?? "deny";
      if (status !== "allow") return yield* CliExit.make({ code: DECISION_EXIT[status] });
    }),
).pipe(
  Command.withDescription(
    "Check whether you can run an action without running it (exits 0 allow, 3 deny). A token is allowed only what both it and its owner hold; denied what its owner holds, it is given the link its owner opens to add it.",
  ),
);
