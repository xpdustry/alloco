/**
 * The node's own roles, held on `node` through memberships or taken with an invite, and what
 * `/v1/me` says a credential holds there.
 */
import { Access, type Ids, System } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  as,
  Created,
  harness,
  inviteBob,
  PASSWORD,
  refused,
  type Send,
  signIn,
} from "./TestHttp.ts";

const NONE: Access.Levels = {
  console: "none",
  power: "none",
  data: "none",
  config: "none",
  network: "none",
  access: "none",
  node: "none",
};

const AUDITOR: Access.Levels = { ...NONE, power: "read", network: "read", node: "read" };

const asRole = (
  send: Send,
  path: string,
  cookie: string,
  json: unknown,
  method: "POST" | "PATCH" = "POST",
) =>
  send(path, { method, cookie, json }).pipe(Effect.flatMap((sent) => as(Access.Role)(sent.json)));

const rolesAt = (send: Send, path: string, cookie: string) =>
  send(path, { cookie }).pipe(Effect.flatMap((sent) => as(Access.RoleList)(sent.json)));

const meOf = (send: Send, credential: { readonly cookie?: string; readonly bearer?: string }) =>
  send("/v1/me", credential).pipe(Effect.flatMap((sent) => as(Access.Me)(sent.json)));

const createPerson = (send: Send, cookie: string, username: string) =>
  send("/v1/people", { method: "POST", cookie, json: { username, password: PASSWORD } }).pipe(
    Effect.flatMap((sent) => as(System.Person)(sent.json)),
  );

const grantNode = (send: Send, cookie: string, personId: Ids.PersonId, roleId: Ids.RoleId) =>
  send("/v1/memberships", {
    method: "POST",
    cookie,
    json: { personId, scope: Access.NODE_SCOPE, roleId },
  }).pipe(Effect.flatMap((sent) => as(Access.Membership)(sent.json)));

const NODE_ADMIN = Arr.findFirst(
  Access.BUILT_IN_ROLES,
  (role) => role.id === Access.NODE_ADMIN_ROLE_ID,
).pipe(Option.getOrThrow).levels;

const inviteTo = (send: Send, cookie: string, scope: Access.Scope, roleId: Ids.RoleId) =>
  send("/v1/invites", { method: "POST", cookie, json: { scope, roleId } });

const inviteNode = (send: Send, cookie: string, roleId: Ids.RoleId) =>
  inviteTo(send, cookie, Access.NODE_SCOPE, roleId).pipe(
    Effect.flatMap((sent) => as(Access.InviteCreated)(sent.json)),
  );

const nodeInvites = (send: Send, cookie: string) =>
  send("/v1/node/invites", { cookie }).pipe(
    Effect.flatMap((sent) => as(Access.InviteList)(sent.json)),
    Effect.map((list) => Arr.map(list.invites, (invite) => [invite.id, invite.state] as const)),
  );

const signUp = (send: Send, code: string, username: string) =>
  send("/v1/invites/accept", { method: "POST", json: { code, username, password: PASSWORD } });

layer(TestStore.platform, { buildPerTest: true })("api/NodeRoles", (it) => {
  it.effect("creates, edits and removes the node's own roles, held through memberships", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const cookie = yield* signIn(send);
        const listed = yield* rolesAt(send, "/v1/node/roles", cookie);
        assert.includeMembers(
          Arr.map(listed.roles, (role) => role.id),
          [Access.NODE_ADMIN_ROLE_ID, Access.NODE_OPERATOR_ROLE_ID, Access.NODE_VIEWER_ROLE_ID],
        );

        const auditor = yield* asRole(send, "/v1/node/roles", cookie, {
          name: "Auditor",
          levels: AUDITOR,
        });
        assert.deepInclude(auditor, { organisationId: null, builtIn: false, levels: AUDITOR });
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
        assert.deepStrictEqual((yield* meOf(send, { cookie: bobCookie })).node, AUDITOR);
        yield* answers(send("/v1/node/health", { cookie: bobCookie }), 200);
        yield* answersProblem(
          send("/v1/node/roles", {
            method: "POST",
            cookie: bobCookie,
            json: { name: "Mine", levels: AUDITOR },
          }),
          403,
        );

        const edited = yield* asRole(
          send,
          `/v1/node/roles/${auditor.id}`,
          cookie,
          { name: "Auditor", levels: { ...AUDITOR, node: "none" }, revision: auditor.revision },
          "PATCH",
        );
        assert.strictEqual(edited.levels.node, "none");
        yield* answersProblem(send("/v1/node/health", { cookie: bobCookie }), 403);

        const inUse = yield* refused(
          send(`/v1/node/roles/${auditor.id}`, { method: "DELETE", cookie }),
          409,
        );
        assert.strictEqual(inUse.code, "role_in_use");
        yield* answers(send(`/v1/memberships/${held.id}`, { method: "DELETE", cookie }), 204);
        yield* answers(send(`/v1/node/roles/${auditor.id}`, { method: "DELETE", cookie }), 204);
        const builtIn = yield* refused(
          send(`/v1/node/roles/${Access.NODE_VIEWER_ROLE_ID}`, { method: "DELETE", cookie }),
          409,
        );
        assert.strictEqual(builtIn.code, "built_in_role");
        const after = yield* rolesAt(send, "/v1/node/roles", cookie);
        assert.deepStrictEqual(
          Arr.filter(after.roles, (role) => !role.builtIn).map((role) => role.name),
          ["Watcher"],
        );
      }),
    ),
  );

  it.effect("keeps the Node level and the node's roles out of an organisation's", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const cookie = yield* signIn(send);
        const own = yield* asRole(send, `/v1/orgs/${org}/roles`, cookie, {
          name: "Reach",
          levels: { ...NONE, power: "read", network: "read", node: "full" },
        });
        assert.deepStrictEqual(own.levels, { ...NONE, power: "read", network: "read" });
        const listed = yield* rolesAt(send, `/v1/orgs/${org}/roles`, cookie);
        assert.isTrue(Arr.every(listed.roles, (role) => role.levels.node === "none"));
        assert.notInclude(
          Arr.map(listed.roles, (role) => role.id),
          Access.NODE_ADMIN_ROLE_ID,
        );
      }),
    ),
  );

  it.effect("tells each credential what it holds on the node", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const cookie = yield* signIn(send);
        const admin = yield* meOf(send, { cookie });
        const adminRole = Arr.findFirst(
          Access.BUILT_IN_ROLES,
          (role) => role.id === Access.NODE_ADMIN_ROLE_ID,
        );
        assert.deepStrictEqual(
          admin.node,
          adminRole._tag === "Some" ? adminRole.value.levels : undefined,
        );

        yield* inviteBob(send, cookie, Access.orgScope(org), Access.OWNER_ROLE_ID);
        const bob = yield* signIn(send, "bob");
        assert.deepStrictEqual((yield* meOf(send, { cookie: bob })).node, NONE);

        const token = yield* send("/v1/me/tokens", {
          method: "POST",
          cookie,
          json: {
            name: "reader",
            grants: [{ scope: Access.NODE_SCOPE, category: "node", level: "read" }],
          },
        }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
        // Holding anything on a place brings Power and Network to their floor, read, there.
        assert.deepStrictEqual((yield* meOf(send, { bearer: token.secret })).node, AUDITOR);
      }),
    ),
  );

  it.effect(
    "lets a Node Admin invite a new Node Admin, by a new account or an existing one, and nobody who holds less",
    () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);

          const made = yield* inviteNode(send, cookie, Access.NODE_ADMIN_ROLE_ID);
          assert.deepInclude(made.invite, {
            organisationId: null,
            scope: Access.NODE_SCOPE,
            roleId: Access.NODE_ADMIN_ROLE_ID,
            state: "pending",
          });
          const preview = yield* send(
            `/v1/invites/preview?code=${encodeURIComponent(made.code)}`,
          ).pipe(Effect.flatMap((sent) => as(Access.InvitePreview)(sent.json)));
          assert.deepInclude(preview, {
            organisationName: null,
            roleName: "Node Admin",
            scope: Access.NODE_SCOPE,
            scopeName: null,
          });
          const offered = yield* nodeInvites(send, cookie);
          assert.deepStrictEqual(offered, [[made.invite.id, "pending"]]);

          const joined = yield* signUp(send, made.code, "nora").pipe(
            Effect.flatMap((sent) => as(Access.Membership)(sent.json)),
          );
          assert.deepInclude(joined, {
            scope: Access.NODE_SCOPE,
            roleId: Access.NODE_ADMIN_ROLE_ID,
          });
          const spent = yield* nodeInvites(send, cookie);
          assert.deepStrictEqual(spent, [[made.invite.id, "used"]]);
          yield* answersProblem(signUp(send, made.code, "again"), 404);
          const nora = yield* signIn(send, "nora");
          assert.deepStrictEqual((yield* meOf(send, { cookie: nora })).node, NODE_ADMIN);
          yield* answers(send("/v1/node/health", { cookie: nora }), 200);
          yield* answers(send(`/v1/orgs/${org}`, { cookie: nora }), 200);
          yield* asRole(send, "/v1/node/roles", nora, { name: "Hers", levels: AUDITOR });

          // The new admin hands the same on, to someone who has an account already.
          const olga = yield* createPerson(send, cookie, "olga");
          const second = yield* inviteNode(send, nora, Access.NODE_ADMIN_ROLE_ID);
          const olgaCookie = yield* signIn(send, "olga");
          assert.deepStrictEqual((yield* meOf(send, { cookie: olgaCookie })).node, NONE);
          const taken = yield* send("/v1/me/invites/accept", {
            method: "POST",
            cookie: olgaCookie,
            json: { code: second.code },
          }).pipe(Effect.flatMap((sent) => as(Access.Membership)(sent.json)));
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
            yield* answersProblem(send("/v1/node/invites", { cookie: lesser }), 403);
            yield* answersProblem(
              send(`/v1/invites/${spare.invite.id}`, { method: "DELETE", cookie: lesser }),
              403,
            );
          }

          // Whoever hands out node roles hands out no more than they hold.
          const steward = yield* asRole(send, "/v1/node/roles", cookie, {
            name: "Steward",
            levels: { ...NONE, power: "read", network: "read", access: "full" },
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
            levels: { ...NONE, power: "read", network: "read" },
          });
          yield* answersProblem(inviteTo(send, cookie, Access.NODE_SCOPE, local.id), 404);
          yield* answersProblem(
            inviteTo(send, cookie, Access.orgScope(org), Access.NODE_ADMIN_ROLE_ID),
            404,
          );
        }),
      ),
  );

  it.effect(
    "takes back a node invite with its maker's rights, on withdrawal, and before the last admin's role",
    () =>
      TestLifecycle.world(() =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const first = yield* inviteNode(send, cookie, Access.NODE_ADMIN_ROLE_ID);
          const nora = yield* signUp(send, first.code, "nora").pipe(
            Effect.flatMap((sent) => as(Access.Membership)(sent.json)),
          );
          const noraCookie = yield* signIn(send, "nora");

          // Demoted since, nora no longer covers what her pending invite offers.
          const pending = yield* inviteNode(send, noraCookie, Access.NODE_ADMIN_ROLE_ID);
          yield* answers(
            send(`/v1/memberships/${nora.id}`, {
              method: "PATCH",
              cookie,
              json: { roleId: Access.NODE_VIEWER_ROLE_ID },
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
          yield* answers(
            send(`/v1/invites/${withdrawn.invite.id}`, { method: "DELETE", cookie }),
            204,
          );
          yield* answersProblem(signUp(send, withdrawn.code, "mallory"), 404);
          const listed = yield* nodeInvites(send, cookie);
          assert.deepStrictEqual(
            Arr.filter(listed, ([id]) => id === withdrawn.invite.id),
            [[withdrawn.invite.id, "withdrawn"]],
          );

          // An invite replaces the role its taker held there: never the last admin's.
          const lesser = yield* inviteNode(send, cookie, Access.NODE_VIEWER_ROLE_ID);
          const kept = yield* refused(
            send("/v1/me/invites/accept", { method: "POST", cookie, json: { code: lesser.code } }),
            409,
          );
          assert.strictEqual(kept.code, "last_node_admin");
          assert.deepStrictEqual((yield* meOf(send, { cookie })).node, NODE_ADMIN);
          yield* answers(
            send("/v1/me/invites/accept", {
              method: "POST",
              cookie: noraCookie,
              json: { code: lesser.code },
            }),
            201,
          );
        }),
      ),
  );
});
