/** Roles, who holds them and where, the invites that hand them out, and the node's own people. */
import { Access, Ids, Permissions } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { Authenticator } from "./Authenticator.ts";
import { Authorizer } from "./Authorizer.ts";
import { Credentials } from "./Credentials.ts";
import { Memberships } from "./Memberships.ts";
import { People } from "./People.ts";
import type { Principal } from "./PrincipalLoader.ts";
import { Roles } from "./Roles.ts";
import * as TestAccess from "./TestAccess.ts";

const { answers, conflict, publishes, refuses } = TestAccess;

const NODE = Access.NODE_SCOPE;
const [OWNER, OPERATOR, VIEWER] = [
  Access.OWNER_ROLE_ID,
  Access.OPERATOR_ROLE_ID,
  Access.VIEWER_ROLE_ID,
];

type Held = ReadonlyArray<Access.Permission>;

const ALL: Held = Permissions.sorted(Permissions.closed(Permissions.PERMISSION_IDS));
/** Manages the node's people and nothing else. */
const STEWARD: Held = [
  "members.manage",
  "roles.manage",
  "people.manage",
  "people.impersonate",
  "node.access",
];

const updateNode = (principal: Principal) =>
  Effect.flatMap(Authorizer, (authorizer) =>
    authorizer.run(principal, "system.update", {}, () => Effect.succeed({ result: "updated" })),
  );

/** Every membership on the node, as `person role scope`. */
const everyMembership = Effect.map(
  TestAccess.select`
    SELECT username, membership.role_id, scope FROM membership
    JOIN person ON person.id = person_id ORDER BY username, scope`,
  (rows) => rows.map((row) => row.join(" ")),
);

const newcomer = (username: string) =>
  ({ kind: "new", username, password: TestAccess.PASSWORD }) as const;

/** Piper, the node's first admin. */
const piperOf = Effect.fn("piperOf")(function* (admin: Principal) {
  const { value } = yield* People.use((users) => users.list(admin));
  const piper = value.find(({ username }) => username === TestAccess.ADMIN.username);
  if (piper?.nodeMembership === undefined || piper.nodeMembership === null) {
    return yield* Effect.die("piper holds nothing on the node");
  }
  return { id: piper.id, membership: piper.nodeMembership.id };
});

layer(TestStore.platform, { buildPerTest: true })("access/Memberships", (it) => {
  it.effect(
    "keeps built-in roles fixed, and a role to its organisation and what one can hold",
    () =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const roles = yield* Roles;
          const memberships = yield* Memberships;
          const { beta, lena, mia, onBeta, onOrg, onPaper, rookId } =
            yield* TestAccess.community(world);
          const { admin, org } = world;
          const steward = yield* roles.create(admin, NODE, {
            name: "Steward",
            permissions: STEWARD,
          });
          const local = yield* roles.duplicate(mia, org, VIEWER, "Local");
          assert.deepStrictEqual(
            [local.builtIn, local.organisationId, local.permissions],
            [false, org, TestAccess.held(VIEWER)],
          );
          const fixed = { name: "Mine", permissions: STEWARD, revision: 1 };
          yield* answers(conflict(roles.update(admin, org, OPERATOR, fixed)), "built_in_role");
          const deleted = conflict(roles.delete(admin, NODE, Access.NODE_ADMIN_ROLE_ID));
          yield* answers(deleted, "built_in_role");
          yield* refuses(
            "Conflict",
            roles.duplicate(mia, org, OPERATOR, "Owner"),
            roles.create(mia, org, { name: "Local", permissions: [] }),
          );
          yield* refuses(
            "Invalid",
            roles.create(admin, org, { name: "Nodal", permissions: ["node.read"] }),
            roles.update(admin, org, local.id, { ...fixed, permissions: ["people.manage"] }),
          );
          yield* refuses(
            "NotFound",
            roles.duplicate(admin, beta, local.id, "Borrowed"),
            roles.duplicate(admin, org, Access.NODE_ADMIN_ROLE_ID, "Smuggled"),
          );
          yield* refuses(
            "Forbidden",
            roles.list(lena, NODE),
            roles.create(mia, NODE, { name: "Mine", permissions: [] }),
          );
          const grant = (scope: Access.Scope, role: Ids.RoleId) =>
            memberships.grant(admin, { person: rookId, scope, role });
          yield* refuses(
            "NotFound",
            grant(onOrg, Access.NODE_ADMIN_ROLE_ID),
            grant(onPaper, steward.id),
            grant(NODE, local.id),
            grant(onBeta, local.id),
          );
          const names = (home: Ids.OrgId | typeof NODE) =>
            Effect.map(roles.list(admin, home), ({ value }) =>
              value.filter(({ builtIn }) => !builtIn).map(({ name }) => name),
            );
          yield* answers(names(NODE), ["Steward"]);
          const own = yield* names(org);
          assert.sameMembers(own, ["Manager", "Local"]);
        }),
      ),
  );

  it.effect("edits a role only within what its editor holds where it is held, as checks say", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const memberships = yield* Memberships;
        const roles = yield* Roles;
        const { mia, onGames, onLobby } = yield* TestAccess.community(world);
        const { admin, org } = world;
        const keeper = yield* roles.create(admin, org, {
          name: "Keeper",
          permissions: ["servers.custom"],
        });
        const sam = yield* TestAccess.join(admin, "sam", onGames, keeper.id);
        const { invite } = yield* memberships.createInvite(admin, {
          scope: onLobby,
          role: keeper.id,
        });
        const edit = Effect.fn("edit")(function* (permissions: Held, revision: number) {
          const { decisions } = yield* authorizer.evaluate(mia, [
            { action: "role.update", targets: { org, role: keeper.id, permissions } },
          ]);
          const saved = yield* roles
            .update(mia, org, keeper.id, { name: "Builder", permissions, revision })
            .pipe(
              Effect.map((role) => role.permissions),
              Effect.catchTags({
                GrantCeilingExceeded: ({ missing }) =>
                  Effect.as(
                    Effect.sync(() => assert.deepStrictEqual(decisions[0]?.missing, missing)),
                    missing.map((right) =>
                      right.kind === "permission" ? right.permission : right.kind,
                    ),
                  ),
              }),
            );
          return [decisions[0]?.status, saved];
        });

        yield* answers(
          edit(["servers.custom"], 1),
          ["allow", ["servers.custom"]],
          "a rename adds nothing, whatever the role holds",
        );
        const widened: Held = ["console.read", "servers.custom"];
        yield* answers(edit(widened, 2), ["allow", widened]);
        yield* answers(
          edit([...widened, "network.manage"], 3),
          ["deny", ["network.manage", "network.manage"]],
          "for its holder and for the invite that hands it out",
        );
        yield* answers(
          edit(["console.read"], 3),
          ["deny", ["servers.custom"]],
          "nor takes from its holder what she could not give",
        );
        yield* refuses("Conflict", edit(widened, 1));

        const [, events] = yield* publishes(world, edit(widened, 3));
        assert.deepStrictEqual(events, [`rights.changed:${keeper.id}`, "history.appended"]);
        yield* answers(conflict(roles.delete(mia, org, keeper.id)), "role_in_use");
        yield* memberships.remove(admin, sam.membership.id);
        yield* answers(conflict(roles.delete(mia, org, keeper.id)), "role_in_use");
        yield* memberships.withdrawInvite(admin, invite.id);
        yield* roles.delete(mia, org, keeper.id);
      }),
    ),
  );

  it.effect("grants, moves and removes memberships within what the giver holds there", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const { lena, mia, onGames, onLobby, onOrg, onPaper, onWeb, rookId } =
          yield* TestAccess.community(world);
        const { admin } = world;
        const rook = { person: rookId, scope: onPaper, role: OPERATOR };
        yield* refuses("NotFound", memberships.grant(lena, rook));
        // A role on a server of hers is what lets Lena find Rook, who owns another organisation.
        const first = yield* memberships.grant(admin, { ...rook, scope: onLobby, role: VIEWER });
        const [granted, events] = yield* publishes(world, memberships.grant(lena, rook));
        assert.deepStrictEqual(events, [`rights.changed:${granted.id}`, "history.appended"]);

        yield* refuses("Conflict", memberships.grant(lena, { ...rook, role: VIEWER }));
        yield* refuses("Forbidden", memberships.grant(lena, { ...rook, scope: onOrg }));
        yield* refuses("GrantCeilingExceeded", memberships.grant(mia, { ...rook, role: OWNER }));
        yield* memberships.update(lena, granted.id, { role: OWNER });
        yield* refuses(
          "GrantCeilingExceeded",
          memberships.update(mia, granted.id, { role: VIEWER }),
          memberships.update(mia, granted.id, { scope: onOrg }),
        );
        yield* refuses("GrantCeilingExceeded", memberships.remove(mia, granted.id));
        yield* refuses("NotFound", memberships.update(lena, granted.id, { scope: onWeb }));
        yield* refuses("Conflict", memberships.update(lena, granted.id, { scope: onLobby }));
        yield* memberships.update(lena, granted.id, { scope: onGames, role: OPERATOR });

        const listed = (principal: Principal, scope: Access.Scope) =>
          Effect.map(memberships.list(principal, scope), ({ value }) =>
            value.memberships.map(({ person, scope: on }) => `${person.username} ${on}`),
          );
        yield* answers(
          listed(lena, onPaper),
          [`lena ${onGames}`, `mia ${onOrg}`, `piper ${onOrg}`, `rook ${onGames}`],
          "whoever reaches the server from inside its organisation, the node's left to the node",
        );
        const onNode = yield* listed(admin, NODE);
        assert.include(onNode, `piper ${NODE}`);
        yield* memberships.remove(lena, first.id);
        yield* memberships.remove(lena, granted.id);
        yield* refuses("NotFound", memberships.remove(lena, granted.id));
        yield* answers(listed(mia, onOrg), [`lena ${onGames}`, `mia ${onOrg}`, `piper ${onOrg}`]);
      }),
    ),
  );

  it.effect("joins new and existing accounts through single-use invites that end", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const authenticator = yield* Authenticator;
        const { lena, mia, onGames, onLobby, onOrg, rook, rookId } =
          yield* TestAccess.community(world);
        const { org } = world;
        const invite = (scope: Access.TenantScope, role = VIEWER) =>
          Effect.map(memberships.createInvite(lena, { scope, role }), (created) => ({
            id: created.invite.id,
            code: Redacted.make(created.code),
          }));
        yield* refuses(
          "GrantCeilingExceeded",
          memberships.createInvite(mia, { scope: onOrg, role: OWNER }),
        );
        const first = yield* invite(onLobby);
        const forged = Redacted.make(`${first.id}.forged`);
        // A wrong code never tells whether a username is taken.
        yield* refuses("InviteInvalid", memberships.previewInvite(forged));
        yield* refuses(
          "InviteInvalid",
          memberships.acceptInvite(forged, newcomer("kai")),
          memberships.acceptInvite(forged, newcomer("lena")),
        );
        yield* refuses("Conflict", memberships.acceptInvite(first.code, newcomer("lena")));
        const { roleName, scopeName } = yield* memberships.previewInvite(first.code);
        assert.deepStrictEqual([roleName, scopeName], ["Viewer", "xpdustry / games / lobby"]);
        const joined = yield* memberships.acceptInvite(first.code, newcomer("kai"));
        assert.deepStrictEqual([joined.roleId, joined.scope], [VIEWER, onLobby]);
        yield* refuses("InviteInvalid", memberships.acceptInvite(first.code, newcomer("two")));
        yield* authenticator.login("kai", TestAccess.PASSWORD);

        const second = yield* invite(onGames, OPERATOR);
        const agent = yield* TestAccess.agent(rook, []);
        const accept = (principal: Principal) =>
          memberships.acceptInvite(second.code, { kind: "existing", principal });
        yield* refuses("Forbidden", accept(agent));
        const accepted = yield* accept(rook);
        assert.strictEqual(accepted.person.id, rookId);

        const third = yield* invite(onLobby);
        yield* memberships.withdrawInvite(lena, third.id);
        yield* refuses("NotFound", memberships.withdrawInvite(lena, third.id));
        const fourth = yield* invite(onLobby);
        yield* TestClock.adjust("6 days");
        const pending = yield* invite(onLobby);
        yield* memberships.previewInvite(fourth.code);
        yield* TestClock.adjust("1 day");
        yield* refuses(
          "InviteInvalid",
          memberships.acceptInvite(third.code, newcomer("late")),
          memberships.acceptInvite(fourth.code, newcomer("late")),
        );
        yield* answers(
          TestAccess.select`SELECT username FROM person ORDER BY username`,
          [["kai"], ["lena"], ["mia"], ["piper"], ["rook"]],
          "no refused invite left an account behind",
        );

        const states = Effect.map(memberships.invites(mia, org), ({ value }) =>
          value.map(({ id, state }) => `${id} ${state}`),
        );
        const listed = yield* states;
        assert.includeMembers(listed, [
          `${first.id} used`,
          `${third.id} withdrawn`,
          `${fourth.id} expired`,
          `${pending.id} pending`,
        ]);
        yield* refuses("Conflict", memberships.removeInvite(mia, org, pending.id));
        yield* refuses("Forbidden", memberships.removeInvite(lena, org, third.id));
        yield* refuses("NotFound", memberships.removeInvite(world.admin, NODE, third.id));
        yield* memberships.removeInvite(mia, org, third.id);
        const [cleared, events] = yield* publishes(world, memberships.clearInvites(mia, org));
        assert.deepStrictEqual(
          cleared,
          { removed: 5 },
          "with the two that brought Lena and Mia in",
        );
        assert.deepStrictEqual(events, ["resource.changed:null", "history.appended"]);
        yield* answers(states, [`${pending.id} pending`]);
        yield* memberships.previewInvite(pending.code);
      }),
    ),
  );

  it.effect("joins every place of one invite at once, or none once one no longer stands", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const {
          beta,
          lena,
          lenaId,
          lobby,
          onGames,
          onLobby,
          onPaper,
          onSite,
          onWeb,
          rook,
          rookId,
        } = yield* TestAccess.community(world);
        const { admin } = world;
        const invite = (
          by: Principal,
          role: Ids.RoleId,
          ...scopes: ReadonlyArray<Access.TenantScope>
        ) =>
          Effect.map(
            memberships.createInvite(by, {
              scope: onPaper,
              additionalScopes: scopes,
              role,
            }),
            ({ code, invite: { id } }) => ({ id, code: Redacted.make(code) }),
          );
        const away = yield* TestAccess.project(beta, "elsewhere");
        const elsewhere = Access.projectScope(away);
        yield* refuses("NotFound", invite(lena, VIEWER, onSite), invite(admin, VIEWER, elsewhere));
        const onWebToo = yield* memberships.grant(admin, {
          person: lenaId,
          scope: onWeb,
          role: VIEWER,
        });
        yield* refuses("Forbidden", invite(lena, VIEWER, onSite));

        const wide = yield* invite(admin, OPERATOR, onWeb, onLobby);
        const preview = yield* memberships.previewInvite(wide.code);
        assert.deepStrictEqual(preview.additionalScopeNames, [
          "xpdustry / web",
          "xpdustry / games / lobby",
        ]);
        yield* memberships.grant(admin, { person: rookId, scope: onWeb, role: VIEWER });
        const [, events] = yield* publishes(
          world,
          memberships.acceptInvite(wide.code, { kind: "existing", principal: rook }),
        );
        assert.lengthOf(
          events.filter((event) => event.startsWith("rights.changed")),
          3,
        );
        const holding = yield* everyMembership;
        assert.includeMembers(holding, [
          `rook ${OPERATOR} ${onLobby}`,
          `rook ${OPERATOR} ${onPaper}`,
          `rook ${OPERATOR} ${onWeb}`,
        ]);
        yield* refuses("InviteInvalid", memberships.acceptInvite(wide.code, newcomer("kai")));

        yield* memberships.update(admin, onWebToo.id, { role: OWNER });
        const demoted = yield* invite(lena, OPERATOR, onSite);
        const orphaned = yield* invite(admin, VIEWER, onLobby);
        yield* memberships.update(admin, onWebToo.id, { role: VIEWER });
        yield* TestStore.write(
          WriteSql.use((sql) => sql`UPDATE unit SET deleted_at = 1 WHERE id = ${lobby}`),
        );
        const before = yield* everyMembership;
        yield* refuses(
          "InviteInvalid",
          memberships.acceptInvite(demoted.code, newcomer("kai")),
          memberships.acceptInvite(demoted.code, { kind: "existing", principal: rook }),
          memberships.acceptInvite(orphaned.code, newcomer("kai")),
        );
        yield* answers(everyMembership, before);
        yield* answers(TestAccess.select`SELECT id FROM person WHERE username = 'kai'`, []);
        assert.include(before, `lena ${OWNER} ${onGames}`, "Lena still owns the first place");
      }),
    ),
  );

  it.effect(
    "refuses an invite whose maker loses the role while a newcomer's password is hashed",
    () =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const memberships = yield* Memberships;
          const credentials = yield* Credentials;
          const { lena, lenaMembership, onPaper } = yield* TestAccess.community(world);
          const { code } = yield* memberships.createInvite(lena, { scope: onPaper, role: VIEWER });
          const losing = yield* Memberships.pipe(
            Effect.provideService(Credentials, {
              ...credentials,
              hashPassword: (password) =>
                Effect.orDie(memberships.remove(world.admin, lenaMembership)).pipe(
                  Effect.andThen(credentials.hashPassword(password)),
                ),
            }),
          );
          yield* refuses(
            "InviteInvalid",
            losing.acceptInvite(Redacted.make(code), newcomer("kai")),
          );
          const left = yield* everyMembership;
          assert.notInclude(left.join(), "lena", "the loss came before the refusal");
          yield* answers(TestAccess.select`SELECT id FROM person WHERE username = 'kai'`, []);
        }),
      ),
  );

  it.effect("moves nobody out of a place where the mover manages no members", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const { lena, lenaId, onGames, onWeb, rookId } = yield* TestAccess.community(world);
        const { admin } = world;
        // Lena holds all that Rook's role gives there, but not the say over who has it.
        yield* memberships.grant(admin, { person: lenaId, scope: onWeb, role: OPERATOR });
        const held = yield* memberships.grant(admin, {
          person: rookId,
          scope: onWeb,
          role: VIEWER,
        });
        yield* refuses("Forbidden", memberships.update(lena, held.id, { scope: onGames }));
      }),
    ),
  );

  it.effect("hands out and takes back the node's roles within what the giver holds there", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const roles = yield* Roles;
        const { mia, onOrg, rookId } = yield* TestAccess.community(world);
        const { admin } = world;
        const steward = yield* roles.create(admin, NODE, {
          name: "Steward",
          permissions: [...STEWARD, "node.read"],
        });
        const sam = yield* TestAccess.staff(admin, "sam", steward.id);
        const grant = (by: Principal, role: Ids.RoleId) =>
          memberships.grant(by, { person: rookId, scope: NODE, role });
        yield* refuses("Forbidden", grant(mia, Access.NODE_VIEWER_ROLE_ID));
        yield* refuses(
          "GrantCeilingExceeded",
          grant(sam.principal, Access.NODE_OPERATOR_ROLE_ID),
          grant(sam.principal, Access.NODE_ADMIN_ROLE_ID),
        );
        const { id } = yield* grant(sam.principal, Access.NODE_VIEWER_ROLE_ID);
        const promotion = { role: Access.NODE_OPERATOR_ROLE_ID };
        yield* refuses("GrantCeilingExceeded", memberships.update(sam.principal, id, promotion));
        yield* memberships.update(admin, id, promotion);
        yield* refuses("NotFound", memberships.update(admin, id, { scope: onOrg }));
        yield* memberships.remove(sam.principal, id);

        const edit = (permissions: Held, revision: number) =>
          roles.update(sam.principal, NODE, steward.id, { name: "Steward", permissions, revision });
        yield* refuses("GrantCeilingExceeded", edit([...STEWARD, "node.settings"], 1));
        yield* refuses("Forbidden", updateNode(sam.principal));
        yield* roles.update(admin, NODE, steward.id, {
          name: "Steward",
          permissions: [...STEWARD, "node.settings"],
          revision: 1,
        });
        yield* updateNode(sam.principal);
      }),
    ),
  );

  it.effect("keeps the node's last admin, until another holds all of the node", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const users = yield* People;
        const memberships = yield* Memberships;
        const roles = yield* Roles;
        const { admin } = world;
        const piper = yield* piperOf(admin);
        const demotion = { role: Access.NODE_OPERATOR_ROLE_ID };
        const lastAdmin = Effect.gen(function* () {
          const state = Effect.all([world.published, everyMembership], { concurrency: 1 });
          const before = yield* state;
          yield* answers(
            conflict(users.update(admin, piper.id, { disabled: true })),
            "last_node_admin",
          );
          yield* answers(
            conflict(memberships.update(admin, piper.membership, demotion)),
            "last_node_admin",
          );
          yield* answers(conflict(memberships.remove(admin, piper.membership)), "last_node_admin");
          yield* answers(state, before);
          yield* updateNode(admin);
        });
        yield* lastAdmin;

        const root = yield* roles.create(admin, NODE, { name: "Root", permissions: ALL });
        const olga = yield* TestAccess.staff(admin, "olga", root.id);
        const lowered = ALL.filter((id) => id !== "node.access");
        const restored = yield* TestAccess.select`
          SELECT permissions_json FROM role WHERE id = ${root.id}`;
        // By hand: without one permission, and with another twice to make up the count.
        yield* TestStore.write(
          WriteSql.use(
            (sql) => sql`
              UPDATE role SET permissions_json = json_insert(
                (SELECT json_group_array(value) FROM json_each(role.permissions_json)
                  WHERE value <> 'node.access'),
                '$[#]', 'node.read')
              WHERE id = ${root.id}`,
          ),
        );
        yield* lastAdmin;
        yield* TestStore.write(
          WriteSql.use(
            (sql) => sql`
              UPDATE role SET permissions_json = ${String(restored)} WHERE id = ${root.id}`,
          ),
        );

        yield* memberships.update(olga.principal, piper.membership, demotion);
        const lowering = roles.update(olga.principal, NODE, root.id, {
          name: "Root",
          permissions: lowered,
          revision: root.revision,
        });
        yield* answers(conflict(lowering), "last_node_admin");
        yield* memberships.update(olga.principal, piper.membership, {
          role: Access.NODE_ADMIN_ROLE_ID,
        });
        yield* lowering;
        yield* memberships.remove(admin, olga.membership.id);
        yield* lastAdmin;
      }),
    ),
  );

  it.effect("manages people from the node, and lets in only as someone it covers whole", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const users = yield* People;
        const roles = yield* Roles;
        const authenticator = yield* Authenticator;
        const { mia, lenaId, onGames } = yield* TestAccess.community(world);
        const { admin } = world;
        const clerk = yield* roles.create(admin, NODE, {
          name: "Clerk",
          permissions: ["members.manage", "people.manage"],
        });
        const steward = yield* roles.create(admin, NODE, { name: "Steward", permissions: STEWARD });
        const cleo = yield* TestAccess.staff(admin, "cleo", clerk.id);
        const sam = yield* TestAccess.staff(admin, "sam", steward.id);
        const nora = yield* TestAccess.staff(admin, "nora", Access.NODE_ADMIN_ROLE_ID);
        const piper = yield* piperOf(admin);
        const password = Redacted.make("a new passphrase entirely");
        const account = { username: "kim", password: TestAccess.PASSWORD };

        yield* refuses("Forbidden", users.list(mia));
        yield* refuses(
          "Forbidden",
          users.create(mia, account),
          users.resetPassword(mia, lenaId, password),
        );
        const kim = yield* users.create(cleo.principal, account);
        assert.isNull(kim.nodeMembership, "a new account holds nothing");
        yield* refuses("Conflict", users.create(cleo.principal, account));
        yield* refuses("Forbidden", users.resetPassword(cleo.principal, kim.id, password));
        yield* users.resetPassword(sam.principal, kim.id, password);
        yield* authenticator.login("kim", password);

        const beyond = yield* Effect.flip(users.resetPassword(sam.principal, lenaId, password));
        const lacks = beyond._tag === "GrantCeilingExceeded" ? beyond.missing : [];
        assert.deepInclude(lacks, {
          kind: "permission",
          permission: "servers.delete",
          scope: onGames,
        });
        yield* refuses(
          "GrantCeilingExceeded",
          users.resetPassword(sam.principal, piper.id, password),
        );
        yield* users.resetPassword(nora.principal, piper.id, password);
        yield* authenticator.login(TestAccess.ADMIN.username, password);
      }),
    ),
  );
});
