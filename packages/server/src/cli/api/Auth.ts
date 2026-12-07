import { Access, Catalog, Healthz, Ids, Readiness, SESSION_COOKIE } from "@alloco/contract";
import * as Arr from "effect/Array";
import { CliError, Command, Flag } from "effect/cli";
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

const showHealthz = Render.answer(Healthz, (health) => [
  `alloco ${health.version}: ${health.status}`,
]);

const checkRows = (report: Catalog.NodeHealthReport) =>
  Render.table(
    ["CHECK", "STATUS", "RAN", "FOUND", "FIX"],
    Arr.map(report.checks, (check) => [
      check.id,
      check.status,
      Render.when(check.ranAt),
      check.found,
      Render.orDash(check.fix),
    ]),
  );

const showNodeHealth = Render.answer(Catalog.NodeHealthSnapshot, (snapshot) =>
  checkRows(snapshot.report),
);
const showReport = Render.answer(Catalog.NodeHealthReport, checkRows);

const healthNode = Command.make("node", { approval: Calls.approval }, ({ approval }) =>
  Calls.send(approval, (api, headers) => api.catalog.getNodeHealth({ headers })).pipe(
    Effect.flatMap(showNodeHealth),
  ),
).pipe(Command.withDescription("Show node health checks and fixes (node admin)"));

const healthRecheck = Command.make("recheck", { approval: Calls.approval }, ({ approval }) =>
  Calls.send(approval, (api, headers) => api.runtime.recheckNodeHealth({ headers })).pipe(
    Effect.flatMap(showReport),
  ),
).pipe(Command.withDescription("Re-run all node health checks now (node admin)"));

const showReady = Render.answer(Readiness, (ready: Readiness) => [
  `alloco ${ready.version}: ${ready.status}`,
  ...Render.table(
    ["CHECK", "READY", "DETAIL"],
    Arr.map(ready.checks, (check) => [check.name, check.ready ? "yes" : "no", check.detail]),
  ),
]);

const healthReady = Command.make("ready", {}, () =>
  Calls.read((api) => api.health.readyz(), showReady),
).pipe(Command.withDescription("Check full node readiness: store, engine, and gateway"));

export const health = Command.make("health", {}, () =>
  Calls.read((api) => api.health.healthz(), showHealthz),
).pipe(
  Command.withDescription("Check node liveness and health checks"),
  Command.withSubcommands([healthReady, healthNode, healthRecheck]),
);

const showSignedIn = Render.answer(Access.SignedIn, (signedIn) => [
  `signed in as ${signedIn.person.username} (session ${signedIn.sessionId}, expires ${Render.when(signedIn.expiresAt)})`,
]);

const showMe = Render.answer(Access.Me, (me) =>
  Render.fields([
    ["person", `${me.person.username} (${me.person.id})`],
    ["node admin", me.person.nodeAdmin ? "yes" : "no"],
    ["via", me.tokenId === null ? `session ${Render.orDash(me.sessionId)}` : `token ${me.tokenId}`],
  ]),
);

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
    approval: Calls.approval,
  },
  ({ session, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.auth.revokeSession({ params: { sessionId: session }, headers }),
    ).pipe(Effect.andThen(Render.done(`revoked ${session}`, { sessionId: session }))),
).pipe(Command.withDescription("Revoke one of your sessions"));

const sessions = Command.make("sessions").pipe(
  Command.withDescription("Manage your active sessions"),
  Command.withSubcommands([sessionsList, sessionsRevoke]),
);

const grantsText = (grants: ReadonlyArray<Access.TokenGrant>) =>
  Arr.join(
    Arr.map(grants, (grant) => `${grant.scope}=${Args.roleName(grant.roleId)}`),
    ", ",
  );

const showTokens = Render.answer(Access.TokenList, (list) =>
  Render.table(
    ["TOKEN", "NAME", "GRANTS", "LAST USED", "EXPIRES", "REVOKED"],
    Arr.map(list.tokens, (token) => [
      token.id,
      token.name,
      grantsText(token.grants),
      Render.when(token.lastUsedAt),
      Render.when(token.expiresAt),
      Render.when(token.revokedAt),
    ]),
  ),
);

const isScope = Schema.is(Access.Scope);

const grantOf = (pair: string) => {
  const at = pair.lastIndexOf("=");
  const scope = pair.slice(0, at);
  const roleId = Args.roleIdOf(pair.slice(at + 1));
  if (at <= 0 || !isScope(scope) || Option.isNone(roleId)) {
    return Effect.fail(
      `invalid --grant "${pair}": expected SCOPE=ROLE (e.g. project:prj_...=viewer)`,
    );
  }
  const grant: Access.TokenGrant = { scope, roleId: roleId.value };
  return Effect.succeed(grant);
};

const showMinted = Render.answer(Access.AgentTokenCreated, (created) => [
  `minted ${created.token.id} (${created.token.name})`,
  `secret (shown once): ${created.secret}`,
]);

const grantsFlag = (least: number, description: string) =>
  Flag.String("grant").pipe(
    Flag.withMetavar("SCOPE=ROLE"),
    Flag.withDescription(`${description}: a built-in role name or rol_... (repeatable)`),
    Flag.atLeast(least),
    Flag.mapEffect((pairs) =>
      Effect.mapError(Effect.forEach(pairs, grantOf, { concurrency: 1 }), (message) =>
        CliError.ValidationError.make({ message }),
      ),
    ),
  );

const tokenId = Args.argument("token", Ids.TokenId, "Token ID (tok_...)");

const tokensMint = Command.make(
  "mint",
  {
    name: Args.name("Token label"),
    grants: grantsFlag(1, "Scope and role grant"),
    expiresAt: Flag.String("expires-at").pipe(
      Flag.withMetavar("ISO"),
      Flag.withDescription("Expiration timestamp in ISO-8601 UTC"),
      Flag.mapEffect(Args.parse(Schema.DateTimeUtcFromString)),
      Flag.optional,
    ),
    store: Flag.Boolean("store").pipe(
      Flag.withDescription("Save the new token as the local CLI credential"),
      Flag.withDefault(false),
    ),
    approval: Calls.approval,
  },
  ({ name, grants, expiresAt, store, approval }) =>
    Effect.gen(function* () {
      const connection = yield* Credentials.resolve;
      const created = yield* Calls.send(approval, (api, headers) =>
        api.access.mintToken({
          headers,
          payload: { name, grants, ...Args.some("expiresAt", expiresAt) },
        }),
      );
      if (store) {
        yield* Credentials.write({
          server: connection.server.origin,
          credential: { kind: "token", secret: created.secret },
        });
      }
      yield* showMinted(created);
    }),
).pipe(
  Command.withDescription("Mint an agent token within your permissions (secret is shown once)"),
);

const tokensList = Command.make("list", {}, () =>
  Calls.read((api) => api.access.listTokens(), showTokens),
).pipe(Command.withDescription("List your agent tokens"));

const showToken = Render.answer(Access.AgentToken, (token) => [
  `${token.id} (${token.name}): ${grantsText(token.grants)}`,
]);

const tokensUpdate = Command.make(
  "update",
  {
    token: tokenId,
    name: Args.name("New token label").pipe(Flag.optional),
    grants: grantsFlag(0, "Replace every grant with these"),
    approval: Calls.approval,
  },
  ({ token, name, grants, approval }) =>
    Effect.gen(function* () {
      if (Option.isNone(name) && grants.length === 0) {
        return yield* usage("pass --name, --grant, or both");
      }
      const updated = yield* Calls.send(approval, (api, headers) =>
        api.access.updateToken({
          params: { tokenId: token },
          headers,
          payload: { ...Args.some("name", name), ...(grants.length === 0 ? {} : { grants }) },
        }),
      );
      yield* showToken(updated);
    }),
).pipe(Command.withDescription("Rename a live token or replace all its grants"));

const tokensRevoke = Command.make(
  "revoke",
  { token: tokenId, approval: Calls.approval },
  ({ token, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.access.revokeToken({ params: { tokenId: token }, headers }),
    ).pipe(Effect.andThen(Render.done(`revoked ${token}`, { tokenId: token }))),
).pipe(Command.withDescription("Revoke an agent token and any tokens it minted"));

const tokens = Command.make("tokens").pipe(
  Command.withDescription("Manage your agent tokens"),
  Command.withSubcommands([tokensList, tokensMint, tokensUpdate, tokensRevoke]),
);

export const auth = Command.make("auth").pipe(
  Command.withDescription("Sign in and manage sessions and agent tokens"),
  Command.withSubcommands([login, logout, whoami, sessions, tokens]),
);

const showRequests = Render.answer(Access.RequestList, (list) =>
  Render.table(
    ["REQUEST", "TOKEN", "ACTION", "STATE", "EXPIRES"],
    Arr.map(list.requests, (request) => [
      request.id,
      request.tokenName,
      request.action,
      request.state,
      Render.when(request.expiresAt),
    ]),
  ),
);

const approvalList = Command.make("list", {}, () =>
  Calls.read((api) => api.access.listRequests(), showRequests),
).pipe(Command.withDescription("List pending approval requests for your tokens"));

const showDecided = Render.answer(Access.ApprovalRequest, (request) => [
  `${request.id}: ${request.state}${request.allowedFor === null ? "" : ` (${request.allowedFor})`}`,
]);

const approvalDecide = Command.make(
  "decide",
  {
    request: Args.argument("request", Ids.RequestId, "Approval request ID (req_...)"),
    decision: Args.argument(
      "decision",
      Access.RequestDecision,
      "Decision: allow_once, allow_session, or reject",
    ),
    approval: Calls.approval,
  },
  ({ request, decision, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.access.decideRequest({
        params: { requestId: request },
        headers,
        payload: { decision },
      }),
    ).pipe(Effect.flatMap(showDecided)),
).pipe(Command.withDescription("Approve or reject a token's approval request"));

const showAllowances = Render.answer(Access.AllowanceList, (list) =>
  Render.table(
    ["ALLOWANCE", "TOKEN", "ACTION", "REQUEST", "EXPIRES"],
    Arr.map(list.allowances, (allowance) => [
      allowance.id,
      allowance.tokenId,
      allowance.action,
      allowance.requestId,
      Render.when(allowance.expiresAt),
    ]),
  ),
);

const approvalAllowances = Command.make("allowances", {}, () =>
  Calls.read((api) => api.access.listAllowances(), showAllowances),
).pipe(Command.withDescription("List the session allowances your tokens hold from allow_session"));

export const approval = Command.make("approval").pipe(
  Command.withDescription("Manage approval requests from agent tokens"),
  Command.withSubcommands([approvalList, approvalDecide, approvalAllowances]),
);

const target = <T>(name: string, schema: Schema.Codec<T, unknown>) =>
  Args.flag(name, schema, `Target ${name} ID`).pipe(Flag.optional);

const showDecision = Render.answer(Access.CheckResult, (result) =>
  Arr.flatMap(result.decisions, (decision) => [
    `${decision.status}${decision.reason === null ? "" : `: ${decision.reason}`}`,
    ...Arr.map(decision.missing, (right) => `  missing: ${Calls.describeRight(right)}`),
  ]),
);

const DECISION_EXIT = { allow: EXIT.ok, ask: EXIT.approvalPending, deny: EXIT.denied } as const;

export const check = Command.make(
  "check",
  {
    action: Args.argument("action", Access.Action, "Action name (e.g. power.restart, files.write)"),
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
    "Check whether you can run an action without running it (exits 0 allow, 6 ask, 3 deny)",
  ),
);
