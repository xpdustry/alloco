import { Access, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as AuthenticatorModule from "./Authenticator.ts";
import { Authenticator } from "./Authenticator.ts";
import { Authorizer } from "./Authorizer.ts";
import { Memberships } from "./Memberships.ts";
import { Organisations } from "./Organisations.ts";
import { People } from "./People.ts";
import type { Principal } from "./PrincipalLoader.ts";
import * as TestAccess from "./TestAccess.ts";
import { Tokens } from "./Tokens.ts";

const { answers, publishes, refusal, refuses } = TestAccess;
const { PASSWORD } = TestAccess;

layer(TestStore.platform, { buildPerTest: true })("access/Authenticator", (it) => {
  it.effect("spends the bootstrap code once, on the node admin and the first organisation", () =>
    TestAccess.bare(() =>
      Effect.gen(function* () {
        const authenticator = yield* Authenticator;
        const organisations = yield* Organisations;
        const replaced = yield* authenticator.createBootstrapToken;
        const token = yield* authenticator.createBootstrapToken;
        const input = { ...TestAccess.ADMIN, budget: Access.UNLIMITED_BUDGET };
        yield* refuses(
          "InvalidBootstrapToken",
          authenticator.bootstrap({ ...input, token: replaced }),
          authenticator.bootstrap({ ...input, token: Redacted.make("boot.guess") }),
        );
        yield* answers(TestAccess.select`SELECT id FROM person`, []);
        const stored = yield* TestAccess.select`SELECT code_hash FROM bootstrap_token`;
        assert.notInclude(String(stored), Redacted.value(token), "only a digest is kept");

        const { organisationId } = yield* authenticator.bootstrap({ ...input, token });
        yield* answers(TestAccess.select`SELECT role_id, scope FROM membership ORDER BY scope`, [
          [Access.NODE_ADMIN_ROLE_ID, Access.NODE_SCOPE],
          [Access.OWNER_ROLE_ID, Access.orgScope(organisationId)],
        ]);
        const { principal } = yield* authenticator.login(input.username, PASSWORD);
        const { value } = yield* organisations.get(principal, organisationId);
        assert.deepStrictEqual(value.budget, Access.UNLIMITED_BUDGET);

        // A node with people is set up, whatever the row of its code says.
        yield* TestStore.write(
          WriteSql.use((sql) => sql`UPDATE bootstrap_token SET used_at = NULL`),
        );
        yield* refuses(
          "BootstrapAlreadyCompleted",
          authenticator.bootstrap({ ...input, username: "intruder", token }),
        );
        yield* refuses("BootstrapAlreadyCompleted", authenticator.createBootstrapToken);
      }),
    ),
  );

  it.effect("signs in with a password, and out by logout, revocation or expiry", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authenticator = yield* Authenticator;
        const { lena } = yield* TestAccess.community(world);
        const login = authenticator.login("piper", PASSWORD);
        yield* refuses(
          "InvalidCredentials",
          authenticator.login("piper", Redacted.make("no")),
          authenticator.login("nobody", PASSWORD),
        );
        const first = yield* login;
        const second = yield* login;
        const before = yield* world.published;

        yield* answers(authenticator.authenticateCookie(first.secret), first.principal);
        yield* refuses(
          "Unauthenticated",
          authenticator.authenticateCookie(Redacted.make(`${first.principal.id}.forged`)),
          authenticator.authenticateBearer(first.secret),
        );
        const stored = yield* TestAccess.select`SELECT secret_hash FROM session`;
        assert.notInclude(String(stored), Redacted.value(first.secret));

        yield* refuses("NotFound", authenticator.revokeSession(lena, first.principal.id));
        yield* authenticator.revokeSession(second.principal, first.principal.id);
        yield* authenticator.logout(second.principal.id);
        yield* authenticator.logout(second.principal.id);
        yield* refuses(
          "Unauthenticated",
          authenticator.authenticateCookie(first.secret),
          authenticator.authenticateCookie(second.secret),
        );
        const after = yield* world.published;
        assert.deepStrictEqual(
          TestAccess.since(before, after),
          [`rights.changed:${first.principal.id}`, `rights.changed:${second.principal.id}`],
          "each session ends once, and says so",
        );

        const third = yield* login;
        yield* TestClock.adjust("29 days");
        yield* authenticator.authenticateCookie(third.secret);
        yield* TestClock.adjust("1 day");
        yield* refuses("Unauthenticated", authenticator.authenticateCookie(third.secret));
      }),
    ),
  );

  it.effect("opens no session for a password a reset replaced after it was verified", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const users = yield* People;
        const { lenaId } = yield* TestAccess.community(world);
        const reset = users.resetPassword(
          world.admin,
          lenaId,
          Redacted.make("changed in the test"),
        );
        const afterReset = Authorizer.of({
          ...authorizer,
          runSystem: (reason, action, targets, body) => {
            const run = authorizer.runSystem(reason, action, targets, body);
            return action === "session.login" ? Effect.andThen(Effect.orDie(reset), run) : run;
          },
        });
        const outcome = yield* refusal(
          Authenticator.use((authenticator) => authenticator.login("lena", PASSWORD)),
        ).pipe(
          Effect.provide(
            Layer.fresh(AuthenticatorModule.layer).pipe(
              Layer.provide(Layer.succeed(Authorizer, afterReset)),
            ),
          ),
        );
        assert.strictEqual(outcome, "InvalidCredentials");
      }),
    ),
  );

  it.effect("notes when a session or token was last used, at most once a minute", () =>
    TestAccess.world(({ admin }) =>
      Effect.gen(function* () {
        const authenticator = yield* Authenticator;
        const tokens = yield* Tokens;
        const session = yield* authenticator.login("piper", PASSWORD);
        const { secret, token } = yield* tokens.mint(admin, {
          name: "deployer",
          grants: [],
          followsOwner: true,
          expiresAt: null,
        });
        const start = yield* Clock.currentTimeMillis;
        // Uses are recorded in the background; a commit of our own waits behind them.
        const usedAfter = Effect.gen(function* () {
          yield* Effect.yieldNow;
          yield* TestStore.write(Effect.void);
          const [row = []] = yield* TestAccess.select`
            SELECT session.last_seen_at - ${start}, token.last_used_at - ${start}
            FROM session, token WHERE session.id = ${session.principal.id}`;
          return row;
        });
        const use = Effect.andThen(
          authenticator.authenticateCookie(session.secret),
          authenticator.authenticateBearer(Redacted.make(secret)),
        );

        yield* TestClock.adjust("60 seconds");
        yield* refuses(
          "Unauthenticated",
          authenticator.authenticateCookie(Redacted.make(`${session.principal.id}.forged`)),
          authenticator.authenticateBearer(Redacted.make(`alloco_${token.id}.forged`)),
        );
        yield* answers(usedAfter, [0, null], "a wrong secret is not a use");
        yield* use;
        yield* answers(usedAfter, [60_000, 60_000]);
        yield* TestClock.adjust("59 seconds");
        yield* use;
        yield* answers(usedAfter, [60_000, 60_000]);
        yield* TestClock.adjust("1 second");
        yield* use;
        yield* answers(usedAfter, [120_000, 120_000]);
      }),
    ),
  );

  it.effect("forgets where an expired session signed in from, on the next sign-in", () =>
    TestAccess.world(() =>
      Effect.gen(function* () {
        const authenticator = yield* Authenticator;
        const from = TestAccess.select`
          SELECT user_agent, ip FROM session WHERE user_agent IS NOT NULL ORDER BY created_at`;
        yield* authenticator.login("piper", PASSWORD, { userAgent: "Old", ip: "198.51.100.23" });
        yield* TestClock.adjust("31 days");
        yield* answers(from, [["Old", "198.51.100.23"]]);
        yield* authenticator.login("piper", PASSWORD, { userAgent: "New" });
        yield* answers(from, [["New", null]]);
      }),
    ),
  );

  it.effect("mints tokens under their owner's ceiling, for a person only, and revokes them", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const authenticator = yield* Authenticator;
        const { lena, onGames, onOrg, onPaper, rook } = yield* TestAccess.community(world);
        const now = yield* Clock.currentTimeMillis;
        const inAnHour = DateTime.makeUnsafe(now + 60 * 60 * 1000);
        const operator = { scope: onGames, roleId: Access.OPERATOR_ROLE_ID };
        const mint = (
          by: Principal,
          grant: Access.TokenGrant,
          expiresAt: DateTime.Utc | null = null,
        ) => tokens.mint(by, { name: "deployer", grants: [grant], expiresAt });

        const { secret, token } = yield* mint(lena, operator, inAnHour);
        assert.match(secret, new RegExp(`^alloco_tok_${Ids.SUFFIX_PATTERN}\\.[\\w-]{43}$`, "u"));
        const bearer = authenticator.authenticateBearer(Redacted.make(secret));
        const agent = yield* bearer;
        assert.deepStrictEqual(agent, { kind: "token", id: token.id });
        yield* refuses(
          "Unauthenticated",
          authenticator.authenticateCookie(Redacted.make(secret)),
          ...[`${token.id}.forged`, secret.replace("alloco_", ""), `alloco_${secret}`].map(
            (wrong) => authenticator.authenticateBearer(Redacted.make(wrong)),
          ),
        );
        const stored = yield* TestAccess.select`SELECT secret_hash FROM token`;
        assert.notInclude(String(stored), secret);

        const nowhere = Ids.RoleId.make(`rol_${TestAccess.NOWHERE}`);
        yield* refuses(
          "GrantCeilingExceeded",
          mint(lena, { scope: onOrg, roleId: Access.VIEWER_ROLE_ID }),
          mint(lena, { scope: Access.NODE_SCOPE, permission: "power.control" }),
        );
        yield* refuses(
          "NotFound",
          mint(rook, operator),
          mint(lena, { scope: onPaper, roleId: nowhere }),
        );
        yield* refuses("Invalid", mint(lena, operator, DateTime.makeUnsafe(now)));
        yield* refuses("Forbidden", mint(agent, operator));
        yield* refuses("Forbidden", tokens.list(agent));

        const child = yield* mint(lena, { scope: onPaper, permission: "console.read" });
        yield* refuses("NotFound", tokens.revoke(rook, child.token.id));
        const [, events] = yield* publishes(world, tokens.revoke(lena, child.token.id));
        assert.deepStrictEqual(events, [`rights.changed:${child.token.id}`, "history.appended"]);
        yield* refuses("NotFound", tokens.revoke(lena, child.token.id));
        yield* refuses(
          "Unauthenticated",
          authenticator.authenticateBearer(Redacted.make(child.secret)),
        );
        yield* TestClock.adjust("1 hour");
        yield* refuses("Unauthenticated", bearer);
      }),
    ),
  );

  it.effect("edits a token for its owner only, who must hold what the edit adds", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const memberships = yield* Memberships;
        const tokens = yield* Tokens;
        const { lena, lenaId, onGames, onLobby, onPaper, onWeb, rook } =
          yield* TestAccess.community(world);
        const { admin } = world;
        const [OWNER, OPERATOR, VIEWER] = [
          Access.OWNER_ROLE_ID,
          Access.OPERATOR_ROLE_ID,
          Access.VIEWER_ROLE_ID,
        ];
        const once = yield* memberships.grant(admin, { person: lenaId, scope: onWeb, role: OWNER });
        const stale: Access.TokenGrant = { scope: onWeb, roleId: OPERATOR };
        const gone: Access.TokenGrant = { scope: onLobby, permission: "network.manage" };
        const { token } = yield* tokens.mint(lena, {
          name: "agent",
          grants: [stale, gone, gone],
          expiresAt: null,
        });
        assert.sameDeepMembers([...token.grants], [stale, gone], "each grant once");
        yield* memberships.update(admin, once.id, { role: VIEWER });

        /** What saving an edit answers, which a check must have said too. */
        const edit = Effect.fn("edit")(function* (input: Access.TokenUpdate, by: Principal = lena) {
          const { decisions } = yield* authorizer.evaluate(by, [
            {
              action: "token.update",
              targets: { resource: token.id, ...(input.grants && { grants: input.grants }) },
            },
          ]);
          const saved = yield* tokens.update(by, token.id, input).pipe(
            Effect.map(({ grants }) => grants),
            Effect.catch((error) => Effect.succeed(error._tag)),
          );
          assert.strictEqual(decisions[0]?.status, typeof saved === "string" ? "deny" : "allow");
          return saved;
        });

        yield* answers(
          edit({ grants: [{ scope: onWeb, roleId: Access.HOST_ROLE_ID }] }),
          "GrantCeilingExceeded",
          "another role in place of one kept is a grant of its own",
        );
        yield* memberships.remove(admin, once.id);
        yield* TestStore.write(
          WriteSql.use((sql) => sql`UPDATE unit SET deleted_at = 1 WHERE name = 'lobby'`),
        );
        yield* answers(edit({ name: "deployer" }), token.grants);
        const added: Access.TokenGrant = { scope: onGames, permission: "network.manage" };
        const [widened, events] = yield* publishes(world, edit({ grants: [stale, gone, added] }));
        assert.sameDeepMembers(Array.from<unknown>(widened), [stale, gone, added]);
        assert.deepStrictEqual(events, [`rights.changed:${token.id}`, "history.appended"]);
        const { decisions } = yield* authorizer.evaluate({ kind: "token", id: token.id }, [
          { action: "network.read", targets: { scope: onWeb } },
          { action: "network.read", targets: { scope: onPaper } },
        ]);
        assert.deepStrictEqual(
          decisions.map(({ status }) => status),
          ["deny", "allow"],
          "a kept grant gives nothing its owner lost",
        );
        yield* answers(edit({ grants: [added] }), [added]);
        yield* answers(edit({ grants: [added, stale] }), "NotFound", "giving it back is adding it");

        // Nobody else learns what the token holds, whatever grants they guess.
        for (const stranger of [admin, rook]) {
          for (const input of [{ name: "x" }, { grants: [] }, { grants: [added] }]) {
            yield* answers(edit(input, stranger), "NotFound");
          }
        }
        yield* refuses(
          "Forbidden",
          tokens.update({ kind: "token", id: token.id }, token.id, { name: "self" }),
        );
        yield* tokens.revoke(lena, token.id);
        yield* answers(edit({ name: "revived" }), "NotFound");
      }),
    ),
  );

  it.effect("keeps a token that follows its owner without grants of its own", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const mint = { name: "me", grants: [], expiresAt: null, followsOwner: true };
        const { token } = yield* tokens.mint(admin, mint);
        const grant = { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID };
        yield* refuses("Invalid", tokens.update(admin, token.id, { grants: [grant] }));
        const { followsOwner, name } = yield* tokens.update(admin, token.id, { name: "still me" });
        assert.deepStrictEqual([followsOwner, name], [true, "still me"]);
      }),
    ),
  );

  it.effect("ends the tokens of an account it disables for good, and those a token minted", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authenticator = yield* Authenticator;
        const people = yield* People;
        const tokens = yield* Tokens;
        const { lena, lenaId } = yield* TestAccess.community(world);
        const mint = { name: "agent", grants: [], expiresAt: null };
        const signsIn = (secret: string) => authenticator.authenticateBearer(Redacted.make(secret));
        const parent = yield* tokens.mint(lena, mint);
        const child = yield* tokens.mint(lena, mint);
        const kept = yield* tokens.mint(lena, mint);
        yield* TestStore.write(
          WriteSql.use(
            (sql) =>
              sql`UPDATE token SET parent_token_id = ${parent.token.id} WHERE id = ${child.token.id}`,
          ),
        );
        yield* tokens.revoke(lena, parent.token.id);
        yield* refuses("Unauthenticated", signsIn(parent.secret), signsIn(child.secret));
        yield* signsIn(kept.secret);
        yield* people.update(world.admin, lenaId, { disabled: true });
        yield* people.update(world.admin, lenaId, { disabled: false });
        yield* refuses("Unauthenticated", signsIn(kept.secret));
      }),
    ),
  );

  it.effect("revokes a token that has expired, and edits it no more", () =>
    TestAccess.world(({ admin }) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const now = yield* Clock.currentTimeMillis;
        const { token } = yield* tokens.mint(admin, {
          name: "brief",
          grants: [],
          expiresAt: DateTime.makeUnsafe(now + 60 * 1000),
        });
        yield* TestClock.adjust("2 minutes");
        yield* refuses("NotFound", tokens.update(admin, token.id, { name: "revived" }));
        yield* tokens.revoke(admin, token.id);
      }),
    ),
  );
});
