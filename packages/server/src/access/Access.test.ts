import { Access, Ids } from "@alloco/contract";
import { Permissions } from "@alloco/contract/pure";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import { CommitCoordinator } from "#store/Commit.ts";
import { KeyRing } from "#store/KeyRing.ts";
import * as TestStore from "#store/TestStore.ts";

import * as AuthenticatorModule from "./Authenticator.ts";
import { Authenticator } from "./Authenticator.ts";
import { Authorizer } from "./Authorizer.ts";
import * as Credentials from "./Credentials.ts";
import { Memberships } from "./Memberships.ts";
import { Organisations } from "./Organisations.ts";
import type { Principal } from "./PrincipalLoader.ts";
import { Roles } from "./Roles.ts";
import { Shares } from "./Shares.ts";
import * as TestAccess from "./TestAccess.ts";
import { Tokens } from "./Tokens.ts";
import { Users } from "./Users.ts";

const { refusal } = TestAccess;

const [OWNER, OPERATOR, VIEWER] = [
  Access.OWNER_ROLE_ID,
  Access.OPERATOR_ROLE_ID,
  Access.VIEWER_ROLE_ID,
];

type Held = ReadonlyArray<Access.Permission>;

/** What the built-in role `id` holds. */
const builtInHeld = (id: Ids.RoleId): Held =>
  Access.BUILT_IN_ROLES.find((role) => role.id === id)?.permissions ?? [];

const OPERATOR_HELD: Held = builtInHeld(Access.OPERATOR_ROLE_ID);

/** May invite and edit roles everywhere in the organisation, but holds little else to hand out. */
const MANAGER_HELD: Held = [...OPERATOR_HELD, "members.manage", "roles.manage", "shares.manage"];

/** Every permission of servers, settings and volumes. */
const SETTINGS_ALL: Held = [
  "volumes.manage",
  "settings.write",
  "secrets.manage",
  "org.manage",
  "servers.create",
  "servers.custom",
  "servers.delete",
  "projects.manage",
];

const adminId = Effect.map(
  TestAccess.select`SELECT id FROM person WHERE username = ${TestAccess.ADMIN.username}`,
  (rows) => Ids.PersonId.make(String(rows[0]?.[0])),
);

const names = <A extends { readonly name: string }>(rows: ReadonlyArray<A>) =>
  Arr.map(rows, (row) => row.name);

/**
 * xpdustry with two projects and three servers, and beta beside it. Lena owns the games project,
 * Mia manages xpdustry's access, Rook owns beta.
 */
const isBudget = Schema.is(Access.Budget);

const scene = Effect.fn("scene")(function* ({ admin, org }: TestAccess.World) {
  const organisations = yield* Organisations;
  const roles = yield* Roles;
  const games = yield* TestAccess.project(org, "games");
  const web = yield* TestAccess.project(org, "web");
  const paper = yield* TestAccess.unit(games, "paper");
  const lobby = yield* TestAccess.unit(games, "lobby");
  const site = yield* TestAccess.unit(web, "site");
  const beta = yield* organisations.create(admin, { name: "beta", budget: TestAccess.BUDGET });
  const manager = yield* roles.create(admin, org, { name: "Manager", permissions: MANAGER_HELD });
  const lena = yield* TestAccess.join(admin, "lena", Access.projectScope(games), OWNER);
  const mia = yield* TestAccess.join(admin, "mia", Access.orgScope(org), manager.id);
  const rook = yield* TestAccess.join(admin, "rook", Access.orgScope(beta.id), OWNER);
  return {
    games,
    web,
    paper,
    lobby,
    site,
    beta: beta.id,
    manager: manager.id,
    lena: lena.principal,
    lenaId: lena.person.id,
    mia: mia.principal,
    miaId: mia.person.id,
    rook: rook.principal,
    rookId: rook.person.id,
  };
});

layer(TestStore.platform, { buildPerTest: true })("access", (it) => {
  it.effect("opens no session for a password a reset replaced after it was verified", () =>
    TestAccess.world(() =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const authenticator = yield* Authenticator;
        const afterReset = Authorizer.of({
          ...authorizer,
          runSystem: (reason, action, targets, body) => {
            const run = authorizer.runSystem(reason, action, targets, body);
            return action === "session.login"
              ? Effect.andThen(
                  Effect.orDie(
                    authenticator.resetAdminPassword({
                      username: TestAccess.ADMIN.username,
                      newPassword: Redacted.make("changed in the test"),
                    }),
                  ),
                  run,
                )
              : run;
          },
        });
        const outcome = yield* Authenticator.use((auth) =>
          Effect.result(auth.login(TestAccess.ADMIN.username, TestAccess.ADMIN.password)),
        ).pipe(
          Effect.provide(
            Layer.fresh(AuthenticatorModule.layer).pipe(
              Layer.provide(Layer.succeed(Authorizer, afterReset)),
            ),
          ),
        );
        assert.strictEqual(
          outcome._tag === "Failure" ? outcome.failure._tag : "Signed in",
          "InvalidCredentials",
        );
      }),
    ),
  );

  it.effect("bootstraps a first organisation whose budget is unlimited on every axis", () =>
    TestAccess.bare(() =>
      Effect.gen(function* () {
        const authenticator = yield* Authenticator;
        const organisations = yield* Organisations;
        const token = yield* authenticator.createBootstrapToken;
        const done = yield* authenticator.bootstrap({
          ...TestAccess.ADMIN,
          budget: Access.UNLIMITED_BUDGET,
          token,
        });
        const session = yield* authenticator.login("piper", TestAccess.PASSWORD);
        const { value: all } = yield* organisations.list(session.principal);
        assert.deepStrictEqual(
          Arr.map(all, (org) => [org.id, org.budget]),
          [[done.organisationId, Access.UNLIMITED_BUDGET]],
        );
        const stored = yield* TestAccess.select`
          SELECT budget_cpu_millis, budget_memory_bytes, budget_disk_bytes FROM organisation`;
        assert.deepStrictEqual(stored, [[null, null, null]]);
      }),
    ),
  );

  it.effect("spends the bootstrap code once, on the node admin and the first organisation", () =>
    TestAccess.bare(() =>
      Effect.gen(function* () {
        const authenticator = yield* Authenticator;
        const organisations = yield* Organisations;
        const memberships = yield* Memberships;
        const replaced = yield* authenticator.createBootstrapToken;
        const token = yield* authenticator.createBootstrapToken;

        const stale = yield* refusal(
          authenticator.bootstrap({ ...TestAccess.ADMIN, token: replaced }),
        );
        const wrong = yield* refusal(
          authenticator.bootstrap({ ...TestAccess.ADMIN, token: Redacted.make("boot.guess") }),
        );
        const nobody = yield* TestAccess.select`SELECT count(*) FROM person`;
        const done = yield* authenticator.bootstrap({ ...TestAccess.ADMIN, token });
        const again = yield* refusal(
          authenticator.bootstrap({ ...TestAccess.ADMIN, username: "intruder", token }),
        );
        const reissued = yield* refusal(authenticator.createBootstrapToken);
        const stored =
          yield* TestAccess.select`SELECT code_hash, used_at IS NOT NULL FROM bootstrap_token`;

        const session = yield* authenticator.login("piper", TestAccess.PASSWORD);
        const { value: all } = yield* organisations.list(session.principal);
        const {
          value: { memberships: members },
        } = yield* memberships.list(session.principal, Access.orgScope(done.organisationId));
        const {
          value: { memberships: onNode },
        } = yield* memberships.list(session.principal, Access.NODE_SCOPE);
        const held = yield* TestAccess.select`SELECT role_id, scope FROM membership ORDER BY scope`;

        assert.deepStrictEqual([stale, wrong], ["InvalidBootstrapToken", "InvalidBootstrapToken"]);
        assert.deepStrictEqual(nobody, [[0]], "a wrong code created nothing");
        assert.strictEqual(done.person.username, "piper");
        assert.deepStrictEqual(
          held,
          [
            [Access.NODE_ADMIN_ROLE_ID, Access.NODE_SCOPE],
            [OWNER, Access.orgScope(done.organisationId)],
          ],
          "a Node Admin on the node, and Owner of the first organisation",
        );
        assert.deepStrictEqual(
          [again, reissued],
          ["BootstrapAlreadyCompleted", "BootstrapAlreadyCompleted"],
        );
        assert.notInclude(String(stored[0]?.[0]), Redacted.value(token), "only a digest is kept");
        assert.strictEqual(stored[0]?.[1], 1);
        assert.deepStrictEqual(
          Arr.map(all, ({ budget, id, name, portRanges, revision }) => ({
            budget,
            id,
            name,
            portRanges,
            revision,
          })),
          [
            {
              budget: TestAccess.BUDGET,
              id: done.organisationId,
              name: "xpdustry",
              portRanges: [],
              revision: 1,
            },
          ],
        );
        assert.deepStrictEqual(
          Arr.map(members, ({ person, roleId, scope }) => [person.id, roleId, scope]),
          [[done.person.id, OWNER, Access.orgScope(done.organisationId)]],
          "the organisation lists its own members, not the node's",
        );
        assert.deepStrictEqual(
          Arr.map(onNode, ({ person, roleId, scope }) => [person.id, roleId, scope]),
          [
            [done.person.id, Access.NODE_ADMIN_ROLE_ID, Access.NODE_SCOPE],
            [done.person.id, OWNER, Access.orgScope(done.organisationId)],
          ],
          "the node lists every membership on it",
        );
      }),
    ),
  );

  it.effect("signs in with a password, and out by logout, revocation or expiry", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authenticator = yield* Authenticator;
        const { lena } = yield* scene(world);
        const before = yield* world.published;
        const wrongPassword = yield* refusal(authenticator.login("piper", Redacted.make("no")));
        const unknown = yield* refusal(authenticator.login("nobody", TestAccess.PASSWORD));
        const first = yield* authenticator.login("piper", TestAccess.PASSWORD);
        const second = yield* authenticator.login("piper", TestAccess.PASSWORD);
        const afterLogins = yield* world.published;

        const cookie = yield* authenticator.authenticateCookie(first.secret);
        const tampered = yield* refusal(
          authenticator.authenticateCookie(Redacted.make(`${first.principal.id}.forged`)),
        );
        const asBearer = yield* refusal(authenticator.authenticateBearer(first.secret));
        const stored =
          yield* TestAccess.select`SELECT secret_hash FROM session WHERE id = ${first.principal.id}`;

        const stranger = yield* refusal(authenticator.revokeSession(lena, first.principal.id));
        yield* authenticator.revokeSession(second.principal, first.principal.id);
        const revoked = yield* refusal(authenticator.authenticateCookie(first.secret));
        yield* authenticator.logout(second.principal.id);
        yield* authenticator.logout(second.principal.id);
        const loggedOut = yield* refusal(authenticator.authenticateCookie(second.secret));
        const afterLogouts = yield* world.published;

        const third = yield* authenticator.login("piper", TestAccess.PASSWORD);
        const signedInAt = yield* Clock.currentTimeMillis;
        yield* TestClock.adjust("29 days");
        const stillIn = yield* authenticator.authenticateCookie(third.secret);
        yield* TestClock.adjust("1 day");
        const expired = yield* refusal(authenticator.authenticateCookie(third.secret));

        assert.deepStrictEqual(
          [wrongPassword, unknown],
          ["InvalidCredentials", "InvalidCredentials"],
        );
        assert.match(
          Redacted.value(first.secret),
          new RegExp(`^ses_${Ids.SUFFIX_PATTERN}\\.[\\w-]{43}$`, "u"),
        );
        assert.deepStrictEqual(cookie, first.principal);
        assert.deepStrictEqual([tampered, asBearer], ["Unauthenticated", "Unauthenticated"]);
        assert.notInclude(String(stored[0]?.[0]), Redacted.value(first.secret));
        assert.deepStrictEqual(
          TestAccess.since(before, afterLogins),
          [],
          "signing in changes nobody's rights",
        );
        assert.strictEqual(stranger, "NotFound", "nobody ends another person's session");
        assert.deepStrictEqual([revoked, loggedOut], ["Unauthenticated", "Unauthenticated"]);
        assert.deepStrictEqual(
          TestAccess.since(afterLogins, afterLogouts),
          [`rights.changed:${first.principal.id}`, `rights.changed:${second.principal.id}`],
          "each session ends once, and says so",
        );
        assert.deepStrictEqual(stillIn, third.principal);
        assert.strictEqual(
          DateTime.toEpochMillis(third.expiresAt) - signedInAt,
          30 * 24 * 60 * 60 * 1000,
        );
        assert.strictEqual(expired, "Unauthenticated");
      }),
    ),
  );

  it.effect("notes when a session or token was last used, at most once a minute", () =>
    TestAccess.world(({ admin }) =>
      Effect.gen(function* () {
        const authenticator = yield* Authenticator;
        const tokens = yield* Tokens;
        const session = yield* authenticator.login("piper", TestAccess.PASSWORD);
        const { secret, token } = yield* tokens.mint(admin, {
          name: "deployer",
          grants: [],
          followsOwner: true,
          expiresAt: null,
        });
        const start = yield* Clock.currentTimeMillis;
        // Uses are recorded in the background; a commit of our own waits behind them.
        const settled = Effect.gen(function* () {
          yield* Effect.yieldNow;
          yield* TestStore.write(Effect.void);
          const sessions = (yield* authenticator.listSessions(admin)).value;
          const seen = sessions.find(({ id }) => id === session.principal.id)?.lastSeenAt;
          const used = (yield* tokens.list(admin)).value[0]?.lastUsedAt;
          return [seen, used].map((at) =>
            at === undefined || at === null ? null : DateTime.toEpochMillis(at) - start,
          );
        });
        const use = Effect.andThen(
          authenticator.authenticateCookie(session.secret),
          authenticator.authenticateBearer(Redacted.make(secret)),
        );

        yield* TestClock.adjust("10 seconds");
        yield* refusal(
          authenticator.authenticateCookie(Redacted.make(`${session.principal.id}.forged`)),
        );
        yield* refusal(
          authenticator.authenticateBearer(
            Redacted.make(`${Credentials.TOKEN_PREFIX}${token.id}.forged`),
          ),
        );
        const forged = yield* settled;
        yield* use;
        const first = yield* settled;
        yield* TestClock.adjust("59 seconds");
        yield* use;
        const withinTheMinute = yield* settled;
        yield* TestClock.adjust("1 second");
        yield* use;
        const aMinuteOn = yield* settled;

        assert.deepStrictEqual(forged, [0, null], "a wrong secret is not a use");
        assert.deepStrictEqual(first, [10_000, 10_000]);
        assert.deepStrictEqual(withinTheMinute, [10_000, 10_000]);
        assert.deepStrictEqual(aMinuteOn, [70_000, 70_000]);
      }),
    ),
  );

  it.effect("forgets where an expired session signed in from, on the next sign-in", () =>
    TestAccess.world(() =>
      Effect.gen(function* () {
        const authenticator = yield* Authenticator;
        const from = (id: string) =>
          TestAccess.select`SELECT user_agent, ip FROM session WHERE id = ${id}`;
        const old = yield* authenticator.login("piper", TestAccess.PASSWORD, {
          userAgent: "Old",
          ip: "198.51.100.23",
        });
        yield* TestClock.adjust("31 days");
        const expired = yield* from(old.principal.id);
        const fresh = yield* authenticator.login("piper", TestAccess.PASSWORD, {
          userAgent: "New",
        });

        const scrubbed = yield* from(old.principal.id);
        const kept = yield* from(fresh.principal.id);

        assert.deepStrictEqual(expired, [["Old", "198.51.100.23"]], "nothing sweeps on a timer");
        assert.deepStrictEqual(scrubbed, [[null, null]]);
        assert.deepStrictEqual(kept, [["New", null]]);
      }),
    ),
  );

  it.effect(
    "resets anyone's password on the node, making them a Node Admin, signed out everywhere",
    () =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const authenticator = yield* Authenticator;
          const users = yield* Users;
          const { lenaId } = yield* scene(world);
          const old = yield* authenticator.login("lena", TestAccess.PASSWORD);
          yield* users.update(world.admin, lenaId, { disabled: true });
          const newPassword = Redacted.make("a new passphrase entirely");
          const nobody = yield* refusal(
            authenticator.resetAdminPassword({ username: "nobody", newPassword }),
          );
          const before = yield* world.published;
          yield* authenticator.resetAdminPassword({ username: "lena", newPassword });
          const after = yield* world.published;

          const signedOut = yield* refusal(authenticator.authenticateCookie(old.secret));
          const oldPassword = yield* refusal(authenticator.login("lena", TestAccess.PASSWORD));
          const session = yield* authenticator.login("lena", newPassword);
          const { value: lena } = yield* users.get(world.admin, lenaId);
          const updated = yield* Effect.flatMap(Authorizer, (authorizer) =>
            authorizer.run(session.principal, "system.update", {}, () =>
              Effect.succeed({ result: "updated" }),
            ),
          );

          assert.strictEqual(nobody, "NotFound");
          assert.deepStrictEqual(
            [signedOut, oldPassword],
            ["Unauthenticated", "InvalidCredentials"],
          );
          assert.deepStrictEqual(TestAccess.since(before, after), [`rights.changed:${lenaId}`]);
          assert.deepStrictEqual(
            [lena.disabled, lena.nodeMembership?.roleId],
            [false, Access.NODE_ADMIN_ROLE_ID],
            "re-enabled, and a Node Admin",
          );
          assert.strictEqual(updated, "updated");
        }),
      ),
  );

  it.effect(
    "sets budgets only at the revision asked, and a deleted organisation keeps nothing",
    () =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const organisations = yield* Organisations;
          const memberships = yield* Memberships;
          const shares = yield* Shares;
          const { paper } = yield* scene(world);
          const { admin } = world;
          const doomed = yield* organisations.create(admin, {
            name: "doomed",
            budget: TestAccess.BUDGET,
          });
          const stale = yield* refusal(
            organisations.setBudget(admin, doomed.id, {
              ...TestAccess.BUDGET,
              revision: doomed.revision + 1,
            }),
          );
          const fresh = yield* organisations.setBudget(admin, doomed.id, {
            ...TestAccess.BUDGET,
            revision: doomed.revision,
          });
          const overflowing = { ...TestAccess.BUDGET, memoryMiB: Number.MAX_SAFE_INTEGER };

          const invite = yield* memberships.createInvite(admin, {
            scope: Access.orgScope(doomed.id),
            role: Access.VIEWER_ROLE_ID,
          });
          const share = yield* shares.create(admin, {
            scope: Access.unitScope(paper),
            receivingOrgId: doomed.id,
          });
          yield* organisations.delete(admin, doomed.id);
          const left = yield* TestAccess.select`
            SELECT (SELECT withdrawn_at IS NOT NULL FROM invite WHERE id = ${invite.invite.id}),
              (SELECT revoked_at IS NOT NULL FROM share WHERE id = ${share.id})
          `;

          assert.strictEqual(stale, "Conflict");
          assert.strictEqual(fresh.revision, doomed.revision + 1);
          assert.isFalse(isBudget(overflowing), "MiB past a safe byte count");
          assert.deepStrictEqual(left, [[1, 1]], "its invites and shares end with it");
        }),
      ),
  );

  it.effect("counts pending invites as holding a role, and expired tokens as not", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const roles = yield* Roles;
        const memberships = yield* Memberships;
        const tokens = yield* Tokens;
        const { admin, org } = world;
        const offered = yield* roles.create(admin, org, {
          name: "Offered",
          permissions: OPERATOR_HELD,
        });
        const lapsed = yield* roles.create(admin, org, {
          name: "Lapsed",
          permissions: OPERATOR_HELD,
        });
        yield* memberships.createInvite(admin, { scope: Access.orgScope(org), role: offered.id });
        const now = yield* Clock.currentTimeMillis;
        yield* tokens.mint(admin, {
          name: "brief",
          grants: [{ scope: Access.orgScope(org), roleId: lapsed.id }],
          expiresAt: DateTime.makeUnsafe(now + 60 * 1000),
        });
        const { value: before } = yield* roles.list(admin, org);
        const held = (listed: ReadonlyArray<Access.Role>, id: Ids.RoleId) =>
          Arr.findFirst(listed, (role) => role.id === id).pipe(Option.map((role) => role.holders));
        assert.deepStrictEqual(
          [held(before, offered.id), held(before, lapsed.id)],
          [Option.some(1), Option.some(1)],
        );
        const stillOffered = yield* refusal(roles.delete(admin, org, offered.id));
        assert.strictEqual(stillOffered, "Conflict", "an invite still hands it out");

        yield* TestClock.adjust("2 minutes");
        const { value: after } = yield* roles.list(admin, org);
        assert.deepStrictEqual(held(after, lapsed.id), Option.some(0));
        yield* roles.delete(admin, org, lapsed.id);
      }),
    ),
  );

  it.effect("keeps organisations, budgets and port ranges to their rules", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const organisations = yield* Organisations;
        const { lena, mia, rook, beta } = yield* scene(world);
        const { admin, org } = world;

        const refusedToOwners = yield* Effect.all(
          [
            refusal(organisations.create(rook, { name: "mine", budget: TestAccess.BUDGET })),
            refusal(organisations.setBudget(rook, beta, { ...TestAccess.BUDGET, revision: 1 })),
            refusal(organisations.addPortRange(rook, beta, { fromPort: 1000, toPort: 1001 })),
            refusal(organisations.delete(rook, beta)),
          ],
          { concurrency: 1 },
        );
        const taken = yield* refusal(
          organisations.create(admin, { name: "beta", budget: TestAccess.BUDGET }),
        );

        const budget = { cpuMillis: 2000, memoryMiB: 4096, diskMiB: 20_480 };
        const budgeted = yield* TestAccess.setBudget(admin, beta, budget);
        const renamed = yield* organisations.update(rook, beta, {
          name: "r-team",
          revision: budgeted.revision,
        });
        const staleRename = yield* refusal(
          organisations.update(rook, beta, { name: "again", revision: budgeted.revision }),
        );
        const notTheirs = yield* refusal(
          organisations.update(mia, org, { name: "ours", revision: 1 }),
        );

        const range = yield* organisations.addPortRange(admin, org, {
          fromPort: 25_000,
          toPort: 25_099,
        });
        const adjacent = yield* organisations.addPortRange(admin, beta, {
          fromPort: 25_100,
          toPort: 25_199,
        });
        const refusedRanges = yield* Effect.forEach(
          [
            { fromPort: 25_050, toPort: 25_150 },
            { fromPort: 24_000, toPort: 25_000 },
            { fromPort: 1, toPort: 100 },
            { fromPort: 443, toPort: 443 },
            { fromPort: 4000, toPort: 4999 },
            { fromPort: 1, toPort: 65_535 },
            { fromPort: 300, toPort: 200 },
          ],
          (wanted) => Effect.flip(organisations.addPortRange(admin, beta, wanted)),
          { concurrency: 1 },
        );
        const wrongOrganisation = yield* refusal(
          organisations.releasePortRange(admin, beta, range.id),
        );
        yield* organisations.releasePortRange(admin, org, range.id);
        const reused = yield* organisations.addPortRange(admin, beta, {
          fromPort: 25_000,
          toPort: 25_099,
        });

        const { value: lenaSees } = yield* organisations.list(lena);
        const { value: adminSees } = yield* organisations.list(admin);
        const outsider = yield* refusal(organisations.get(lena, beta));
        const { value: read } = yield* organisations.get(rook, beta);

        const notEmpty = yield* Effect.flip(organisations.delete(admin, org));
        yield* organisations.delete(admin, beta);
        const gone = yield* refusal(organisations.get(admin, beta));
        const rookSees = yield* organisations.list(rook);
        const reborn = yield* organisations.create(admin, {
          name: "r-team",
          budget: TestAccess.BUDGET,
        });

        assert.deepStrictEqual(
          refusedToOwners,
          Arr.map(Arr.range(1, 4), () => "Forbidden"),
        );
        assert.strictEqual(taken, "Conflict");
        assert.deepStrictEqual([budgeted.budget, budgeted.revision], [budget, 2]);
        assert.deepStrictEqual([renamed.name, renamed.revision], ["r-team", 3]);
        assert.strictEqual(staleRename, "Conflict");
        assert.strictEqual(notTheirs, "Forbidden", "renaming takes org.manage");
        assert.deepStrictEqual(
          Arr.map(refusedRanges, (error) =>
            error._tag === "Conflict" ? error.detail : error._tag,
          ),
          [
            "Some ports are assigned to another organisation. Choose a different range.",
            "Some ports are assigned to another organisation. Choose a different range.",
            "Port 80 belongs to the node.",
            "Port 443 belongs to the node.",
            `Port ${TestAccess.ALLOCO_PORT} belongs to the node.`,
            `Ports 80, 443, ${TestAccess.ALLOCO_PORT} belong to the node.`,
            "The range ends before it starts.",
          ],
        );
        assert.strictEqual(wrongOrganisation, "NotFound");
        assert.deepStrictEqual(names(lenaSees), ["xpdustry"]);
        assert.deepStrictEqual(names(adminSees), ["r-team", "xpdustry"]);
        assert.strictEqual(outsider, "NotFound", "lena sees nothing in r-team");
        assert.deepStrictEqual(
          Arr.map(read.portRanges, ({ fromPort, id, toPort }) => [id, fromPort, toPort]),
          [
            [reused.id, 25_000, 25_099],
            [adjacent.id, 25_100, 25_199],
          ],
        );
        assert.deepStrictEqual(
          notEmpty._tag === "Conflict" ? notEmpty.detail : notEmpty._tag,
          "This organisation contains 2 projects. Delete them first.",
        );
        assert.strictEqual(gone, "NotFound");
        assert.deepStrictEqual(rookSees.value, [], "its members hold nothing any more");
        assert.notStrictEqual(reborn.id, beta, "a deleted organisation gives its name back");
      }),
    ),
  );

  it.effect("keeps built-in roles fixed and custom roles under their editors' ceilings", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const roles = yield* Roles;
        const memberships = yield* Memberships;
        const tokens = yield* Tokens;
        const { lobby, manager, mia, miaId, paper, beta } = yield* scene(world);
        const { admin, org } = world;

        const builtIn = yield* Effect.all(
          [
            refusal(
              roles.update(admin, org, OPERATOR, {
                name: "Operator",
                permissions: OPERATOR_HELD,
                revision: 1,
              }),
            ),
            refusal(roles.delete(admin, org, VIEWER)),
          ],
          { concurrency: 1 },
        );
        const caretaker = yield* roles.duplicate(mia, org, VIEWER, "Caretaker");
        const everything = yield* roles.create(mia, org, {
          name: "Everything",
          permissions: Arr.filter(
            Permissions.PERMISSION_IDS,
            (id) => !Permissions.NODE_ONLY.has(id),
          ),
        });
        const ofNode = yield* Effect.all(
          [
            refusal(
              roles.create(mia, org, { name: "Nodal", permissions: ["files.read", "node.read"] }),
            ),
            refusal(
              roles.update(mia, org, everything.id, {
                name: "Everything",
                permissions: [...everything.permissions, "people.manage"],
                revision: everything.revision,
              }),
            ),
          ],
          { concurrency: 1 },
        );
        const takenNames = yield* Effect.all(
          [
            refusal(roles.duplicate(mia, org, OPERATOR, "Owner")),
            refusal(roles.create(mia, org, { name: "Caretaker", permissions: OPERATOR_HELD })),
          ],
          { concurrency: 1 },
        );
        const foreign = yield* refusal(roles.duplicate(admin, beta, caretaker.id, "Borrowed"));

        // Mia also owns the paper server; a token holds Caretaker on the lobby, where she does not.
        yield* memberships.grant(admin, {
          person: miaId,
          scope: Access.unitScope(paper),
          role: OWNER,
        });
        const sam = yield* TestAccess.join(admin, "sam", Access.unitScope(paper), caretaker.id);
        const holder = yield* tokens.mint(admin, {
          expiresAt: null,
          name: "lobby keeper",
          grants: [{ scope: Access.unitScope(lobby), roleId: caretaker.id }],
        });
        const raised = [...caretaker.permissions, ...SETTINGS_ALL];
        const edit = (permissions: Held, revision: number) =>
          roles.update(mia, org, caretaker.id, { name: "Caretaker", permissions, revision });

        const before = yield* world.published;
        const within = yield* edit([...caretaker.permissions, "files.write"], caretaker.revision);
        const afterEdit = yield* world.published;
        const beyond = yield* Effect.flip(edit(raised, within.revision));
        yield* tokens.revoke(admin, holder.token.id);
        const stale = yield* refusal(edit(raised, caretaker.revision));
        const everyHolderCovered = yield* edit(raised, within.revision);

        const { value: listed } = yield* roles.list(mia, org);
        const held = yield* Effect.flip(roles.delete(mia, org, caretaker.id));
        yield* memberships.remove(admin, sam.membership.id);
        yield* roles.delete(mia, org, caretaker.id);
        const { value: afterDelete } = yield* roles.list(admin, org);
        const viewerLists = yield* refusal(roles.list(sam.principal, org));

        assert.deepStrictEqual(builtIn, ["Conflict", "Conflict"]);
        assert.deepStrictEqual(
          [caretaker.builtIn, caretaker.organisationId, caretaker.permissions, caretaker.holders],
          [false, org, builtInHeld(Access.VIEWER_ROLE_ID), 0],
        );
        assert.deepStrictEqual(
          everything.permissions,
          Permissions.sorted(Permissions.closedInTenant(Permissions.PERMISSION_IDS)),
          "all an organisation's role can hold, the floor coming with it unlisted",
        );
        assert.deepStrictEqual(
          ofNode,
          ["Invalid", "Invalid"],
          "an organisation's role holds no permission of the node, created or edited",
        );
        assert.deepStrictEqual(takenNames, ["Conflict", "Conflict"]);
        assert.strictEqual(foreign, "NotFound", "a role is copied inside its organisation");
        assert.deepStrictEqual(
          [within.permissions.includes("files.write"), within.revision],
          [true, 2],
        );
        assert.deepStrictEqual(TestAccess.accessChanges(before, afterEdit), [
          `rights.changed:${caretaker.id}`,
          "history.appended",
        ]);
        assert.deepStrictEqual(
          beyond._tag === "GrantCeilingExceeded" ? beyond.missing : beyond._tag,
          Arr.map(
            ["volumes.manage", "settings.write", "secrets.manage", "servers.delete"] as const,
            (permission) => ({
              kind: "permission" as const,
              permission,
              scope: Access.unitScope(lobby),
            }),
          ),
          "she covers the member on paper, not the token on the lobby",
        );
        assert.strictEqual(stale, "Conflict");
        assert.deepStrictEqual(
          [everyHolderCovered.permissions.includes("servers.custom"), everyHolderCovered.revision],
          [true, 3],
        );
        const rows = Arr.map(listed, ({ builtIn: fixed, holders, name }) => [name, fixed, holders]);
        assert.deepStrictEqual(rows.slice(0, 5), [
          ["Owner", true, 3],
          ["Host", true, 0],
          ["Maintainer", true, 0],
          ["Operator", true, 0],
          ["Viewer", true, 0],
        ]);
        // Made in the same millisecond here: their own come after the built-ins, in no set order.
        assert.sameDeepMembers(rows.slice(5), [
          ["Manager", false, 1],
          ["Caretaker", false, 1],
          ["Everything", false, 0],
        ]);
        assert.deepStrictEqual(
          held._tag === "Conflict" ? held.detail : held._tag,
          "This role is still assigned (1). Remove those assignments first.",
        );
        assert.deepStrictEqual(
          Arr.filter(names(afterDelete), (name) => name === "Caretaker" || name === "Manager"),
          ["Manager"],
        );
        assert.strictEqual(manager, listed.find((role) => role.name === "Manager")?.id);
        assert.strictEqual(viewerLists, "NotFound", "sam's only membership was removed");
      }),
    ),
  );

  it.effect(
    "keeps a Maintainer to inviting, changing and removing whom they could have given",
    () =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const memberships = yield* Memberships;
          const { games, lobby, paper, rookId } = yield* scene(world);
          const { admin } = world;
          const fern = yield* TestAccess.join(
            admin,
            "fern",
            Access.projectScope(games),
            Access.MAINTAINER_ROLE_ID,
          );
          const host = yield* memberships.grant(admin, {
            person: rookId,
            scope: Access.unitScope(paper),
            role: Access.HOST_ROLE_ID,
          });

          const removesHost = yield* refusal(memberships.remove(fern.principal, host.id));
          const demotesHost = yield* refusal(
            memberships.update(fern.principal, host.id, { role: VIEWER }),
          );
          yield* memberships.update(admin, host.id, { role: OPERATOR });
          const invited = yield* memberships.createInvite(fern.principal, {
            scope: Access.unitScope(lobby),
            role: Access.MAINTAINER_ROLE_ID,
          });
          const invitesHost = yield* refusal(
            memberships.createInvite(fern.principal, {
              scope: Access.unitScope(lobby),
              role: Access.HOST_ROLE_ID,
            }),
          );
          yield* memberships.remove(fern.principal, host.id);

          assert.deepStrictEqual(
            [removesHost, demotesHost, invitesHost],
            ["GrantCeilingExceeded", "GrantCeilingExceeded", "GrantCeilingExceeded"],
            "nobody takes back or hands out more than they hold",
          );
          assert.strictEqual(invited.invite.roleId, Access.MAINTAINER_ROLE_ID);
          const {
            value: { memberships: onPaper },
          } = yield* memberships.list(admin, Access.unitScope(paper));
          assert.isFalse(
            Arr.some(onPaper, (each) => each.id === host.id),
            "an Operator they cover is theirs to remove",
          );
        }),
      ),
  );

  it.effect("grants, moves and removes memberships under the ceiling of where they land", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const { games, lena, lenaId, lobby, mia, miaId, paper, rookId, web } = yield* scene(world);
        const { org } = world;
        const piperId = yield* adminId;
        const before = yield* world.published;

        const granted = yield* memberships.grant(lena, {
          person: rookId,
          scope: Access.unitScope(paper),
          role: OPERATOR,
        });
        const afterGrant = yield* world.published;
        const twice = yield* refusal(
          memberships.grant(lena, { person: rookId, scope: Access.unitScope(paper), role: VIEWER }),
        );
        const outsideHerProject = yield* refusal(
          memberships.grant(lena, { person: rookId, scope: Access.orgScope(org), role: VIEWER }),
        );
        const aboveCeiling = yield* Effect.flip(
          memberships.grant(mia, { person: rookId, scope: Access.unitScope(lobby), role: OWNER }),
        );
        const nobody = yield* refusal(
          memberships.grant(lena, {
            person: Ids.PersonId.make(`per_${TestAccess.NOWHERE}`),
            scope: Access.unitScope(lobby),
            role: VIEWER,
          }),
        );

        const promoted = yield* memberships.update(lena, granted.id, { role: OWNER });
        const movedOut = yield* refusal(
          memberships.update(lena, granted.id, { scope: Access.projectScope(web) }),
        );
        const movedUpByManager = yield* refusal(
          memberships.update(mia, granted.id, { scope: Access.orgScope(org) }),
        );
        const moved = yield* memberships.update(lena, granted.id, {
          scope: Access.projectScope(games),
          role: OPERATOR,
        });
        const {
          value: { memberships: onPaper },
        } = yield* memberships.list(lena, Access.unitScope(paper));
        const {
          value: { memberships: inOrganisation },
        } = yield* memberships.list(mia, Access.orgScope(org));

        const self = yield* memberships.grant(mia, {
          person: lenaId,
          scope: Access.unitScope(lobby),
          role: VIEWER,
        });
        const collides = yield* refusal(
          memberships.update(lena, self.id, { scope: Access.projectScope(games) }),
        );
        yield* memberships.remove(lena, moved.id);
        const removedTwice = yield* refusal(memberships.remove(lena, moved.id));
        const {
          value: { memberships: afterRemoval },
        } = yield* memberships.list(lena, Access.projectScope(games));

        assert.deepStrictEqual(
          [granted.person.username, granted.roleId, granted.scope],
          ["rook", OPERATOR, Access.unitScope(paper)],
        );
        assert.deepStrictEqual(TestAccess.accessChanges(before, afterGrant), [
          `rights.changed:${granted.id}`,
          "history.appended",
        ]);
        assert.strictEqual(twice, "Conflict");
        assert.strictEqual(outsideHerProject, "Forbidden");
        assert.deepStrictEqual<unknown>(
          aboveCeiling._tag === "GrantCeilingExceeded"
            ? Arr.map(aboveCeiling.missing, (right) =>
                right.kind === "permission" ? right.permission : right.kind,
              )
            : aboveCeiling._tag,
          [
            "console.exec",
            "backups.manage",
            "volumes.manage",
            "settings.write",
            "secrets.manage",
            "servers.delete",
            "network.manage",
            "network.forward",
          ],
          "a manager hands out no more than a manager holds",
        );
        assert.strictEqual(nobody, "NotFound");
        assert.strictEqual(promoted.roleId, OWNER);
        assert.strictEqual(movedOut, "NotFound", "she holds nothing where the member would land");
        assert.strictEqual(movedUpByManager, "GrantCeilingExceeded", "an Owner role above her own");
        assert.deepStrictEqual([moved.scope, moved.roleId], [Access.projectScope(games), OPERATOR]);
        assert.deepStrictEqual(
          Arr.map(onPaper, ({ person, scope }) => [person.username, scope]),
          [
            ["lena", Access.projectScope(games)],
            ["mia", Access.orgScope(org)],
            ["piper", Access.orgScope(org)],
            ["rook", Access.projectScope(games)],
          ],
          "everyone whose role reaches the server from inside its organisation, the node's left to the node",
        );
        assert.deepStrictEqual(
          Arr.map(inOrganisation, ({ person, scope }) => [person.username, scope]),
          [
            ["lena", Access.projectScope(games)],
            ["mia", Access.orgScope(org)],
            ["piper", Access.orgScope(org)],
            ["rook", Access.projectScope(games)],
          ],
          "her organisation's members, and none of the node's",
        );
        assert.strictEqual(collides, "Conflict", "one role per person and place");
        assert.strictEqual(removedTwice, "NotFound");
        assert.deepStrictEqual(
          Arr.map(afterRemoval, ({ person, scope }) => [person.id, scope]),
          [
            [lenaId, Access.projectScope(games)],
            [lenaId, Access.unitScope(lobby)],
            [miaId, Access.orgScope(org)],
            [piperId, Access.orgScope(org)],
          ],
        );
      }),
    ),
  );

  it.effect("joins new and existing accounts through single-use invites", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const authenticator = yield* Authenticator;
        const { games, lena, lobby, mia, paper, rook, rookId } = yield* scene(world);
        const { org } = world;
        const onLobby = { scope: Access.unitScope(lobby), role: VIEWER };
        const invite = (input: { readonly scope: Access.TenantScope; readonly role: Ids.RoleId }) =>
          Effect.map(memberships.createInvite(lena, input), (created) => ({
            id: created.invite.id,
            code: Redacted.make(created.code),
          }));
        const kai = { kind: "new", username: "kai", password: TestAccess.PASSWORD } as const;

        const aboveCeiling = yield* refusal(
          memberships.createInvite(mia, { scope: Access.orgScope(org), role: OWNER }),
        );
        const first = yield* invite(onLobby);
        const preview = yield* memberships.previewInvite(first.code);
        const forged = Redacted.make(`${first.id}.forged`);
        const wrongCode = yield* Effect.all(
          [
            refusal(memberships.previewInvite(forged)),
            refusal(memberships.acceptInvite(forged, kai)),
            refusal(memberships.acceptInvite(forged, { ...kai, username: "lena" })),
          ],
          { concurrency: 1 },
        );
        const takenName = yield* refusal(
          memberships.acceptInvite(first.code, { ...kai, username: "lena" }),
        );
        const joined = yield* memberships.acceptInvite(first.code, kai);
        const reused = yield* Effect.all(
          [
            refusal(memberships.previewInvite(first.code)),
            refusal(memberships.acceptInvite(first.code, { ...kai, username: "second" })),
          ],
          { concurrency: 1 },
        );
        const session = yield* authenticator.login("kai", TestAccess.PASSWORD);

        const second = yield* invite({ scope: Access.projectScope(games), role: OPERATOR });
        const onProject = yield* memberships.previewInvite(second.code);
        const agent = yield* TestAccess.agent(rook, []);
        const byToken = yield* refusal(
          memberships.acceptInvite(second.code, { kind: "existing", principal: agent }),
        );
        const existing = yield* memberships.acceptInvite(second.code, {
          kind: "existing",
          principal: rook,
        });

        const third = yield* invite(onLobby);
        const notHers = yield* refusal(memberships.withdrawInvite(rook, third.id));
        yield* memberships.withdrawInvite(lena, third.id);
        const withdrawn = yield* Effect.all(
          [
            refusal(memberships.acceptInvite(third.code, { ...kai, username: "late" })),
            refusal(memberships.withdrawInvite(lena, third.id)),
          ],
          { concurrency: 1 },
        );

        const fourth = yield* invite({ scope: Access.unitScope(paper), role: VIEWER });
        yield* TestClock.adjust("6 days");
        const inTime = yield* memberships.previewInvite(fourth.code);
        yield* TestClock.adjust("1 day");
        const expired = yield* Effect.all(
          [
            refusal(memberships.previewInvite(fourth.code)),
            refusal(memberships.acceptInvite(fourth.code, { ...kai, username: "late" })),
          ],
          { concurrency: 1 },
        );
        const { value: listed } = yield* memberships.invites(mia, org);
        const sent = [first.id, second.id, third.id, fourth.id];
        const accounts = yield* TestAccess.select`SELECT username FROM person ORDER BY username`;

        assert.strictEqual(aboveCeiling, "GrantCeilingExceeded");
        assert.deepStrictEqual(
          [preview.organisationName, preview.roleName, preview.scope, preview.scopeName],
          ["xpdustry", "Viewer", Access.unitScope(lobby), "xpdustry / games / lobby"],
        );
        assert.deepStrictEqual(
          wrongCode,
          ["InviteInvalid", "InviteInvalid", "InviteInvalid"],
          "a wrong code never tells whether a username is taken",
        );
        assert.strictEqual(onProject.scopeName, "xpdustry / games");
        assert.strictEqual(takenName, "Conflict", "and the invite is still good");
        assert.deepStrictEqual(
          [joined.person.username, joined.roleId, joined.scope],
          ["kai", VIEWER, Access.unitScope(lobby)],
        );
        assert.deepStrictEqual(reused, ["InviteInvalid", "InviteInvalid"]);
        assert.strictEqual(session.person.id, joined.person.id);
        assert.strictEqual(byToken, "Forbidden", "a token joins nothing for its owner");
        assert.deepStrictEqual(
          [existing.person.id, existing.roleId, existing.scope],
          [rookId, OPERATOR, Access.projectScope(games)],
        );
        assert.strictEqual(notHers, "Forbidden");
        assert.deepStrictEqual(withdrawn, ["InviteInvalid", "NotFound"]);
        assert.strictEqual(inTime.roleName, "Viewer");
        assert.deepStrictEqual(expired, ["InviteInvalid", "InviteInvalid"]);
        assert.sameMembers(
          Arr.map(
            Arr.filter(listed, ({ id }) => Arr.contains(sent, id)),
            ({ id, state }) => `${id} ${state}`,
          ),
          [
            `${first.id} used`,
            `${second.id} used`,
            `${third.id} withdrawn`,
            `${fourth.id} expired`,
          ],
        );
        assert.strictEqual(listed.length, 6, "with the two that brought Lena and Mia in");
        assert.deepStrictEqual(
          Arr.map(accounts, ([username]) => username),
          ["kai", "lena", "mia", "piper", "rook"],
          "no refused invite left an account behind",
        );
      }),
    ),
  );

  it.effect("blocks invite privilege escalation on role edits and inviter demotion", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const roles = yield* Roles;
        const memberships = yield* Memberships;
        const { games, lena, mia } = yield* scene(world);
        const { admin, org } = world;
        const custom = yield* roles.create(mia, org, {
          name: "Starter",
          permissions: builtInHeld(Access.VIEWER_ROLE_ID),
        });
        const pending = yield* memberships.createInvite(mia, {
          scope: Access.orgScope(org),
          role: custom.id,
        });
        const escalate = yield* refusal(
          roles.update(mia, org, custom.id, {
            name: "Starter",
            permissions: builtInHeld(Access.OWNER_ROLE_ID),
            revision: custom.revision,
          }),
        );

        const lenaInvite = yield* memberships.createInvite(lena, {
          scope: Access.projectScope(games),
          role: OWNER,
        });
        const {
          value: { memberships: projectMembers },
        } = yield* memberships.list(admin, Access.projectScope(games));
        const lenaMembership = Arr.findFirst(
          projectMembers,
          (member) => member.person.username === "lena",
        );
        if (lenaMembership._tag === "Some") {
          yield* memberships.update(admin, lenaMembership.value.id, { role: VIEWER });
        }
        const afterDemotion = yield* refusal(
          memberships.acceptInvite(Redacted.make(lenaInvite.code), {
            kind: "new",
            username: "late-joiner",
            password: TestAccess.PASSWORD,
          }),
        );
        const pendingStillUsable = yield* memberships.acceptInvite(Redacted.make(pending.code), {
          kind: "new",
          username: "honest-joiner",
          password: TestAccess.PASSWORD,
        });

        assert.strictEqual(escalate, "GrantCeilingExceeded");
        assert.strictEqual(afterDemotion, "InviteInvalid");
        assert.strictEqual(pendingStillUsable.roleId, custom.id);
      }),
    ),
  );

  it.effect("takes of a role's editor what the edit adds or takes away, as checks say", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const roles = yield* Roles;
        const { games, mia } = yield* scene(world);
        const { admin, org } = world;
        const keeper = yield* roles.create(admin, org, {
          name: "Keeper",
          permissions: ["servers.custom"],
        });
        yield* TestAccess.join(admin, "sam", Access.projectScope(games), keeper.id);

        /** What a check says of an edit, and what saving it answers. */
        const edit = Effect.fn("edit")(function* (permissions: Held) {
          const { value: listed } = yield* roles.list(admin, org);
          const revision = listed.find((role) => role.id === keeper.id)?.revision ?? 0;
          const { decisions } = yield* authorizer.evaluate(mia, [
            { action: "role.update", targets: { org, role: keeper.id, permissions } },
          ]);
          const saved = yield* roles
            .update(mia, org, keeper.id, { name: "Builder", permissions, revision })
            .pipe(
              Effect.map((role) => role.permissions),
              Effect.catchTags({
                GrantCeilingExceeded: ({ missing }) => Effect.succeed({ missing }),
              }),
            );
          return { check: decisions[0]?.status, checkMissing: decisions[0]?.missing, saved };
        });
        const allowed = (saved: Held) => ({ check: "allow" as const, checkMissing: [], saved });
        const refusedFor = (permission: Access.Permission) => {
          const missing = [
            { kind: "permission" as const, permission, scope: Access.projectScope(games) },
          ];
          return { check: "deny" as const, checkMissing: missing, saved: { missing } };
        };

        const renamed = yield* edit(["servers.custom"]);
        const widened = yield* edit(["servers.custom", "console.read"]);
        const beyond = yield* edit(["servers.custom", "console.read", "network.forward"]);
        const narrowed = yield* edit(["console.read"]);
        const restored = yield* edit(["servers.custom", "console.read"]);

        assert.deepStrictEqual(
          renamed,
          allowed(["servers.custom"]),
          "a rename adds nothing, whatever the role holds",
        );
        assert.deepStrictEqual(widened, allowed(["console.read", "servers.custom"]));
        assert.deepStrictEqual(beyond, refusedFor("network.forward"), "only what is new is named");
        assert.deepStrictEqual(
          narrowed,
          refusedFor("servers.custom"),
          "nor takes from its holders what she could not give them",
        );
        assert.deepStrictEqual(restored, allowed(["console.read", "servers.custom"]));
      }),
    ),
  );

  it.effect("checks what a role edit adds wherever a member, token or invite holds the role", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const roles = yield* Roles;
        const memberships = yield* Memberships;
        const { lobby, mia, miaId, paper, site } = yield* scene(world);
        const { admin, org } = world;
        const keeper = yield* roles.create(admin, org, {
          name: "Keeper",
          permissions: ["servers.custom"],
        });
        const [member, token, invite] = [paper, lobby, site].map(Access.unitScope);
        if (member === undefined || token === undefined || invite === undefined) {
          return assert.fail("no places");
        }
        yield* TestAccess.join(admin, "sam", member, keeper.id);
        yield* TestAccess.agent(admin, [{ scope: token, roleId: keeper.id }]);
        yield* memberships.createInvite(admin, { scope: invite, role: keeper.id });

        const add = roles.update(mia, org, keeper.id, {
          name: "Keeper",
          permissions: ["servers.custom", "network.forward"],
          revision: keeper.revision,
        });
        const lacking = Effect.map(Effect.flip(add), (refused) =>
          refused._tag === "GrantCeilingExceeded"
            ? refused.missing.map((right) => (right.kind === "person" ? right.kind : right.scope))
            : [refused._tag],
        );
        const forwarder = yield* roles.create(admin, org, {
          name: "Forwarder",
          permissions: ["network.forward"],
        });
        const cover = (scope: Access.Scope) =>
          memberships.grant(admin, { person: miaId, scope, role: forwarder.id });

        const everywhere = yield* lacking;
        yield* cover(member);
        const withoutMember = yield* lacking;
        yield* cover(token);
        const withoutToken = yield* lacking;
        yield* cover(invite);
        const saved = yield* add;

        assert.sameMembers(everywhere, [member, token, invite]);
        assert.sameMembers(withoutMember, [token, invite]);
        assert.sameMembers(withoutToken, [invite]);
        assert.deepStrictEqual(saved.permissions, ["servers.custom", "network.forward"]);
      }),
    ),
  );

  it.effect("joins every place of one invite at once, for new and existing accounts", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const { games, lobby, mia, paper, rook, rookId, site, web } = yield* scene(world);
        const { admin, org } = world;
        const places = [Access.unitScope(paper), Access.projectScope(web), Access.unitScope(lobby)];
        const [scope = Access.NODE_SCOPE, ...additionalScopes] = places;
        const created = yield* memberships.createInvite(admin, {
          scope,
          additionalScopes,
          role: VIEWER,
        });
        const code = Redacted.make(created.code);
        const preview = yield* memberships.previewInvite(code);
        const kai = { kind: "new", username: "kai", password: TestAccess.PASSWORD } as const;
        const takenName = yield* refusal(
          memberships.acceptInvite(code, { ...kai, username: "lena" }),
        );
        const before = yield* world.published;
        const joined = yield* memberships.acceptInvite(code, kai);
        const published = yield* world.published;
        const events = TestAccess.since(before, published);
        const reused = yield* refusal(
          memberships.acceptInvite(code, { kind: "existing", principal: rook }),
        );
        const held = (person: Ids.PersonId) =>
          TestAccess.select`
            SELECT scope, role_id FROM membership WHERE person_id = ${person} ORDER BY scope
          `;
        const kaiHolds = yield* held(joined.person.id);

        yield* memberships.grant(admin, {
          person: rookId,
          scope: Access.unitScope(site),
          role: VIEWER,
        });
        const second = yield* memberships.createInvite(admin, {
          scope: Access.projectScope(games),
          additionalScopes: [Access.unitScope(site)],
          role: OPERATOR,
        });
        const existing = yield* memberships.acceptInvite(Redacted.make(second.code), {
          kind: "existing",
          principal: rook,
        });
        const rookHolds = yield* held(rookId);
        const alone = yield* memberships.createInvite(admin, { scope, role: VIEWER });
        const alonePreview = yield* memberships.previewInvite(Redacted.make(alone.code));
        const { value: listed } = yield* memberships.invites(mia, org);

        assert.deepStrictEqual(created.invite.additionalScopes, additionalScopes);
        assert.deepStrictEqual(
          [preview.scope, preview.scopeName, preview.additionalScopes],
          [scope, "xpdustry / games / paper", additionalScopes],
        );
        assert.deepStrictEqual(preview.additionalScopeNames, [
          "xpdustry / web",
          "xpdustry / games / lobby",
        ]);
        assert.strictEqual(takenName, "Conflict", "and the invite is still good");
        assert.deepStrictEqual([joined.scope, joined.roleId], [scope, VIEWER]);
        assert.deepStrictEqual(
          kaiHolds,
          Arr.map(places.toSorted(), (place) => [place, VIEWER]),
        );
        assert.strictEqual(
          Arr.filter(events, (event) => event.startsWith("rights.changed")).length,
          3,
          "each place hears of its new member",
        );
        assert.strictEqual(reused, "InviteInvalid", "one use, however many places");
        assert.strictEqual(existing.scope, Access.projectScope(games));
        assert.includeDeepMembers(
          [...rookHolds],
          [
            [Access.projectScope(games), OPERATOR],
            [Access.unitScope(site), OPERATOR],
          ],
          "the role it brings replaces the one held there",
        );
        assert.deepStrictEqual(
          Arr.map(
            Arr.filter(listed, ({ id }) => id === created.invite.id),
            (found) => [found.state, found.additionalScopes],
          ),
          [["used", additionalScopes]],
        );
        assert.notProperty(alone.invite, "additionalScopes");
        assert.notProperty(alonePreview, "additionalScopes");
        assert.notProperty(alonePreview, "additionalScopeNames");
      }),
    ),
  );

  it.effect("creates and withdraws an invite only for who may on every place it joins", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const { beta, lena, lenaId, mia, paper, site, web } = yield* scene(world);
        const { admin } = world;
        const elsewhere = yield* TestAccess.project(beta, "elsewhere");
        const onBoth = {
          scope: Access.unitScope(paper),
          additionalScopes: [Access.unitScope(site)],
          role: VIEWER,
        };
        const pending = yield* memberships.createInvite(admin, onBoth);
        const attempts = Effect.all(
          [
            refusal(memberships.createInvite(lena, onBoth)),
            refusal(memberships.withdrawInvite(lena, pending.invite.id)),
          ],
          { concurrency: 1 },
        );
        const unseen = yield* attempts;
        yield* memberships.grant(admin, {
          person: lenaId,
          scope: Access.projectScope(web),
          role: VIEWER,
        });
        const seen = yield* attempts;
        const agent = yield* TestAccess.agent(admin, [
          { scope: Access.unitScope(paper), roleId: OWNER },
          { scope: Access.unitScope(site), roleId: VIEWER },
        ]);
        const byToken = yield* Effect.flip(memberships.createInvite(agent, onBoth));
        const aboveCeiling = yield* refusal(
          memberships.createInvite(mia, { ...onBoth, role: OWNER }),
        );
        const acrossOrgs = yield* refusal(
          memberships.createInvite(admin, {
            ...onBoth,
            additionalScopes: [Access.projectScope(elsewhere)],
          }),
        );
        const missing = yield* refusal(
          memberships.createInvite(admin, {
            ...onBoth,
            additionalScopes: [
              Access.projectScope(Ids.ProjectId.make(`prj_${TestAccess.NOWHERE}`)),
            ],
          }),
        );
        const left = yield* TestAccess.select`
          SELECT count(*) FROM invite WHERE additional_scopes_json <> '[]'
        `;
        yield* memberships.withdrawInvite(mia, pending.invite.id);
        const withdrawn = yield* refusal(memberships.previewInvite(Redacted.make(pending.code)));

        assert.deepStrictEqual(unseen, ["NotFound", "NotFound"], "a place she cannot see");
        assert.deepStrictEqual(seen, ["Forbidden", "Forbidden"], "one she sees and cannot manage");
        assert.strictEqual(byToken._tag, "Forbidden");
        if (byToken._tag === "Forbidden") {
          assert.deepStrictEqual(byToken.missing, [
            { kind: "permission", permission: "members.manage", scope: Access.unitScope(site) },
          ]);
        }
        assert.strictEqual(aboveCeiling, "GrantCeilingExceeded");
        assert.strictEqual(acrossOrgs, "NotFound", "though the admin sees both organisations");
        assert.strictEqual(missing, "NotFound");
        assert.deepStrictEqual(left, [[1]], "nothing refused was kept");
        assert.strictEqual(withdrawn, "InviteInvalid");
      }),
    ),
  );

  it.effect("grants nothing of an invite once one of its places no longer stands", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const roles = yield* Roles;
        const commits = yield* CommitCoordinator;
        const { games, lena, lenaId, lobby, mia, miaId, paper, site, web } = yield* scene(world);
        const { admin, org } = world;
        const onWeb = yield* memberships.grant(admin, {
          person: lenaId,
          scope: Access.projectScope(web),
          role: OWNER,
        });
        const demoted = yield* memberships.createInvite(lena, {
          scope: Access.unitScope(paper),
          additionalScopes: [Access.unitScope(site)],
          role: OPERATOR,
        });
        const orphaned = yield* memberships.createInvite(admin, {
          scope: Access.unitScope(paper),
          additionalScopes: [Access.unitScope(lobby)],
          role: VIEWER,
        });
        const custom = yield* roles.create(admin, org, {
          name: "Starter",
          permissions: OPERATOR_HELD,
        });
        yield* memberships.createInvite(admin, {
          scope: Access.unitScope(paper),
          additionalScopes: [Access.unitScope(site)],
          role: custom.id,
        });
        yield* memberships.grant(admin, {
          person: miaId,
          scope: Access.projectScope(games),
          role: OWNER,
        });
        const escalate = yield* refusal(
          roles.update(mia, org, custom.id, {
            name: "Starter",
            permissions: [...OPERATOR_HELD, "backups.manage", "volumes.delete"],
            revision: custom.revision,
          }),
        );

        yield* memberships.update(admin, onWeb.id, { role: VIEWER });
        yield* commits.commit(
          SqlClient.SqlClient.use((sql) =>
            Effect.as(sql`UPDATE unit SET deleted_at = 1 WHERE id = ${lobby}`, {
              result: undefined,
            }),
          ),
        );
        const taken = (code: string) =>
          refusal(
            memberships.acceptInvite(Redacted.make(code), {
              kind: "new",
              username: "kai",
              password: TestAccess.PASSWORD,
            }),
          );
        const afterDemotion = yield* taken(demoted.code);
        const afterDeletion = yield* taken(orphaned.code);
        const preview = yield* memberships.previewInvite(Redacted.make(orphaned.code));
        const left = yield* TestAccess.select`
          SELECT (SELECT count(*) FROM person WHERE username = 'kai'),
            (SELECT count(*) FROM membership WHERE scope = ${Access.unitScope(paper)})
        `;

        assert.strictEqual(escalate, "GrantCeilingExceeded", "Mia owns games, not web");
        assert.strictEqual(afterDemotion, "InviteInvalid", "Lena still owns games, not web");
        assert.strictEqual(afterDeletion, "InviteInvalid");
        assert.deepStrictEqual(preview.additionalScopeNames, [null]);
        assert.deepStrictEqual(left, [[0, 0]], "no account, and no role where one still could be");
      }),
    ),
  );

  it.effect("mints tokens under their owner's ceiling, for a person only, and revokes them", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const authenticator = yield* Authenticator;
        const { games, lena, lenaId, paper, rook } = yield* scene(world);
        const { org } = world;
        const grant = (scope: Access.Scope, roleId: Ids.RoleId) => ({ scope, roleId });
        const operator = grant(Access.projectScope(games), OPERATOR);

        const now = yield* Clock.currentTimeMillis;
        const created = yield* tokens.mint(lena, {
          name: "deployer",
          grants: [operator],
          expiresAt: DateTime.makeUnsafe(now + 60 * 60 * 1000),
        });
        const secret = Redacted.make(created.secret);
        const bearer = yield* authenticator.authenticateBearer(secret);
        const badSecrets = yield* Effect.all(
          [
            refusal(authenticator.authenticateBearer(Redacted.make(`${created.token.id}.forged`))),
            refusal(authenticator.authenticateCookie(secret)),
            // The prefix is part of the secret: without it, a new token is a wrong one.
            refusal(
              authenticator.authenticateBearer(
                Redacted.make(created.secret.slice(Credentials.TOKEN_PREFIX.length)),
              ),
            ),
            refusal(
              authenticator.authenticateBearer(
                Redacted.make(`${Credentials.TOKEN_PREFIX}${created.secret}`),
              ),
            ),
          ],
          { concurrency: 1 },
        );
        const stored =
          yield* TestAccess.select`SELECT secret_hash FROM token WHERE id = ${created.token.id}`;
        const beyond = yield* Effect.all(
          [
            refusal(
              tokens.mint(lena, {
                expiresAt: null,
                name: "wide",
                grants: [grant(Access.orgScope(org), VIEWER)],
              }),
            ),
            refusal(tokens.mint(rook, { expiresAt: null, name: "theirs", grants: [operator] })),
            refusal(
              tokens.mint(lena, {
                expiresAt: null,
                name: "unknown role",
                grants: [
                  grant(Access.unitScope(paper), Ids.RoleId.make(`rol_${TestAccess.NOWHERE}`)),
                ],
              }),
            ),
          ],
          { concurrency: 1 },
        );

        const byToken = yield* Effect.flip(
          tokens.mint(bearer, {
            expiresAt: null,
            name: "watcher",
            grants: [grant(Access.unitScope(paper), VIEWER)],
          }),
        );
        const child = yield* tokens.mint(lena, {
          expiresAt: null,
          name: "watcher",
          grants: [{ scope: Access.unitScope(paper), permission: "console.read" }],
        });
        const { value: listed } = yield* tokens.list(lena);
        const listedByToken = yield* refusal(tokens.list(bearer));

        const before = yield* world.published;
        const notTheirs = yield* refusal(tokens.revoke(rook, child.token.id));
        yield* tokens.revoke(lena, child.token.id);
        const after = yield* world.published;
        const revokedTwice = yield* refusal(tokens.revoke(lena, child.token.id));
        const revoked = yield* refusal(
          authenticator.authenticateBearer(Redacted.make(child.secret)),
        );
        const { value: afterRevoke } = yield* tokens.list(lena);
        yield* TestClock.adjust("1 hour");
        const expired = yield* refusal(authenticator.authenticateBearer(secret));

        assert.match(
          created.secret,
          new RegExp(`^alloco_tok_${Ids.SUFFIX_PATTERN}\\.[\\w-]{43}$`, "u"),
        );
        assert.deepStrictEqual(bearer, { kind: "token", id: created.token.id });
        assert.deepStrictEqual(badSecrets, [
          "Unauthenticated",
          "Unauthenticated",
          "Unauthenticated",
          "Unauthenticated",
        ]);
        assert.notInclude(String(stored[0]?.[0]), created.secret);
        assert.deepStrictEqual(beyond, ["GrantCeilingExceeded", "NotFound", "NotFound"]);
        assert.deepStrictEqual(
          byToken._tag === "Forbidden"
            ? [byToken.reason, byToken.missing, byToken.extendUrl]
            : byToken._tag,
          ["Sign in as a person to do this.", [{ kind: "person" }], undefined],
          "no token mints another, whatever it holds",
        );
        assert.deepStrictEqual(
          [child.token.ownerId, child.token.grants],
          [lenaId, [{ scope: Access.unitScope(paper), permission: "console.read" }]],
          "a permission grant, kept as granted",
        );
        assert.sameMembers(
          Arr.map(listed, ({ name, revokedAt }) => `${name} ${revokedAt === null}`),
          ["deployer true", "watcher true"],
        );
        assert.strictEqual(listedByToken, "Forbidden");
        assert.strictEqual(notTheirs, "NotFound");
        assert.deepStrictEqual(TestAccess.accessChanges(before, after), [
          `rights.changed:${child.token.id}`,
          "history.appended",
        ]);
        assert.deepStrictEqual([revokedTwice, revoked], ["NotFound", "Unauthenticated"]);
        assert.sameMembers(
          Arr.map(afterRevoke, ({ name, revokedAt }) => `${name} ${revokedAt === null}`),
          ["deployer true", "watcher false"],
        );
        assert.strictEqual(expired, "Unauthenticated");
      }),
    ),
  );

  it.effect("edits a token's name and grants across organisations, under its owner's ceiling", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const memberships = yield* Memberships;
        const authenticator = yield* Authenticator;
        const { games, lena, rook, rookId, beta } = yield* scene(world);
        const { admin, org } = world;
        const grant = (scope: Access.Scope, roleId: Ids.RoleId) => ({ scope, roleId });
        yield* memberships.grant(admin, {
          person: rookId,
          scope: Access.orgScope(org),
          role: VIEWER,
        });
        const created = yield* tokens.mint(rook, {
          expiresAt: null,
          name: "agent",
          grants: [grant(Access.orgScope(beta), OWNER)],
        });
        const id = created.token.id;
        const bearer = yield* authenticator.authenticateBearer(Redacted.make(created.secret));

        const renamed = yield* tokens.update(rook, id, { name: "deployer" });
        const before = yield* world.published;
        const widened = yield* tokens.update(rook, id, {
          grants: [grant(Access.orgScope(beta), OPERATOR), grant(Access.orgScope(org), VIEWER)],
        });
        const after = yield* world.published;
        const narrowed = yield* tokens.update(rook, id, {
          name: "watcher",
          grants: [grant(Access.orgScope(org), VIEWER)],
        });
        const refused = yield* Effect.all(
          [
            refusal(tokens.update(rook, id, { grants: [grant(Access.orgScope(org), OPERATOR)] })),
            refusal(tokens.update(lena, id, { name: "mine now" })),
            refusal(tokens.update(bearer, id, { name: "self-edit" })),
            refusal(
              tokens.update(lena, id, { grants: [grant(Access.projectScope(games), VIEWER)] }),
            ),
          ],
          { concurrency: 1 },
        );
        const { value: listed } = yield* tokens.list(rook);
        yield* tokens.revoke(rook, id);
        const revoked = yield* refusal(tokens.update(rook, id, { name: "revived" }));

        assert.deepStrictEqual(
          [renamed.name, renamed.grants],
          ["deployer", [grant(Access.orgScope(beta), OWNER)]],
          "a rename keeps the grants",
        );
        assert.deepStrictEqual(
          [
            widened.name,
            Arr.map(widened.grants, (granted) =>
              "roleId" in granted ? `${granted.scope} ${granted.roleId}` : granted.scope,
            ),
          ],
          ["deployer", [`org:${org} ${VIEWER}`, `org:${beta} ${OPERATOR}`].toSorted()],
        );
        assert.deepStrictEqual(TestAccess.accessChanges(before, after), [
          `rights.changed:${id}`,
          "history.appended",
        ]);
        assert.deepStrictEqual(
          [narrowed.name, narrowed.grants],
          ["watcher", [grant(Access.orgScope(org), VIEWER)]],
        );
        assert.deepStrictEqual(refused, [
          "GrantCeilingExceeded",
          "NotFound",
          "Forbidden",
          "NotFound",
        ]);
        assert.deepStrictEqual(
          Arr.map(listed, ({ name, grants }) => [name, grants.length]),
          [["watcher", 1]],
        );
        assert.strictEqual(revoked, "NotFound");
      }),
    ),
  );

  it.effect("takes of a token's owner only the grants an edit adds, as checks say", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const memberships = yield* Memberships;
        const tokens = yield* Tokens;
        const { games, lena, lenaId, web } = yield* scene(world);
        const { admin } = world;
        const [lost, held] = [Access.projectScope(web), Access.projectScope(games)];
        const once = yield* memberships.grant(admin, { person: lenaId, scope: lost, role: OWNER });
        const stale: ReadonlyArray<Access.TokenGrant> = [
          { scope: lost, roleId: OPERATOR },
          { scope: lost, permission: "network.forward" },
        ];
        const agent = yield* TestAccess.agent(lena, stale);
        if (agent.kind !== "token") return assert.fail("no token");

        /** What a check says of an edit, and what saving it answers. */
        const edit = Effect.fn("edit")(function* (input: Access.TokenUpdate) {
          const targets = {
            resource: agent.id,
            ...(input.grants === undefined ? {} : { grants: input.grants }),
          };
          const { decisions } = yield* authorizer.evaluate(lena, [
            { action: "token.update", targets },
          ]);
          const saved = yield* tokens.update(lena, agent.id, input).pipe(
            Effect.map((token) => token.grants),
            Effect.catch((error) => Effect.succeed(error._tag)),
          );
          return { check: decisions[0]?.status, saved };
        });
        const added: Access.TokenGrant = { scope: held, permission: "network.forward" };

        yield* memberships.update(admin, once.id, { role: VIEWER });
        const swapped = yield* edit({
          grants: [{ scope: lost, roleId: Access.HOST_ROLE_ID }, ...stale.slice(1)],
        });
        yield* memberships.remove(admin, once.id);
        const renamed = yield* edit({ name: "deployer" });
        const widened = yield* edit({ grants: [...stale, added] });
        const inert = yield* authorizer.evaluate(agent, [
          { action: "network.read", targets: { scope: lost } },
          { action: "network.read", targets: { scope: held } },
        ]);
        const unseen = yield* Effect.forEach(
          [
            { scope: lost, permission: "console.read" },
            { scope: lost, roleId: VIEWER },
          ] satisfies ReadonlyArray<Access.TokenGrant>,
          (beyond) => edit({ grants: [...stale, beyond] }),
          { concurrency: 1 },
        );
        const narrowed = yield* edit({ grants: stale.slice(0, 1) });
        const restored = yield* edit({ grants: stale });

        assert.deepStrictEqual(
          swapped,
          { check: "deny", saved: "GrantCeilingExceeded" },
          "another role in place of one kept is a grant of its own",
        );
        assert.deepStrictEqual(renamed, { check: "allow", saved: stale });
        assert.strictEqual(widened.check, "allow");
        assert.sameDeepMembers(typeof widened.saved === "string" ? [] : [...widened.saved], [
          ...stale,
          added,
        ]);
        assert.deepStrictEqual(
          Arr.map(inert.decisions, (decision) => decision.status),
          ["deny", "allow"],
          "a kept grant gives nothing its owner lost",
        );
        const gone = { check: "deny", saved: "NotFound" } as const;
        assert.deepStrictEqual(unseen, [gone, gone]);
        assert.deepStrictEqual(narrowed, { check: "allow", saved: stale.slice(0, 1) });
        assert.deepStrictEqual(restored, gone, "once taken away, giving it back is adding it");
      }),
    ),
  );

  it.effect("keeps a token's grant on a server that is gone through an edit of its others", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const tokens = yield* Tokens;
        const { games, lena, lobby } = yield* scene(world);
        const kept: ReadonlyArray<Access.TokenGrant> = [
          { scope: Access.unitScope(lobby), roleId: OPERATOR },
          { scope: Access.unitScope(lobby), permission: "network.forward" },
        ];
        const agent = yield* TestAccess.agent(lena, kept);
        if (agent.kind !== "token") return assert.fail("no token");
        // Deleting a server takes its grants along: this is one that outlived it.
        yield* TestStore.write(
          SqlClient.SqlClient.use((sql) => sql`UPDATE unit SET deleted_at = 1 WHERE id = ${lobby}`),
        );
        const added: Access.TokenGrant = { scope: Access.projectScope(games), roleId: VIEWER };
        const grants = [...kept, added];
        const { decisions } = yield* authorizer.evaluate(lena, [
          { action: "token.update", targets: { resource: agent.id, grants } },
        ]);
        const updated = yield* tokens.update(lena, agent.id, { grants });
        const afresh = yield* refusal(tokens.mint(lena, { name: "new", grants, expiresAt: null }));

        assert.strictEqual(decisions[0]?.status, "allow");
        assert.sameDeepMembers([...updated.grants], grants);
        assert.strictEqual(afresh, "NotFound", "a new token is granted nothing there");
      }),
    ),
  );

  it.effect("tells nobody but its owner what a token holds, whatever grants they guess", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const tokens = yield* Tokens;
        const { games, lena, rook } = yield* scene(world);
        const { admin } = world;
        const grants: ReadonlyArray<Access.TokenGrant> = [
          { scope: Access.projectScope(games), roleId: OPERATOR },
        ];
        const agent = yield* TestAccess.agent(lena, grants);
        if (agent.kind !== "token") return assert.fail("no token");
        const nowhere = Ids.TokenId.make(`tok_${TestAccess.NOWHERE}`);
        const guesses = [
          undefined,
          [],
          grants,
          [{ scope: Access.projectScope(games), roleId: VIEWER }],
        ];
        const asked = (resource: Ids.TokenId) =>
          guesses.map((guess) => ({
            action: "token.update" as const,
            targets: { resource, ...(guess === undefined ? {} : { grants: guess }) },
          }));
        // The node's admin holds all of it, and rook none.
        for (const stranger of [admin, rook]) {
          const theirs = yield* authorizer.evaluate(stranger, asked(agent.id));
          const none = yield* authorizer.evaluate(stranger, asked(nowhere));
          assert.deepStrictEqual(theirs.decisions, none.decisions);
          assert.isTrue(theirs.decisions.every((each) => each.status === "deny"));
          for (const guess of guesses) {
            const refused = yield* refusal(
              tokens.update(
                stranger,
                agent.id,
                guess === undefined ? { name: "x" } : { grants: guess },
              ),
            );
            assert.strictEqual(refused, "NotFound");
          }
        }
      }),
    ),
  );

  it.effect(
    "keeps a token minted before the prefix working as minted, and refuses it prefixed",
    () =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const tokens = yield* Tokens;
          const authenticator = yield* Authenticator;
          const keyRing = yield* KeyRing;
          const { games, lena } = yield* scene(world);
          const created = yield* tokens.mint(lena, {
            name: "old",
            grants: [{ scope: Access.projectScope(games), roleId: OPERATOR }],
            expiresAt: null,
          });
          // As v2026.12.6 left it: the secret without the prefix, and the digest of exactly that.
          const old = created.secret.slice(Credentials.TOKEN_PREFIX.length);
          const digest = yield* keyRing.hmac("access/token", old);
          yield* TestStore.write(
            SqlClient.SqlClient.use(
              (sql) => sql`UPDATE token SET secret_hash = ${digest} WHERE id = ${created.token.id}`,
            ),
          );
          const kept = yield* authenticator.authenticateBearer(Redacted.make(old));
          assert.deepStrictEqual(kept, { kind: "token", id: created.token.id });
          const prefixed = yield* refusal(
            authenticator.authenticateBearer(Redacted.make(created.secret)),
          );
          assert.strictEqual(prefixed, "Unauthenticated");
        }),
      ),
  );

  it.effect("refuses a token expiry in the past", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const { games, lena } = yield* scene(world);
        const now = yield* Clock.currentTimeMillis;
        const grants = [{ scope: Access.projectScope(games), roleId: OPERATOR }];
        const at = (millis: number) => DateTime.makeUnsafe(millis);
        const refused = yield* Effect.all(
          [
            refusal(tokens.mint(lena, { name: "late", grants, expiresAt: at(now - 1) })),
            refusal(tokens.mint(lena, { name: "now", grants, expiresAt: at(now) })),
          ],
          { concurrency: 1 },
        );
        assert.deepStrictEqual(refused, ["Invalid", "Invalid"]);
        const soon = yield* tokens.mint(lena, { name: "soon", grants, expiresAt: at(now + 1000) });
        assert.isNotNull(soon.token.expiresAt);
        const never = yield* tokens.mint(lena, { name: "never", grants, expiresAt: null });
        assert.isNull(never.token.expiresAt);
        const { value: listed } = yield* tokens.list(lena);
        assert.sameMembers(
          Arr.map(listed, (token) => token.name),
          ["soon", "never"],
        );
      }),
    ),
  );

  it.effect("checks a token edit only on the caller's own live token, as the edit lands", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const authorizer = yield* Authorizer;
        const { lena, rook, beta } = yield* scene(world);
        const now = yield* Clock.currentTimeMillis;
        const grants = [{ scope: Access.orgScope(beta), roleId: VIEWER }];
        const mint = (name: string, expiresAt?: number) =>
          Effect.map(
            tokens.mint(rook, {
              name,
              grants,
              expiresAt: expiresAt === undefined ? null : DateTime.makeUnsafe(expiresAt),
            }),
            (created) => created.token.id,
          );
        const live = yield* mint("live");
        const brief = yield* mint("brief", now + 60 * 1000);
        const revoked = yield* mint("revoked");
        yield* tokens.revoke(rook, revoked);
        yield* TestClock.adjust("2 minutes");
        const nowhere = Ids.TokenId.make(`tok_${TestAccess.NOWHERE}`);
        const statuses = (principal: Principal, action: "token.update" | "token.revoke") =>
          Effect.map(
            authorizer.evaluate(
              principal,
              Arr.map([live, brief, revoked, nowhere], (resource) => ({
                action,
                targets: { resource, grants },
              })),
            ),
            ({ decisions }) => Arr.map(decisions, (decision) => decision.status),
          );

        const rookUpdates = yield* statuses(rook, "token.update");
        assert.deepStrictEqual(rookUpdates, ["allow", "deny", "deny", "deny"]);
        const lenaUpdates = yield* statuses(lena, "token.update");
        assert.deepStrictEqual(lenaUpdates, ["deny", "deny", "deny", "deny"]);
        // An expired token can still be revoked; one already revoked, or another's, cannot.
        const rookRevokes = yield* statuses(rook, "token.revoke");
        assert.deepStrictEqual(rookRevokes, ["allow", "allow", "deny", "deny"]);
        const lenaRevokes = yield* statuses(lena, "token.revoke");
        assert.deepStrictEqual(lenaRevokes, ["deny", "deny", "deny", "deny"]);
        const expired = yield* refusal(tokens.update(rook, brief, { name: "revived" }));
        assert.strictEqual(expired, "NotFound");
        const emptied = yield* tokens.update(rook, live, { grants: [] });
        assert.deepStrictEqual(emptied.grants, []);
      }),
    ),
  );

  it.effect("shares a server straight into an organisation, and revokes from either side", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const shares = yield* Shares;
        const memberships = yield* Memberships;
        const organisations = yield* Organisations;
        const { lena, lenaId, mia, paper, rook, beta } = yield* scene(world);
        const { admin, org } = world;
        const third = yield* organisations.create(admin, {
          name: "third",
          budget: TestAccess.BUDGET,
        });
        const watcher = yield* TestAccess.join(admin, "wren", Access.orgScope(beta), VIEWER);
        const shared = Access.unitScope(paper);
        const into = (receivingOrgId: Ids.OrgId) => ({ scope: shared, receivingOrgId });

        const unseen = yield* Effect.all(
          [
            refusal(shares.create(lena, into(beta))),
            refusal(shares.create(lena, into(Ids.OrgId.make(`org_${TestAccess.NOWHERE}`)))),
            refusal(shares.create(rook, into(beta))),
          ],
          { concurrency: 1 },
        );
        yield* memberships.grant(admin, {
          person: lenaId,
          scope: Access.orgScope(third.id),
          role: VIEWER,
        });
        const viewerOnly = yield* refusal(shares.create(lena, into(third.id)));
        yield* memberships.grant(admin, {
          person: lenaId,
          scope: Access.orgScope(beta),
          role: OWNER,
        });
        const invalid = yield* Effect.all([refusal(shares.create(mia, into(org)))], {
          concurrency: 1,
        });
        const { value: nothingYet } = yield* shares.list(mia, org);

        const before = yield* world.published;
        const share = yield* shares.create(lena, into(beta));
        const after = yield* world.published;
        const duplicate = yield* refusal(shares.create(admin, into(beta)));

        const { value: outgoing } = yield* shares.list(mia, org);
        const { value: incoming } = yield* shares.list(watcher.principal, beta);
        const outsider = yield* refusal(shares.list(mia, beta));

        const strangerRevokes = yield* refusal(shares.revoke(watcher.principal, share.id));
        yield* shares.revoke(rook, share.id);
        const afterReceiverRevoke = yield* world.published;
        const revokedTwice = yield* refusal(shares.revoke(rook, share.id));
        const again = yield* shares.create(lena, into(beta));
        yield* shares.revoke(mia, again.id);
        const { value: afterRevokes } = yield* shares.list(rook, beta);

        assert.deepStrictEqual(
          unseen,
          ["NotFound", "NotFound", "NotFound"],
          "nobody pushes into, or learns of, an organisation or server they cannot see",
        );
        assert.strictEqual(viewerOnly, "Forbidden", "seeing the receiver is not running it");
        assert.deepStrictEqual(invalid, ["Invalid"], "a server is never shared with its own");
        assert.deepStrictEqual(nothingYet, { outgoing: [], incoming: [] });
        assert.deepStrictEqual(
          [share.sourceOrganisationId, share.scope, share.name, share.receivingOrganisationId],
          [org, shared, "paper", beta],
        );
        assert.deepStrictEqual(TestAccess.accessChanges(before, after), [
          `rights.changed:${share.id}`,
          `rights.changed:${share.id}`,
          "history.appended",
          "history.appended",
        ]);
        assert.strictEqual(duplicate, "Conflict");
        assert.deepStrictEqual(
          [Arr.map(outgoing.outgoing, ({ id }) => id), outgoing.incoming],
          [[share.id], []],
        );
        assert.deepStrictEqual(
          [incoming.outgoing, Arr.map(incoming.incoming, ({ id }) => id)],
          [[], [share.id]],
          "every member of the receiving organisation sees what is shared with it",
        );
        assert.strictEqual(outsider, "NotFound", "mia sees nothing in beta");
        assert.strictEqual(strangerRevokes, "Forbidden");
        assert.deepStrictEqual(TestAccess.accessChanges(after, afterReceiverRevoke), [
          `rights.changed:${share.id}`,
          `rights.changed:${share.id}`,
          "history.appended",
          "history.appended",
        ]);
        assert.strictEqual(revokedTwice, "NotFound");
        assert.notStrictEqual(again.id, share.id, "the same scope is shared again after a revoke");
        assert.deepStrictEqual(afterRevokes.incoming, []);
      }),
    ),
  );
});
