import { Access, Ids } from "@alloco/contract";
import { Permissions, TokenExtension } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import { Argument, CliError, Command, Flag } from "effect/cli";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import * as Client from "./Client.ts";
import * as Credentials from "./Credentials.ts";
import { usage } from "./Exit.ts";
import * as Render from "./Render.ts";
import * as Settings from "./Settings.ts";

const isRoleGrant = Schema.is(Access.TokenRoleGrant);
const isPermissionGrant = Schema.is(Access.TokenPermissionGrant);
const isScope = Schema.is(Access.Scope);

/** A grant as `--grant` spells it: `SCOPE=ROLE`, or `PERMISSION[:ID]`. */
const grantText = (grant: Access.TokenGrant) =>
  "roleId" in grant
    ? `${grant.scope}=${Args.roleName(grant.roleId)}`
    : TokenExtension.formatAddition(grant);

/** What a token may do, as lists say it: its grants, or everything its owner may do. */
const grantsText = (token: Access.AgentToken) =>
  token.followsOwner ? "same as your account" : Arr.join(Arr.map(token.grants, grantText), ", ");

const showMinted = Render.answer(Access.AgentTokenCreated, (created) => [
  `minted ${created.token.id} (${created.token.name}): ${grantsText(created.token)}`,
  created.token.expiresAt === null
    ? "Never expires. Revoke this token when you stop using it."
    : `expires ${Render.when(created.token.expiresAt)}`,
  ...(created.token.followsOwner
    ? [
        `Anyone with this token can do nearly everything you can. ${created.token.expiresAt === null ? "Revocation" : "Expiry"} leaves invitations and permissions granted with it in place.`,
      ]
    : []),
  ...(created.token.followsOwner ||
  created.token.grants.some(
    (grant) =>
      grant.scope === Access.NODE_SCOPE &&
      ("roleId" in grant
        ? Access.BUILT_IN_ROLES.some(
            (role) => role.id === grant.roleId && role.permissions.includes("node.read"),
          )
        : grant.permission === "node.read"),
  )
    ? []
    : ["Node health requires node.read, directly or through a role."]),
  `secret (shown once): ${created.secret}`,
]);

const showToken = Render.answer(Access.AgentToken, (token) => [
  `${token.id} (${token.name}): ${grantsText(token)}`,
]);

const showTokens = Render.answer(Access.TokenList, (list) =>
  Render.table(
    ["TOKEN", "NAME", "GRANTS", "LAST USED", "EXPIRES", "REVOKED"],
    Arr.map(list.tokens, (token) => [
      token.id,
      token.name,
      grantsText(token),
      Render.when(token.lastUsedAt),
      Render.when(token.expiresAt),
      Render.when(token.revokedAt),
    ]),
  ),
);

const ADDITION = "PERMISSION[:ID]";
const ADDITION_HELP = `permissions: ${Arr.join(Permissions.PERMISSION_IDS, ", ")}; ID: org_..., prj_... or unt_..., left out for the whole node; each where it does something: node.*, people.* and node.access on the whole node only, and none below what it acts on (servers.create on a project or above)`;

const roleGrantOf = (pair: string): Access.TokenGrant | undefined => {
  const at = pair.lastIndexOf("=");
  const scope = pair.slice(0, at);
  const roleId = Args.roleIdOf(pair.slice(at + 1));
  if (at <= 0 || !isScope(scope) || Option.isNone(roleId)) return undefined;
  const grant = { scope, roleId: roleId.value };
  return isRoleGrant(grant) ? grant : undefined;
};

const permissionGrantOf = (text: string): Access.TokenGrant | undefined => {
  const addition = TokenExtension.parseAddition(text);
  return isPermissionGrant(addition) ? addition : undefined;
};

const grantOf = (given: string) => {
  const grant = given.includes("=") ? roleGrantOf(given) : permissionGrantOf(given);
  return grant === undefined
    ? Effect.fail(
        `invalid --grant "${given}": ${TokenExtension.misplaced(given) ?? `expected SCOPE=ROLE (project:prj_...=viewer) or ${ADDITION} (power.control:unt_..., node.read)`}`,
      )
    : Effect.succeed(grant);
};

const grantsFlag = (least: number, description: string) =>
  Flag.String("grant").pipe(
    Flag.withMetavar("GRANT"),
    Flag.withDescription(
      `${description}: SCOPE=ROLE (a built-in role name or rol_..., on node, org:..., project:... or unit:...) or ${ADDITION} (${ADDITION_HELP}) (repeatable)`,
    ),
    Flag.atLeast(least),
    Flag.mapEffect((given) =>
      Effect.mapError(Effect.forEach(given, grantOf, { concurrency: 1 }), (message) =>
        CliError.ValidationError.make({ message }),
      ),
    ),
  );

const tokenId = Args.argument("token", Ids.TokenId, "Token ID (tok_...)");

const decodeDate = Schema.decodeUnknownOption(Schema.DateTimeUtcFromString);
const DAYS = /^(?<days>[1-9]\d{0,4})d$/u;

/** `--expires-at`: a date, or a number of days from when the command runs. */
const expiryOf = (given: string) => {
  const text = given.trim();
  const days = DAYS.exec(text)?.groups?.["days"];
  if (days !== undefined) {
    return Effect.succeed((now: DateTime.Utc) => DateTime.add(now, { days: Number(days) }));
  }
  // Date.parse reads a bare number as a year: 3650 without its `d` would be the year 3650.
  const date = /^\d+$/u.test(text) ? Option.none() : decodeDate(text);
  return Option.match(date, {
    onNone: () =>
      Effect.fail(
        CliError.ValidationError.make({
          message:
            "invalid --expires-at: expected a date such as 2027-06-30T00:00:00Z, or days such as 30d",
        }),
      ),
    onSome: (at) => Effect.succeed((): DateTime.Utc => at),
  });
};

const tokensMint = Command.make(
  "mint",
  {
    name: Args.name("Token label"),
    grants: grantsFlag(
      0,
      "Grant a subset of your permissions. Repeat for more grants or use --as-me",
    ),
    asMe: Flag.Boolean("as-me").pipe(
      Flag.withDescription(
        "Follow your current permissions until the token expires or is revoked. Actions requiring a signed-in person are excluded",
      ),
      Flag.withDefault(false),
    ),
    expiresAt: Flag.String("expires-at").pipe(
      Flag.withMetavar("WHEN"),
      Flag.withDescription(
        "Expiry as an ISO-8601 UTC date or a duration in days (e.g. 30d). Required unless you pass --never",
      ),
      Flag.mapEffect(expiryOf),
      Flag.optional,
    ),
    never: Flag.Boolean("never").pipe(
      Flag.withDescription("Keep the token valid until revoked"),
      Flag.withDefault(false),
    ),
    store: Flag.Boolean("store").pipe(
      Flag.withDescription("Save the new token as the local CLI credential"),
      Flag.withDefault(false),
    ),
  },
  ({ name, grants, asMe, expiresAt, never, store }) =>
    Effect.gen(function* () {
      if (asMe && grants.length > 0) return yield* usage("choose either --as-me or --grant");
      if (!asMe && grants.length === 0) {
        return yield* usage("say what the token may do: --grant (repeatable), or --as-me");
      }
      if (never && Option.isSome(expiresAt))
        return yield* usage("choose either --never or --expires-at");
      if (!never && Option.isNone(expiresAt)) {
        return yield* usage(
          "say when the token stops working: --expires-at 2027-06-30T00:00:00Z or --expires-at 30d, or --never",
        );
      }
      const now = yield* DateTime.now;
      const expiry = Option.isSome(expiresAt) ? expiresAt.value(now) : null;
      const connection = yield* Credentials.resolve;
      const created = yield* Calls.send((api) =>
        api.access.mintToken({
          payload: { name, grants, expiresAt: expiry, ...(asMe ? { followsOwner: true } : {}) },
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
  Command.withDescription(
    "Mint an agent token. Choose --grant or --as-me and set an expiry. Copy the secret now as it is shown only once.",
  ),
);

const tokensList = Command.make("list", {}, () =>
  Calls.read((api) => api.access.listTokens(), showTokens),
).pipe(Command.withDescription("List your agent tokens and their grants"));

const tokensShow = Command.make("show", { token: tokenId }, ({ token }) =>
  Effect.gen(function* () {
    const api = yield* Client.connect;
    const { tokens } = yield* Calls.call(api.access.listTokens());
    const found = Arr.findFirst(tokens, (candidate) => candidate.id === token);
    if (Option.isNone(found)) return yield* usage(`no token ${token} among your tokens`);
    yield* showToken(found.value);
  }),
).pipe(Command.withDescription("Show one token's grants"));

const tokensUpdate = Command.make(
  "update",
  {
    token: tokenId,
    name: Args.name("New token label").pipe(Flag.optional),
    grants: grantsFlag(0, "Replace every grant with these"),
  },
  ({ token, name, grants }) =>
    Effect.gen(function* () {
      if (Option.isNone(name) && grants.length === 0) {
        return yield* usage("pass --name, --grant, or both");
      }
      const updated = yield* Calls.send((api) =>
        api.access.updateToken({
          params: { tokenId: token },
          payload: { ...Args.some("name", name), ...(grants.length === 0 ? {} : { grants }) },
        }),
      );
      yield* showToken(updated);
    }),
).pipe(
  Command.withDescription(
    "Rename a live token, or replace all its grants; only those you add must be within your permissions",
  ),
);

const tokensRevoke = Command.make("revoke", { token: tokenId }, ({ token }) =>
  Calls.send((api) => api.access.revokeToken({ params: { tokenId: token } })).pipe(
    Effect.andThen(Render.done(`revoked ${token}`, { tokenId: token })),
  ),
).pipe(Command.withDescription("Revoke an agent token and any tokens it minted"));

/** Whitespace runs count as one character, as `TokenExtension.cleanReason` folds them. */
const reasonLength = (text: string) => Array.from(text.replace(/\s+/gu, " ").trim()).length;

const reasonOf = (given: Option.Option<string>) => {
  if (Option.isNone(given)) return Effect.succeed(null);
  if (reasonLength(given.value) > TokenExtension.MAX_REASON_LENGTH) {
    return usage(
      `--reason is ${reasonLength(given.value)} characters long: keep it to ${TokenExtension.MAX_REASON_LENGTH}`,
    );
  }
  const cleaned = TokenExtension.cleanReason(given.value);
  return cleaned === null
    ? usage(`invalid --reason "${given.value}": nothing printable in it`)
    : Effect.succeed(cleaned);
};

const additionsOf = (given: ReadonlyArray<string>) =>
  Effect.forEach(
    given,
    (text) => {
      const addition = TokenExtension.parseAddition(text);
      return addition === undefined
        ? usage(
            `invalid --add "${text}": ${TokenExtension.misplaced(text) ?? `expected ${ADDITION} (${ADDITION_HELP})`}`,
          )
        : Effect.succeed(addition);
    },
    { concurrency: 1 },
  );

/** The token named, or the one the CLI is signed in with. */
const extendedToken = Effect.fn("Tokens.extendedToken")(function* (
  connection: Credentials.Connection,
  given: Option.Option<Ids.TokenId>,
) {
  if (Option.isSome(given)) return given.value;
  const api = yield* Client.make(connection);
  const me = yield* Calls.call(api.auth.me());
  if (me.tokenId === null) {
    return yield* usage("signed in as a person, not a token: name the token to extend (tok_...)");
  }
  return me.tokenId;
});

const tokensExtendUrl = Command.make(
  "extend-url",
  {
    token: Argument.String("token").pipe(
      Argument.withDescription("Token ID (tok_...); left out, the token the CLI signs in with"),
      Argument.mapEffect(Args.parse(Ids.TokenId)),
      Argument.optional,
    ),
    add: Flag.String("add").pipe(
      Flag.withMetavar(ADDITION),
      Flag.withDescription(`A permission to ask for: ${ADDITION_HELP} (repeatable)`),
      Flag.atLeast(1),
    ),
    reason: Flag.String("reason").pipe(
      Flag.withMetavar("TEXT"),
      Flag.withDescription(
        `Why it is needed, shown to the token's owner (one line, at most ${TokenExtension.MAX_REASON_LENGTH} characters)`,
      ),
      Flag.optional,
    ),
  },
  ({ token, add, reason }) =>
    Effect.gen(function* () {
      const additions = yield* additionsOf(add);
      const why = yield* reasonOf(reason);
      const connection = yield* Credentials.resolve;
      const tokenId = yield* extendedToken(connection, token);
      const url = TokenExtension.build(
        { tokenId, add: additions, reason: why },
        connection.server.origin,
      );
      if (url === undefined) {
        return yield* usage(
          `ask for at most ${TokenExtension.MAX_ADDITIONS} permissions at once (${additions.length} given)`,
        );
      }
      if (yield* Settings.Json) return yield* Render.json({ url });
      yield* Render.out(url);
    }),
).pipe(
  Command.withDescription(
    "Print the link a token's owner opens to add permissions to it; nothing is granted until they confirm",
  ),
);

export const token = Command.make("token").pipe(
  Command.withDescription("Manage agent tokens and request additional permissions"),
  Command.withSubcommands([
    tokensList,
    tokensShow,
    tokensMint,
    tokensUpdate,
    tokensRevoke,
    tokensExtendUrl,
  ]),
);
