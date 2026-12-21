/**
 * The node as a place: its roles, the memberships held on it, the people it manages, its last
 * admin, and the tokens that act on it.
 */
import { Access, Ids } from "@alloco/contract";
import { Permissions } from "@alloco/contract/pure";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import * as TestStore from "#store/TestStore.ts";

import { Authenticator } from "./Authenticator.ts";
import { Authorizer } from "./Authorizer.ts";
import { Memberships } from "./Memberships.ts";
import { Organisations } from "./Organisations.ts";
import type { Principal } from "./PrincipalLoader.ts";
import { Roles } from "./Roles.ts";
import * as TestAccess from "./TestAccess.ts";
import { Tokens } from "./Tokens.ts";
import { Users } from "./Users.ts";

const { refusal } = TestAccess;
const NODE = Access.NODE_SCOPE;

type Held = ReadonlyArray<Access.Permission>;

/** What a role holds once stored: each with all it includes, in catalog order. */
const stored = (held: Held) => Permissions.sorted(Permissions.closed(held));

/** Manages the node's people and nothing else. */
const STEWARD: Held = stored([
  "members.manage",
  "roles.manage",
  "shares.manage",
  "people.manage",
  "people.impersonate",
  "node.access",
]);
/** Everything a Node Admin holds, in a role the node owns. */
const ROOT: Held = stored(Permissions.PERMISSION_IDS);
/** All of the node itself, its accounts and access apart. */
const NODE_ALL: Held = [
  "node.read",
  "node.orgs",
  "node.orgs.delete",
  "node.recipes",
  "node.operate",
  "node.settings",
];
const minus = (held: Held, ...taken: Held): Held =>
  Arr.filter(held, (id) => !Arr.contains(taken, id));

/** The code a refusal carries: a conflict's own, or the error's tag. */
const coded = <A, E extends { readonly _tag: string }, R>(call: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(call), (error) =>
    error._tag === "Conflict" && "code" in error ? `Conflict ${String(error.code)}` : error._tag,
  );

const run = (principal: Principal, action: "system.update" | "person.list") =>
  Effect.flatMap(Authorizer, (authorizer) =>
    authorizer.run(principal, action, {}, () => Effect.succeed({ result: "ran" })),
  );

const login = (username: string) =>
  Effect.map(
    Effect.flatMap(Authenticator, (authenticator) =>
      authenticator.login(username, TestAccess.PASSWORD),
    ),
    (session) => session.principal,
  );

/** Piper, the node's first admin, as people see her. */
const piperOf = Effect.fn("piperOf")(function* (admin: Principal) {
  const users = yield* Users;
  const { value: people } = yield* users.list(admin);
  const piper = Arr.findFirst(people, (person) => person.username === TestAccess.ADMIN.username);
  assert.isTrue(piper._tag === "Some");
  if (piper._tag === "None" || piper.value.nodeMembership === null) {
    return yield* Effect.die("piper holds nothing on the node");
  }
  return { id: piper.value.id, membership: piper.value.nodeMembership.id };
});

const rightsChanges = (events: ReadonlyArray<string>) =>
  Arr.filter(events, (event) => Str.startsWith("rights.changed:")(event));

layer(TestStore.platform, { buildPerTest: true })("access/NodeAccess", (it) => {
  it.effect(
    "holds on the node only roles no organisation owns, and none holding a node permission inside one",
    () =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const roles = yield* Roles;
          const memberships = yield* Memberships;
          const organisations = yield* Organisations;
          const users = yield* Users;
          const { admin, org } = world;
          const beta = yield* organisations.create(admin, {
            name: "beta",
            budget: TestAccess.BUDGET,
          });
          const kim = yield* users.create(admin, {
            username: "kim",
            password: TestAccess.PASSWORD,
          });
          const games = yield* TestAccess.project(org, "games");
          const server = yield* TestAccess.unit(games, "paper");
          const nodal = yield* refusal(
            roles.create(admin, org, { name: "Local", permissions: ROOT }),
          );
          const local = yield* roles.create(admin, org, {
            name: "Local",
            permissions: minus(
              Permissions.sorted(Permissions.closedInTenant(ROOT)),
              "members.manage",
              "roles.manage",
              "shares.manage",
            ),
          });
          const steward = yield* roles.create(admin, NODE, {
            name: "Steward",
            permissions: STEWARD,
          });
          const grant = (scope: Access.Scope, role: Ids.RoleId) =>
            refusal(memberships.grant(admin, { person: kim.id, scope, role }));

          const refused = yield* Effect.all(
            [
              grant(Access.orgScope(org), Access.NODE_ADMIN_ROLE_ID),
              grant(Access.unitScope(server), Access.NODE_VIEWER_ROLE_ID),
              grant(NODE, local.id),
              grant(Access.orgScope(beta.id), local.id),
              grant(Access.orgScope(org), steward.id),
            ],
            { concurrency: 1 },
          );
          const onNode = yield* memberships.grant(admin, {
            person: kim.id,
            scope: NODE,
            role: steward.id,
          });
          const tenantOnNode = yield* memberships.update(admin, onNode.id, {
            role: Access.VIEWER_ROLE_ID,
          });
          const { value: nodeRoles } = yield* roles.list(admin, NODE);
          const { value: orgRoles } = yield* roles.list(admin, org);

          assert.deepStrictEqual(refused, [
            "NotFound",
            "NotFound",
            "NotFound",
            "NotFound",
            "NotFound",
          ]);
          assert.strictEqual(nodal, "Invalid", "an organisation's role holds nothing of the node");
          assert.deepStrictEqual(
            [
              local.organisationId,
              Arr.some(local.permissions, (id) => Permissions.NODE_ONLY.has(id)),
            ],
            [org, false],
          );
          assert.deepStrictEqual(
            [steward.organisationId, steward.builtIn, steward.permissions],
            [null, false, STEWARD],
          );
          assert.deepStrictEqual(
            [tenantOnNode.scope, tenantOnNode.roleId],
            [NODE, Access.VIEWER_ROLE_ID],
            "a built-in role holding nothing of the node is held on the node too: in every organisation",
          );
          assert.deepStrictEqual(
            Arr.map(nodeRoles, ({ builtIn, holders, name }) => [name, builtIn, holders]),
            [
              ["Owner", true, 0],
              ["Host", true, 0],
              ["Operator", true, 0],
              ["Viewer", true, 1],
              ["Node Admin", true, 1],
              ["Node Operator", true, 0],
              ["Node Viewer", true, 0],
              ["Steward", false, 0],
            ],
            "every built-in role and the node's own, counted where they are held on the node",
          );
          assert.deepStrictEqual(
            Arr.map(orgRoles, ({ name }) => name),
            ["Owner", "Host", "Operator", "Viewer", "Local"],
          );
        }),
      ),
  );

  it.effect(
    "keeps the node's own roles to access to the node, and under their editors' ceilings",
    () =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const roles = yield* Roles;
          const memberships = yield* Memberships;
          const { admin, org } = world;
          const lena = yield* TestAccess.join(
            admin,
            "lena",
            Access.orgScope(org),
            Access.OWNER_ROLE_ID,
          );
          const operator = yield* TestAccess.staff(admin, "otto", Access.NODE_OPERATOR_ROLE_ID);
          const deputyRole = yield* roles.create(admin, NODE, {
            name: "Deputy",
            permissions: [...STEWARD, "node.orgs", "node.recipes", "node.operate"],
          });
          const dana = yield* TestAccess.staff(admin, "dana", deputyRole.id);
          const watch = yield* roles.duplicate(
            dana.principal,
            NODE,
            Access.NODE_VIEWER_ROLE_ID,
            "Watch",
          );
          const kept = yield* TestAccess.staff(admin, "wade", watch.id);

          const outsiders = yield* Effect.all(
            [
              refusal(roles.list(lena.principal, NODE)),
              refusal(roles.create(lena.principal, NODE, { name: "Mine", permissions: STEWARD })),
              refusal(roles.list(operator.principal, NODE)),
              refusal(
                roles.create(operator.principal, NODE, { name: "Mine", permissions: STEWARD }),
              ),
              refusal(roles.duplicate(admin, org, Access.NODE_ADMIN_ROLE_ID, "Smuggled")),
            ],
            { concurrency: 1 },
          );
          const builtIn = yield* Effect.all(
            [
              coded(
                roles.update(admin, NODE, Access.NODE_VIEWER_ROLE_ID, {
                  name: "Node Viewer",
                  permissions: STEWARD,
                  revision: 1,
                }),
              ),
              coded(roles.delete(admin, NODE, Access.NODE_ADMIN_ROLE_ID)),
            ],
            { concurrency: 1 },
          );
          const before = yield* world.published;
          const within = yield* roles.update(dana.principal, NODE, watch.id, {
            name: "Watch",
            permissions: [...watch.permissions, "node.orgs", "node.recipes", "node.operate"],
            revision: watch.revision,
          });
          const after = yield* world.published;
          const beyond = yield* Effect.flip(
            roles.update(dana.principal, NODE, watch.id, {
              name: "Watch",
              permissions: [...watch.permissions, ...NODE_ALL],
              revision: within.revision,
            }),
          );
          const raised = yield* roles.update(admin, NODE, watch.id, {
            name: "Watch",
            permissions: [...watch.permissions, ...NODE_ALL],
            revision: within.revision,
          });
          const wadeUpdates = yield* run(kept.principal, "system.update");
          const held = yield* coded(roles.delete(admin, NODE, watch.id));
          yield* memberships.remove(admin, kept.membership.id);
          yield* roles.delete(admin, NODE, watch.id);
          const { value: listed } = yield* roles.list(admin, NODE);

          assert.deepStrictEqual(outsiders, [
            "Forbidden",
            "Forbidden",
            "Forbidden",
            "Forbidden",
            "NotFound",
          ]);
          assert.deepStrictEqual(builtIn, ["Conflict built_in_role", "Conflict built_in_role"]);
          assert.deepStrictEqual(
            [watch.organisationId, watch.builtIn, watch.permissions],
            [null, false, ["node.read"]],
          );
          assert.deepStrictEqual(TestAccess.accessChanges(before, after), [
            `rights.changed:${watch.id}`,
            `rights.changed:${watch.id}`,
            "history.appended",
          ]);
          assert.deepStrictEqual(
            beyond._tag === "GrantCeilingExceeded" ? beyond.missing : beyond._tag,
            [
              { kind: "permission", permission: "node.orgs.delete", scope: NODE },
              { kind: "permission", permission: "node.settings", scope: NODE },
            ],
            "she raises it no higher than she holds where it is held",
          );
          assert.isTrue(raised.permissions.includes("node.settings"));
          assert.strictEqual(
            wadeUpdates,
            "ran",
            "whoever holds it holds the new permissions at once",
          );
          assert.strictEqual(held, "Conflict role_in_use");
          assert.isFalse(Arr.some(listed, ({ id }) => id === watch.id));
        }),
      ),
  );

  it.effect("lists a place's own roles in the order they were made, whatever their IDs", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        // Short IDs from a scrambled counter: the earlier role's ID sorts last.
        yield* TestStore.write(
          SqlClient.SqlClient.use(
            (sql) => sql`
              INSERT INTO role (id, organisation_id, name, permissions_json, created_at, updated_at)
              VALUES ('rol_zt9k7m', ${org}, 'First', '["console.read"]', 1, 1),
                ('rol_0k7m4t', ${org}, 'Second', '["console.read"]', 2, 2)
            `,
          ),
        );
        const { value: listed } = yield* Effect.flatMap(Roles, (roles) => roles.list(admin, org));
        const own = Arr.filter(listed, (role) => !role.builtIn);
        assert.deepStrictEqual(
          Arr.map(own, (role) => role.name),
          ["First", "Second"],
        );
      }),
    ),
  );

  it.effect("grants, moves and removes roles on the node within what the giver holds there", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const roles = yield* Roles;
        const users = yield* Users;
        const { admin, org } = world;
        const lena = yield* TestAccess.join(
          admin,
          "lena",
          Access.orgScope(org),
          Access.OWNER_ROLE_ID,
        );
        const steward = yield* roles.create(admin, NODE, {
          name: "Steward",
          permissions: [...STEWARD, "node.read"],
        });
        const sam = yield* TestAccess.staff(admin, "sam", steward.id);
        const kim = yield* users.create(admin, { username: "kim", password: TestAccess.PASSWORD });
        const grant = (by: Principal, role: Ids.RoleId) =>
          memberships.grant(by, { person: kim.id, scope: NODE, role });

        const byTenant = yield* Effect.flip(grant(lena.principal, Access.NODE_VIEWER_ROLE_ID));
        const aboveSam = yield* Effect.all(
          [
            refusal(grant(sam.principal, Access.NODE_OPERATOR_ROLE_ID)),
            refusal(grant(sam.principal, Access.NODE_ADMIN_ROLE_ID)),
          ],
          { concurrency: 1 },
        );
        const before = yield* world.published;
        const granted = yield* grant(sam.principal, Access.NODE_VIEWER_ROLE_ID);
        const afterGrant = yield* world.published;
        const twice = yield* coded(grant(admin, Access.NODE_OPERATOR_ROLE_ID));
        const promotedBySam = yield* refusal(
          memberships.update(sam.principal, granted.id, { role: Access.NODE_OPERATOR_ROLE_ID }),
        );
        const promoted = yield* memberships.update(admin, granted.id, {
          role: Access.NODE_OPERATOR_ROLE_ID,
        });
        const intoOrg = yield* refusal(
          memberships.update(admin, granted.id, { scope: Access.orgScope(org) }),
        );
        const { value: people } = yield* users.list(admin);
        const {
          value: { memberships: onNode },
        } = yield* memberships.list(sam.principal, NODE);
        const kimSession = yield* login("kim");
        const kimReads = yield* refusal(run(kimSession, "person.list"));
        yield* memberships.remove(sam.principal, granted.id);
        const { value: kimAfter } = yield* users.get(admin, kim.id);

        assert.deepStrictEqual(
          byTenant._tag === "Forbidden" ? byTenant.missing : byTenant._tag,
          [{ kind: "permission", permission: "node.access", scope: NODE }],
          "an organisation's Owner hands out nothing on the node, and is told only what the call takes",
        );
        assert.deepStrictEqual(aboveSam, ["GrantCeilingExceeded", "GrantCeilingExceeded"]);
        assert.deepStrictEqual(
          [granted.scope, granted.roleId, granted.person.id],
          [NODE, Access.NODE_VIEWER_ROLE_ID, kim.id],
        );
        assert.deepStrictEqual(TestAccess.accessChanges(before, afterGrant), [
          `rights.changed:${granted.id}`,
          `rights.changed:${granted.id}`,
          "history.appended",
        ]);
        assert.strictEqual(twice, "Conflict already_exists", "one role per person on the node");
        assert.strictEqual(promotedBySam, "GrantCeilingExceeded");
        assert.strictEqual(promoted.roleId, Access.NODE_OPERATOR_ROLE_ID);
        assert.strictEqual(intoOrg, "NotFound", "a Node role is held on the node only");
        assert.sameDeepMembers(
          Arr.map(people, ({ nodeMembership, username }) => [
            username,
            nodeMembership?.roleId ?? null,
          ]),
          [
            ["piper", Access.NODE_ADMIN_ROLE_ID],
            ["lena", null],
            ["sam", steward.id],
            ["kim", Access.NODE_OPERATOR_ROLE_ID],
          ],
        );
        assert.deepStrictEqual(
          Arr.map(
            Arr.filter(onNode, ({ scope }) => scope === NODE),
            ({ person, roleId }) => [person.username, roleId],
          ),
          [
            ["kim", Access.NODE_OPERATOR_ROLE_ID],
            ["piper", Access.NODE_ADMIN_ROLE_ID],
            ["sam", steward.id],
          ],
        );
        assert.strictEqual(
          kimReads,
          "Forbidden",
          "operating the node is no access to its accounts",
        );
        assert.isNull(
          kimAfter.nodeMembership,
          "access to the node takes back what it may not hand out",
        );
      }),
    ),
  );

  it.effect("keeps the node's last admin: no disabling, demoting or removing them", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const users = yield* Users;
        const memberships = yield* Memberships;
        const { admin } = world;
        const piper = yield* piperOf(admin);
        const before = yield* world.published;
        const refused = yield* Effect.all(
          [
            coded(users.update(admin, piper.id, { disabled: true })),
            coded(
              memberships.update(admin, piper.membership, { role: Access.NODE_OPERATOR_ROLE_ID }),
            ),
            coded(memberships.remove(admin, piper.membership)),
          ],
          { concurrency: 1 },
        );
        const after = yield* world.published;
        const { value: still } = yield* users.get(admin, piper.id);
        const updates = yield* run(admin, "system.update");

        assert.deepStrictEqual(
          refused,
          Arr.map(Arr.range(1, 3), () => "Conflict last_node_admin"),
        );
        assert.deepStrictEqual(
          [still.disabled, still.nodeMembership],
          [false, { id: piper.membership, roleId: Access.NODE_ADMIN_ROLE_ID }],
          "each change was rolled back whole",
        );
        assert.deepStrictEqual(after, before, "and published nothing");
        assert.strictEqual(updates, "ran", "her session and her rights are intact");
      }),
    ),
  );

  it.effect(
    "counts a permission named twice in a hand-edited role once, keeping the last admin",
    () =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const memberships = yield* Memberships;
          const roles = yield* Roles;
          const { admin } = world;
          const piper = yield* piperOf(admin);
          const forged = yield* roles.create(admin, NODE, { name: "Forged", permissions: ROOT });
          yield* TestAccess.staff(admin, "olga", forged.id);
          // By hand: without node.access, and with node.read twice to make up the count.
          yield* TestStore.write(
            SqlClient.SqlClient.use(
              (sql) => sql`
            UPDATE role SET permissions_json = json_insert(
              (SELECT json_group_array(value) FROM json_each(role.permissions_json)
                WHERE value <> 'node.access'),
              '$[#]', 'node.read')
            WHERE id = ${forged.id}
          `,
            ),
          );

          const removed = yield* coded(memberships.remove(admin, piper.membership));

          assert.strictEqual(removed, "Conflict last_node_admin");
        }),
      ),
  );

  it.effect("lets a node admin step down once another holds every node and access permission", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const users = yield* Users;
        const memberships = yield* Memberships;
        const roles = yield* Roles;
        const authenticator = yield* Authenticator;
        const { admin } = world;
        const piper = yield* piperOf(admin);
        const root = yield* roles.create(admin, NODE, { name: "Root", permissions: ROOT });
        const olga = yield* TestAccess.staff(admin, "olga", root.id);

        const disabled = yield* users.update(olga.principal, piper.id, { disabled: true });
        const enabled = yield* users.update(olga.principal, piper.id, { disabled: false });
        const piperAgain = (yield* authenticator.login(
          TestAccess.ADMIN.username,
          TestAccess.PASSWORD,
        )).principal;
        const demoted = yield* memberships.update(olga.principal, piper.membership, {
          role: Access.NODE_VIEWER_ROLE_ID,
        });
        const lowerRoot = (revision: number) =>
          roles.update(olga.principal, NODE, root.id, {
            name: "Root",
            permissions: minus(ROOT, "people.impersonate", "node.access"),
            revision,
          });
        const lastByRole = yield* coded(lowerRoot(root.revision));
        const { value: rootAfter } = yield* roles.list(olga.principal, NODE);
        yield* memberships.update(olga.principal, piper.membership, {
          role: Access.NODE_ADMIN_ROLE_ID,
        });
        const lowered = yield* lowerRoot(root.revision);
        const olgaUpdates = yield* run(olga.principal, "system.update");
        yield* memberships.remove(piperAgain, olga.membership.id);
        const removed = yield* coded(memberships.remove(piperAgain, piper.membership));

        assert.deepStrictEqual([disabled.disabled, enabled.disabled], [true, false]);
        assert.strictEqual(demoted.roleId, Access.NODE_VIEWER_ROLE_ID);
        assert.strictEqual(
          lastByRole,
          "Conflict last_node_admin",
          "nobody would hold both any more",
        );
        assert.deepStrictEqual(
          Arr.map(
            Arr.filter(rootAfter, ({ id }) => id === root.id),
            (role) => [role.permissions.includes("node.access"), role.revision],
          ),
          [[true, root.revision]],
          "the role edit was rolled back",
        );
        assert.isFalse(lowered.permissions.includes("node.access"));
        assert.strictEqual(olgaUpdates, "ran", "the node's own permissions alone still update it");
        assert.strictEqual(removed, "Conflict last_node_admin");
      }),
    ),
  );

  it.effect(
    "manages people with access permissions on the node, and resets only passwords it covers",
    () =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const users = yield* Users;
          const roles = yield* Roles;
          const authenticator = yield* Authenticator;
          const { admin, org } = world;
          const lena = yield* TestAccess.join(
            admin,
            "lena",
            Access.orgScope(org),
            Access.OWNER_ROLE_ID,
          );
          const clerk = yield* roles.create(admin, NODE, {
            name: "Clerk",
            permissions: ["members.manage", "roles.manage", "shares.manage", "people.manage"],
          });
          const steward = yield* roles.create(admin, NODE, {
            name: "Steward",
            permissions: STEWARD,
          });
          const cleo = yield* TestAccess.staff(admin, "cleo", clerk.id);
          const sam = yield* TestAccess.staff(admin, "sam", steward.id);
          const nora = yield* TestAccess.staff(admin, "nora", Access.NODE_ADMIN_ROLE_ID);
          const piper = yield* piperOf(admin);
          const newPassword = Redacted.make("a new passphrase entirely");

          const tenant = yield* Effect.all(
            [
              refusal(users.list(lena.principal)),
              refusal(
                users.create(lena.principal, { username: "x", password: TestAccess.PASSWORD }),
              ),
              refusal(users.resetPassword(lena.principal, cleo.person.id, newPassword)),
            ],
            { concurrency: 1 },
          );
          const kim = yield* users.create(cleo.principal, {
            username: "kim",
            password: TestAccess.PASSWORD,
          });
          const taken = yield* coded(
            users.create(cleo.principal, { username: "kim", password: TestAccess.PASSWORD }),
          );
          const clerkResets = yield* refusal(
            users.resetPassword(cleo.principal, kim.id, newPassword),
          );
          yield* users.resetPassword(sam.principal, kim.id, newPassword);
          const samResets = yield* Effect.all(
            [
              Effect.flip(users.resetPassword(sam.principal, lena.person.id, newPassword)),
              Effect.flip(users.resetPassword(sam.principal, piper.id, newPassword)),
            ],
            { concurrency: 1 },
          );
          yield* users.resetPassword(nora.principal, piper.id, newPassword);
          const piperSignsIn = yield* authenticator.login(TestAccess.ADMIN.username, newPassword);

          assert.deepStrictEqual(tenant, ["Forbidden", "Forbidden", "Forbidden"]);
          assert.deepStrictEqual(
            [kim.username, kim.nodeMembership, kim.disabled],
            ["kim", null, false],
            "a new account holds nothing",
          );
          assert.strictEqual(taken, "Conflict already_exists");
          assert.strictEqual(clerkResets, "Forbidden", "a reset takes impersonating on the node");
          const [overLena, overPiper] = Arr.map(samResets, (error) =>
            error._tag === "GrantCeilingExceeded"
              ? Arr.map(error.missing, (right) =>
                  right.kind === "permission" ? `${right.permission}:${right.scope}` : right.kind,
                )
              : [error._tag],
          );
          // The console, power, files and backups, settings and servers, and the network.
          const tenantOwner = (scope: string) =>
            Arr.map(
              [
                "console.read",
                "console.send",
                "console.exec",
                "power.control",
                "power.update",
                "files.read",
                "files.write",
                "backups.manage",
                "volumes.manage",
                "volumes.delete",
                "settings.read",
                "settings.write",
                "servers.create",
                "servers.custom",
                "servers.delete",
                "projects.manage",
                "org.manage",
                "network.manage",
                "network.forward",
              ],
              (permission) => `${permission}:${scope}`,
            );
          const nodeHeld = Arr.map(
            [
              "node.read",
              "node.orgs",
              "node.orgs.delete",
              "node.recipes",
              "node.operate",
              "node.settings",
            ],
            (permission) => `${permission}:node`,
          );
          assert.deepStrictEqual(
            overLena,
            tenantOwner(Access.orgScope(org)),
            "a new password lets in as them: the resetter covers all they hold",
          );
          assert.sameMembers(overPiper ?? [], [
            ...tenantOwner(NODE),
            ...nodeHeld,
            ...tenantOwner(Access.orgScope(org)),
          ]);
          assert.strictEqual(piperSignsIn.person.username, TestAccess.ADMIN.username);
        }),
      ),
  );

  it.effect("ends every session and token of a person who is disabled", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const users = yield* Users;
        const authenticator = yield* Authenticator;
        const { admin, org } = world;
        const lena = yield* TestAccess.join(
          admin,
          "lena",
          Access.orgScope(org),
          Access.OWNER_ROLE_ID,
        );
        const agent = yield* TestAccess.agent(lena.principal, [
          { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
        ]);
        const before = yield* world.published;
        const disabled = yield* users.update(admin, lena.person.id, { disabled: true });
        const after = yield* world.published;
        const refused = yield* Effect.all(
          [
            refusal(authenticator.login("lena", TestAccess.PASSWORD)),
            refusal(
              Effect.flatMap(Authorizer, (authorizer) =>
                authorizer.read(lena.principal, () => Effect.void),
              ),
            ),
            refusal(
              Effect.flatMap(Authorizer, (authorizer) => authorizer.read(agent, () => Effect.void)),
            ),
          ],
          { concurrency: 1 },
        );
        yield* users.update(admin, lena.person.id, { disabled: false });
        const back = yield* authenticator.login("lena", TestAccess.PASSWORD);
        const ended = yield* TestAccess.select`
          SELECT (SELECT count(*) FROM session WHERE id = ${lena.principal.id} AND revoked_at IS NULL),
            (SELECT count(*) FROM token WHERE id = ${agent.id} AND revoked_at IS NULL)
        `;

        assert.deepStrictEqual([disabled.disabled, disabled.activeSessionCount], [true, 0]);
        assert.deepStrictEqual(rightsChanges(TestAccess.since(before, after)), [
          `rights.changed:${lena.person.id}`,
        ]);
        assert.deepStrictEqual(refused, [
          "InvalidCredentials",
          "Unauthenticated",
          "Unauthenticated",
        ]);
        assert.strictEqual(back.person.id, lena.person.id);
        assert.deepStrictEqual(ended, [[0, 0]], "re-enabling brings back neither");
      }),
    ),
  );

  it.effect(
    "mints and edits tokens of role and permission grants, within what their owner holds",
    () =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const tokens = yield* Tokens;
          const { admin, org } = world;
          const lena = yield* TestAccess.join(
            admin,
            "lena",
            Access.orgScope(org),
            Access.OWNER_ROLE_ID,
          );
          const orgScope = Access.orgScope(org);
          const beyond = yield* Effect.all(
            [
              refusal(
                tokens.mint(lena.principal, {
                  expiresAt: null,
                  name: "n",
                  grants: [{ scope: NODE, permission: "node.read" }],
                }),
              ),
              refusal(
                tokens.mint(lena.principal, {
                  expiresAt: null,
                  name: "n",
                  grants: [{ scope: NODE, roleId: Access.NODE_VIEWER_ROLE_ID }],
                }),
              ),
              refusal(
                tokens.mint(lena.principal, {
                  expiresAt: null,
                  name: "n",
                  // Held in her organisation, asked on the whole node.
                  grants: [{ scope: NODE, permission: "power.control" }],
                }),
              ),
            ],
            { concurrency: 1 },
          );
          const minted = yield* tokens.mint(lena.principal, {
            expiresAt: null,
            name: "deployer",
            grants: [
              { scope: orgScope, roleId: Access.VIEWER_ROLE_ID },
              { scope: orgScope, permission: "power.update" },
              { scope: orgScope, permission: "power.control" },
              { scope: orgScope, permission: "power.update" },
            ],
          });
          const agent: Principal = { kind: "token", id: minted.token.id };
          const byToken = yield* Effect.flip(
            tokens.update(agent, minted.token.id, { name: "self" }),
          );
          const before = yield* world.published;
          const replaced = yield* tokens.update(lena.principal, minted.token.id, {
            grants: [{ scope: orgScope, permission: "settings.write" }],
          });
          const after = yield* world.published;
          const widened = yield* refusal(
            tokens.update(lena.principal, minted.token.id, {
              grants: [{ scope: NODE, roleId: Access.NODE_ADMIN_ROLE_ID }],
            }),
          );
          const nodeWide = yield* tokens.mint(admin, {
            expiresAt: null,
            name: "operator",
            grants: [
              { scope: NODE, roleId: Access.NODE_ADMIN_ROLE_ID },
              { scope: NODE, permission: "node.settings" },
            ],
          });
          const decode = Schema.decodeUnknownExit(Access.TokenPermissionGrant);
          const decodeAny = Schema.decodeUnknownExit(Access.TokenGrant);

          assert.deepStrictEqual(beyond, [
            "GrantCeilingExceeded",
            "GrantCeilingExceeded",
            "GrantCeilingExceeded",
          ]);
          assert.deepStrictEqual(
            minted.token.grants,
            [
              { scope: orgScope, roleId: Access.VIEWER_ROLE_ID },
              { scope: orgScope, permission: "power.control" },
              { scope: orgScope, permission: "power.update" },
            ],
            "each permission once on its place, roles first and permissions in catalog order",
          );
          assert.deepStrictEqual(
            byToken._tag === "Forbidden" ? [byToken.reason, byToken.missing] : byToken._tag,
            ["Sign in as a person to do this.", [{ kind: "person" }]],
            "no token widens itself",
          );
          assert.deepStrictEqual(replaced.grants, [
            { scope: orgScope, permission: "settings.write" },
          ]);
          assert.deepStrictEqual(TestAccess.accessChanges(before, after), [
            `rights.changed:${minted.token.id}`,
            "history.appended",
          ]);
          assert.strictEqual(widened, "GrantCeilingExceeded");
          assert.deepStrictEqual(nodeWide.token.grants, [
            { scope: NODE, roleId: Access.NODE_ADMIN_ROLE_ID },
            { scope: NODE, permission: "node.settings" },
          ]);
          assert.isTrue(Exit.isSuccess(decode({ scope: NODE, permission: "node.read" })));
          assert.isTrue(Exit.isFailure(decode({ scope: orgScope, permission: "node.read" })));
          assert.isTrue(
            Exit.isFailure(decodeAny({ scope: orgScope, permission: "people.manage" })),
            "a permission of the node is granted on the node only",
          );
          assert.isTrue(Exit.isFailure(decode({ scope: NODE, permission: "power" })));
        }),
      ),
  );
});
