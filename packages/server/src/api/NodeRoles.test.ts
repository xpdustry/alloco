/**
 * The node's own roles, held on `node` through memberships or taken with an invite, and what
 * `/v1/me` says a credential holds there.
 */
import { Access, type Ids, System } from "@alloco/contract";
import { Permissions } from "@alloco/contract/pure";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { ADMIN } from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  bodyAs,
  Created,
  inviteBob,
  PASSWORD,
  refused,
  type Send,
  signIn,
  withAdmin,
} from "./TestHttp.ts";

const AUDITOR: ReadonlyArray<Access.Permission> = ["node.read"];
/** What `AUDITOR` holds on the node: `node.read`, and the floor that holding anything there brings. */
const AUDITS: ReadonlyArray<Access.Permission> = ["status.read", "node.read"];

const asRole = (
  send: Send,
  path: string,
  cookie: string,
  json: unknown,
  method: "POST" | "PATCH" = "POST",
) => send(path, { method, cookie, json }).pipe(bodyAs(Access.Role));

const rolesAt = (send: Send, path: string, cookie: string) =>
  send.get(path, cookie).pipe(bodyAs(Access.RoleList));

const meOf = (send: Send, credential: { readonly cookie?: string; readonly bearer?: string }) =>
  send("/v1/me", credential).pipe(bodyAs(Access.Me));

const createPerson = (send: Send, cookie: string, username: string) =>
  send.post("/v1/people", cookie, { username, password: PASSWORD }).pipe(bodyAs(System.Person));

const grantNode = (send: Send, cookie: string, personId: Ids.PersonId, roleId: Ids.RoleId) =>
  send
    .post("/v1/memberships", cookie, { personId, scope: Access.NODE_SCOPE, roleId })
    .pipe(bodyAs(Access.Membership));

/** What a Node Admin holds on the node: every permission there is. */
const NODE_ADMIN = Access.Permission.literals;

const inviteTo = (send: Send, cookie: string, scope: Access.Scope, roleId: Ids.RoleId) =>
  send.post("/v1/invites", cookie, { scope, roleId });

const inviteNode = (send: Send, cookie: string, roleId: Ids.RoleId) =>
  inviteTo(send, cookie, Access.NODE_SCOPE, roleId).pipe(bodyAs(Access.InviteCreated));

const nodeInvites = (send: Send, cookie: string) =>
  send.get("/v1/node/invites", cookie).pipe(
    bodyAs(Access.InviteList),
    Effect.map((list) => Arr.map(list.invites, (invite) => [invite.id, invite.state] as const)),
  );

const signUp = (send: Send, code: string, username: string) =>
  send("/v1/invites/accept", { method: "POST", json: { code, username, password: PASSWORD } });

layer(TestStore.platform, { buildPerTest: true })("api/NodeRoles", (it) => {
  it.effect(
    "creates, edits and removes the node's own roles, held through memberships",
    withAdmin(function* ({ send, cookie }) {
      const listed = yield* rolesAt(send, "/v1/node/roles", cookie);
      assert.includeMembers(
        Arr.map(listed.roles, (role) => role.id),
        [Access.NODE_ADMIN_ROLE_ID, Access.NODE_OPERATOR_ROLE_ID, Access.NODE_VIEWER_ROLE_ID],
      );

      const auditor = yield* asRole(send, "/v1/node/roles", cookie, {
        name: "Auditor",
        permissions: AUDITOR,
      });
      assert.deepInclude(auditor, { organisationId: null, builtIn: false, permissions: AUDITOR });
      const copy = yield* asRole(
        send,
        `/v1/node/roles/${Access.NODE_VIEWER_ROLE_ID}/duplicate`,
        cookie,
        { name: "Watcher" },
      );
      assert.deepInclude(copy, { name: "Watcher", builtIn: false, organisationId: null });

      const bob = yield* createPerson(send, cookie, "bob");
      const held = yield* grantNode(send, cookie, bob.id, auditor.id);
      const bobCookie = yield* signIn(send, "bob");
      assert.deepStrictEqual((yield* meOf(send, { cookie: bobCookie })).node, AUDITS);
      yield* answers(send.get("/v1/node/health", bobCookie), 200);
      yield* answersProblem(
        send.post("/v1/node/roles", bobCookie, { name: "Mine", permissions: AUDITOR }),
        403,
      );

      const edited = yield* asRole(
        send,
        `/v1/node/roles/${auditor.id}`,
        cookie,
        { name: "Auditor", permissions: [], revision: auditor.revision },
        "PATCH",
      );
      assert.deepStrictEqual(edited.permissions, []);
      yield* answersProblem(send.get("/v1/node/health", bobCookie), 403);

      const inUse = yield* refused(send.delete(`/v1/node/roles/${auditor.id}`, cookie), 409);
      assert.strictEqual(inUse.code, "role_in_use");
      yield* answers(send.delete(`/v1/memberships/${held.id}`, cookie), 204);
      yield* answers(send.delete(`/v1/node/roles/${auditor.id}`, cookie), 204);
      const builtIn = yield* refused(
        send.delete(`/v1/node/roles/${Access.NODE_VIEWER_ROLE_ID}`, cookie),
        409,
      );
      assert.strictEqual(builtIn.code, "built_in_role");
      const after = yield* rolesAt(send, "/v1/node/roles", cookie);
      assert.deepStrictEqual(
        Arr.filter(after.roles, (role) => !role.builtIn).map((role) => role.name),
        ["Watcher"],
      );
    }),
  );

  it.effect(
    "keeps the node's permissions and the node's roles out of an organisation's",
    withAdmin(function* ({ send, cookie }, { org }) {
      const reach = yield* refused(
        send.post(`/v1/orgs/${org}/roles`, cookie, {
          name: "Reach",
          permissions: ["files.read", "node.settings", "people.manage"],
        }),
        422,
      );
      assert.strictEqual(reach.code, "invalid_role");
      assert.include(reach.detail, "node.read, node.settings, people.manage");
      yield* answersProblem(
        send.post(`/v1/orgs/${org}/roles`, cookie, { name: "Odd", permissions: ["files.burn"] }),
        400,
      );
      const listed = yield* rolesAt(send, `/v1/orgs/${org}/roles`, cookie);
      assert.isFalse(
        Arr.some(listed.roles, (role) =>
          Arr.some(role.permissions, (id) => Permissions.NODE_ONLY.has(id)),
        ),
      );
      assert.notInclude(
        Arr.map(listed.roles, (role) => role.id),
        Access.NODE_ADMIN_ROLE_ID,
      );
    }),
  );

  it.effect(
    "lists the node's accounts to whoever views its members there, not inside an organisation",
    withAdmin(function* ({ send, cookie }, { org }) {
      const viewer = Access.VIEWER_ROLE_ID;
      yield* inviteBob(send, cookie, Access.orgScope(org), viewer);
      const bob = yield* signIn(send, "bob");
      const refusal = yield* send.get("/v1/people", bob);
      assert.strictEqual(refusal.status, 403);
      assert.deepInclude(refusal.json, {
        missing: [{ kind: "permission", permission: "members.read", scope: Access.NODE_SCOPE }],
      });
      const eve = yield* createPerson(send, cookie, "eve");
      yield* grantNode(send, cookie, eve.id, viewer);
      const people = yield* send
        .get("/v1/people", yield* signIn(send, "eve"))
        .pipe(bodyAs(System.PersonList));
      assert.sameMembers(
        Arr.map(people.people, (each) => each.username),
        [ADMIN.username, "bob", "eve"],
      );
    }),
  );

  it.effect(
    "tells each credential what it holds on the node",
    withAdmin(function* ({ send, cookie }, { org }) {
      const admin = yield* meOf(send, { cookie });
      const adminRole = Arr.findFirst(
        Access.BUILT_IN_ROLES,
        (role) => role.id === Access.NODE_ADMIN_ROLE_ID,
      );
      assert.deepStrictEqual(admin.node, adminRole._tag === "Some" ? NODE_ADMIN : undefined);

      yield* inviteBob(send, cookie, Access.orgScope(org), Access.OWNER_ROLE_ID);
      const bob = yield* signIn(send, "bob");
      assert.deepStrictEqual((yield* meOf(send, { cookie: bob })).node, []);

      const token = yield* send
        .post("/v1/me/tokens", cookie, {
          expiresAt: null,
          name: "reader",
          grants: [{ scope: Access.NODE_SCOPE, permission: "node.read" }],
        })
        .pipe(bodyAs(Created));
      // Holding anything on a place brings Power and Network to their floor, read, there.
      assert.deepStrictEqual((yield* meOf(send, { bearer: token.secret })).node, AUDITS);
    }),
  );

  it.effect(
    "lets a Node Admin invite a new Node Admin, by a new account or an existing one, and nobody who holds less",
    withAdmin(function* ({ send, cookie }, { org }) {
      const made = yield* inviteNode(send, cookie, Access.NODE_ADMIN_ROLE_ID);
      assert.deepInclude(made.invite, {
        organisationId: null,
        scope: Access.NODE_SCOPE,
        roleId: Access.NODE_ADMIN_ROLE_ID,
        state: "pending",
      });
      const preview = yield* send(`/v1/invites/preview?code=${encodeURIComponent(made.code)}`).pipe(
        bodyAs(Access.InvitePreview),
      );
      assert.deepInclude(preview, {
        organisationName: null,
        roleName: "Node Admin",
        scope: Access.NODE_SCOPE,
        scopeName: null,
      });
      const offered = yield* nodeInvites(send, cookie);
      assert.deepStrictEqual(offered, [[made.invite.id, "pending"]]);

      const joined = yield* signUp(send, made.code, "nora").pipe(bodyAs(Access.Membership));
      assert.deepInclude(joined, {
        scope: Access.NODE_SCOPE,
        roleId: Access.NODE_ADMIN_ROLE_ID,
      });
      const spent = yield* nodeInvites(send, cookie);
      assert.deepStrictEqual(spent, [[made.invite.id, "used"]]);
      yield* answersProblem(signUp(send, made.code, "again"), 404);
      const nora = yield* signIn(send, "nora");
      assert.deepStrictEqual((yield* meOf(send, { cookie: nora })).node, NODE_ADMIN);
      yield* answers(send.get("/v1/node/health", nora), 200);
      yield* answers(send.get(`/v1/orgs/${org}`, nora), 200);
      yield* asRole(send, "/v1/node/roles", nora, { name: "Hers", permissions: AUDITOR });

      // The new admin hands the same on, to someone who has an account already.
      const olga = yield* createPerson(send, cookie, "olga");
      const second = yield* inviteNode(send, nora, Access.NODE_ADMIN_ROLE_ID);
      const olgaCookie = yield* signIn(send, "olga");
      assert.deepStrictEqual((yield* meOf(send, { cookie: olgaCookie })).node, []);
      const taken = yield* send
        .post("/v1/me/invites/accept", olgaCookie, { code: second.code })
        .pipe(bodyAs(Access.Membership));
      assert.deepInclude(taken, {
        scope: Access.NODE_SCOPE,
        roleId: Access.NODE_ADMIN_ROLE_ID,
      });
      assert.strictEqual(taken.person.id, olga.id);
      assert.deepStrictEqual((yield* meOf(send, { cookie: olgaCookie })).node, NODE_ADMIN);

      // Neither a Node Operator nor an organisation's Owner hands out anything on the node.
      const otto = yield* createPerson(send, cookie, "otto");
      yield* grantNode(send, cookie, otto.id, Access.NODE_OPERATOR_ROLE_ID);
      const ottoCookie = yield* signIn(send, "otto");
      yield* inviteBob(send, cookie, Access.orgScope(org), Access.OWNER_ROLE_ID);
      const bob = yield* signIn(send, "bob");
      const spare = yield* inviteNode(send, cookie, Access.NODE_VIEWER_ROLE_ID);
      for (const lesser of [ottoCookie, bob]) {
        for (const role of [Access.NODE_ADMIN_ROLE_ID, Access.NODE_VIEWER_ROLE_ID]) {
          yield* answersProblem(inviteTo(send, lesser, Access.NODE_SCOPE, role), 403);
        }
        yield* answersProblem(send.get("/v1/node/invites", lesser), 403);
        yield* answersProblem(send.delete(`/v1/invites/${spare.invite.id}`, lesser), 403);
      }

      // Whoever hands out node roles hands out no more than they hold.
      const steward = yield* asRole(send, "/v1/node/roles", cookie, {
        name: "Steward",
        permissions: ["shares.manage", "roles.manage", "people.impersonate", "node.access"],
      });
      const sam = yield* createPerson(send, cookie, "sam");
      yield* grantNode(send, cookie, sam.id, steward.id);
      const samCookie = yield* signIn(send, "sam");
      yield* answersProblem(
        inviteTo(send, samCookie, Access.NODE_SCOPE, Access.NODE_ADMIN_ROLE_ID),
        403,
      );
      const stewards = yield* inviteNode(send, samCookie, steward.id);
      assert.strictEqual(stewards.invite.roleId, steward.id);

      // A role is offered where it can be held: an organisation's on none of the node, the
      // node's own in no organisation.
      const local = yield* asRole(send, `/v1/orgs/${org}/roles`, cookie, {
        name: "Local",
        permissions: [],
      });
      yield* answersProblem(inviteTo(send, cookie, Access.NODE_SCOPE, local.id), 404);
      yield* answersProblem(
        inviteTo(send, cookie, Access.orgScope(org), Access.NODE_ADMIN_ROLE_ID),
        404,
      );
    }),
  );

  it.effect(
    "takes back a node invite with its maker's rights, on withdrawal, and before the last admin's role",
    withAdmin(function* ({ send, cookie }) {
      const first = yield* inviteNode(send, cookie, Access.NODE_ADMIN_ROLE_ID);
      const nora = yield* signUp(send, first.code, "nora").pipe(bodyAs(Access.Membership));
      const noraCookie = yield* signIn(send, "nora");

      // Demoted since, nora no longer covers what her pending invite offers.
      const pending = yield* inviteNode(send, noraCookie, Access.NODE_ADMIN_ROLE_ID);
      yield* answers(
        send.patch(`/v1/memberships/${nora.id}`, cookie, {
          roleId: Access.NODE_VIEWER_ROLE_ID,
        }),
        200,
      );
      yield* answersProblem(signUp(send, pending.code, "mallory"), 404);
      yield* answersProblem(
        send("/v1/auth/login", {
          method: "POST",
          json: { username: "mallory", password: PASSWORD },
        }),
        401,
      );

      const withdrawn = yield* inviteNode(send, cookie, Access.NODE_ADMIN_ROLE_ID);
      yield* answers(send.delete(`/v1/invites/${withdrawn.invite.id}`, cookie), 204);
      yield* answersProblem(signUp(send, withdrawn.code, "mallory"), 404);
      const listed = yield* nodeInvites(send, cookie);
      assert.deepStrictEqual(
        Arr.filter(listed, ([id]) => id === withdrawn.invite.id),
        [[withdrawn.invite.id, "withdrawn"]],
      );

      // An invite replaces the role its taker held there: never the last admin's.
      const lesser = yield* inviteNode(send, cookie, Access.NODE_VIEWER_ROLE_ID);
      const kept = yield* refused(
        send.post("/v1/me/invites/accept", cookie, { code: lesser.code }),
        409,
      );
      assert.strictEqual(kept.code, "last_node_admin");
      assert.deepStrictEqual((yield* meOf(send, { cookie })).node, NODE_ADMIN);
      yield* answers(send.post("/v1/me/invites/accept", noraCookie, { code: lesser.code }), 201);
    }),
  );
});
