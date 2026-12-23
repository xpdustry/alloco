import { Access, Catalog } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";

import { ADMIN, NOWHERE } from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answersProblem,
  as,
  bodyAs,
  elsewhere,
  inviteBob,
  jsonText,
  PASSWORD,
  signIn,
  withSeed,
} from "./TestHttp.ts";

layer(TestStore.platform, { buildPerTest: true })("scoped access holders", (it) => {
  describe("GET /v1/memberships?scope=", () => {
    it.effect(
      "lists who holds a role reaching a server or a project, and on what",
      withSeed(function* ({ send, cookie, project, first, second }, { org }) {
        yield* inviteBob(send, cookie, Access.unitScope(first.id));
        const bob = yield* signIn(send, "bob");
        const holders = (scope: Access.Scope, who: string) =>
          send.get(`/v1/memberships?scope=${scope}`, who).pipe(
            bodyAs(Access.MembershipList),
            Effect.map(({ memberships }) =>
              Arr.map(memberships, (held) => [held.person.username, held.scope, held.roleId]),
            ),
          );
        // Ordered by username.
        const admin = [ADMIN.username, Access.NODE_SCOPE, Access.NODE_ADMIN_ROLE_ID];
        const owner = [ADMIN.username, Access.orgScope(org), Access.OWNER_ROLE_ID];
        const viewer = ["bob", Access.unitScope(first.id), Access.VIEWER_ROLE_ID];

        const onFirst = yield* holders(Access.unitScope(first.id), cookie);
        const onSecond = yield* holders(Access.unitScope(second.id), cookie);
        const onProject = yield* holders(Access.projectScope(project.id), cookie);
        const onNode = yield* holders(Access.NODE_SCOPE, cookie);
        const seenByBob = yield* holders(Access.unitScope(first.id), bob);
        assert.deepStrictEqual(onFirst, [viewer, owner], "the node's memberships are the node's");
        assert.deepStrictEqual(onSecond, [owner]);
        assert.deepStrictEqual(onProject, [viewer, owner]);
        assert.deepStrictEqual(onNode, [viewer, admin, owner], "every membership on the node");
        assert.deepStrictEqual(seenByBob, [viewer, owner]);

        yield* answersProblem(
          send.get(`/v1/memberships?scope=${Access.projectScope(project.id)}`, bob),
          403,
        );
        yield* answersProblem(
          send.get(`/v1/memberships?scope=${Access.unitScope(second.id)}`, bob),
          404,
        );
        yield* answersProblem(send.get(`/v1/memberships?scope=${Access.NODE_SCOPE}`, bob), 403);
      }),
    );
  });

  describe("GET /v1/memberships?scope= roles", () => {
    it.effect(
      "names what each listed role gives to whoever reads one project's members, and no other role",
      withSeed(function* ({ send, cookie, project, first }, { org }) {
        const role = (name: string, permissions: ReadonlyArray<Access.Permission>) =>
          send
            .post(`/v1/orgs/${org}/roles`, cookie, { name, permissions })
            .pipe(bodyAs(Access.Role));
        const keeper = yield* role("Keeper", ["members.read", "console.send"]);
        const unused = yield* role("Unused", ["files.read"]);
        const away = yield* role("Away", ["settings.read"]);
        const other = yield* send
          .post(`/v1/orgs/${org}/projects`, cookie, { name: "other" })
          .pipe(bodyAs(Catalog.Project));
        const join = (username: string, scope: Access.Scope, roleId: Access.Role["id"]) =>
          send.post("/v1/invites", cookie, { scope, roleId }).pipe(
            bodyAs(Access.InviteCreated),
            Effect.flatMap((invite) =>
              send("/v1/invites/accept", {
                method: "POST",
                json: { code: invite.code, username, password: PASSWORD },
              }),
            ),
            bodyAs(Access.Membership),
          );
        yield* join("bob", Access.projectScope(project.id), keeper.id);
        yield* join("cid", Access.unitScope(first.id), Access.VIEWER_ROLE_ID);
        yield* join("dot", Access.projectScope(other.id), away.id);
        const bob = yield* signIn(send, "bob");

        const listed = yield* send
          .get(`/v1/memberships?scope=${Access.projectScope(project.id)}`, bob)
          .pipe(bodyAs(Access.MembershipList));
        const byId = new Map(Arr.map(listed.roles, (each) => [each.id, each]));

        assert.deepStrictEqual(
          Arr.sort(
            Arr.map(listed.roles, (each) => each.name),
            Order.String,
          ),
          ["Keeper", "Owner", "Viewer"],
          "the roles of bob, cid and the organisation's owner, and none of the node's",
        );
        assert.deepStrictEqual(byId.get(keeper.id), {
          id: keeper.id,
          name: "Keeper",
          permissions: ["console.read", "console.send", "members.read"],
          builtIn: false,
        });
        assert.strictEqual(byId.get(Access.OWNER_ROLE_ID)?.builtIn, true);
        assert.isFalse(byId.has(unused.id), "a role nobody listed holds");
        assert.isFalse(byId.has(away.id), "a role held only outside the project");
        yield* answersProblem(send.get(`/v1/orgs/${org}/roles`, bob), 403);
      }),
    );
  });

  describe("GET /v1/memberships?scope= places", () => {
    it.effect(
      "names the places its memberships are on to whoever reads one project's members, and no sibling",
      withSeed(function* ({ send, cookie, project, first }, { org }) {
        const keeper = yield* send
          .post(`/v1/orgs/${org}/roles`, cookie, { name: "Keeper", permissions: ["members.read"] })
          .pipe(bodyAs(Access.Role));
        const other = yield* send
          .post(`/v1/orgs/${org}/projects`, cookie, { name: "other" })
          .pipe(bodyAs(Catalog.Project));
        const named = yield* send
          .get(`/v1/orgs/${org}`, cookie)
          .pipe(bodyAs(Access.OrganisationSnapshot));
        yield* inviteBob(send, cookie, Access.projectScope(project.id), keeper.id);
        yield* inviteBob(send, cookie, Access.unitScope(first.id), Access.VIEWER_ROLE_ID, "cid");
        yield* inviteBob(send, cookie, Access.projectScope(other.id), Access.VIEWER_ROLE_ID, "dot");
        const bob = yield* signIn(send, "bob");

        const listed = yield* send
          .get(`/v1/memberships?scope=${Access.projectScope(project.id)}`, bob)
          .pipe(bodyAs(Access.MembershipList));

        const orgName = named.organisation.name;
        assert.deepStrictEqual(
          Arr.sort(
            listed.places,
            Order.mapInput(Order.String, (each: Access.MembershipPlace) => each.scope),
          ),
          [
            {
              scope: Access.orgScope(org),
              kind: "org",
              orgId: org,
              projectId: null,
              path: [orgName],
            },
            {
              scope: Access.projectScope(project.id),
              kind: "project",
              orgId: org,
              projectId: project.id,
              path: [orgName, project.name],
            },
            {
              scope: Access.unitScope(first.id),
              kind: "unit",
              orgId: org,
              projectId: project.id,
              path: [orgName, project.name, first.name],
            },
          ],
          "the project, its organisation and the server inside with a grant; no sibling, no node",
        );
      }),
    );
  });

  describe("GET /v1/memberships?scope= disabled", () => {
    it.effect(
      "says who is disabled to whoever may list them, and to a reader of none of it nothing",
      withSeed(function* ({ send, cookie, project, first }, { org }) {
        const keeper = yield* send
          .post(`/v1/orgs/${org}/roles`, cookie, { name: "Keeper", permissions: ["members.read"] })
          .pipe(bodyAs(Access.Role));
        yield* inviteBob(send, cookie, Access.projectScope(project.id), keeper.id);
        const cid = yield* inviteBob(
          send,
          cookie,
          Access.unitScope(first.id),
          Access.VIEWER_ROLE_ID,
          "cid",
        );
        const watcher = yield* send
          .post(`/v1/orgs/${org}/roles`, cookie, { name: "Watcher", permissions: ["status.read"] })
          .pipe(bodyAs(Access.Role));
        yield* inviteBob(send, cookie, Access.unitScope(first.id), watcher.id, "dot");
        const bob = yield* signIn(send, "bob");
        const dot = yield* signIn(send, "dot");
        yield* send.patch(`/v1/people/${cid.person.id}`, cookie, { disabled: true });

        const listed = yield* send
          .get(`/v1/memberships?scope=${Access.projectScope(project.id)}`, bob)
          .pipe(bodyAs(Access.MembershipList));
        assert.deepStrictEqual(
          Arr.map(listed.memberships, (each) => [each.person.username, each.person.disabled]),
          [
            ["bob", false],
            ["cid", true],
            ["dot", false],
            [ADMIN.username, false],
          ],
        );
        yield* answersProblem(
          send.get(`/v1/memberships?scope=${Access.unitScope(first.id)}`, dot),
          403,
        );
      }),
    );
  });

  describe("POST /v1/memberships for an existing account", () => {
    it.effect(
      "takes only an account the caller could already find, and answers any other as one that never was",
      withSeed(function* ({ send, cookie, first }) {
        const other = yield* elsewhere(send, cookie);
        const onOther = Access.orgScope(other.org.id);
        yield* inviteBob(send, cookie, onOther, Access.OWNER_ROLE_ID);
        const cid = yield* inviteBob(
          send,
          cookie,
          Access.unitScope(first.id),
          Access.VIEWER_ROLE_ID,
          "cid",
        );
        const dot = yield* inviteBob(
          send,
          cookie,
          Access.unitScope(other.unit.id),
          Access.VIEWER_ROLE_ID,
          "dot",
        );
        const bob = yield* signIn(send, "bob");
        const grant = (personId: string, who: string) =>
          send.post("/v1/memberships", who, {
            personId,
            scope: onOther,
            roleId: Access.VIEWER_ROLE_ID,
          });

        // Cid is in xpdustry only: Bob, owning elsewhere, finds them in no list he may read.
        const hidden = yield* grant(cid.person.id, bob);
        const missing = yield* grant(`per_${NOWHERE}`, bob);
        yield* answersProblem(Effect.succeed(hidden), 404);
        // Each answer names its own request.
        const body = (sent: typeof hidden) =>
          Effect.map(jsonText(sent.json), (text) => text.replace(/"instance":"[^"]*"/u, ""));
        assert.strictEqual(
          (yield* body(hidden)).replaceAll(cid.person.id, `per_${NOWHERE}`),
          yield* body(missing),
          "a hidden account is answered as one that never was",
        );
        // Dot is on a server of elsewhere, so in its member list; the admin lists every account.
        const moved = yield* grant(dot.person.id, bob).pipe(bodyAs(Access.Membership));
        assert.strictEqual(moved.person.username, "dot");
        yield* grant(cid.person.id, cookie).pipe(bodyAs(Access.Membership));

        const listed = yield* send
          .get(`/v1/memberships?scope=${onOther}`, cookie)
          .pipe(bodyAs(Access.MembershipList));
        assert.deepStrictEqual(
          Arr.map(listed.memberships, (each) => [each.person.username, each.scope]),
          [
            ["bob", onOther],
            ["cid", onOther],
            ["dot", onOther],
            ["dot", Access.unitScope(other.unit.id)],
          ],
          "only the admin's grant made cid a member",
        );
      }),
    );
  });

  describe("POST /v1/invites with additionalScopes", () => {
    it.effect(
      "takes distinct projects and servers only, and ends whole with any of them",
      withSeed(function* ({ send, cookie, project, first, second }, { org }) {
        const spare = yield* send
          .post(`/v1/orgs/${org}/projects`, cookie, { name: "spare" })
          .pipe(bodyAs(Catalog.Project));
        const invite = (scope: Access.Scope, additionalScopes: ReadonlyArray<string>) =>
          send.post("/v1/invites", cookie, {
            scope,
            additionalScopes,
            roleId: Access.VIEWER_ROLE_ID,
          });
        const onFirst = Access.unitScope(first.id);
        const onSecond = Access.unitScope(second.id);
        const onSpare = Access.projectScope(spare.id);

        yield* answersProblem(invite(onFirst, [onFirst]), 400);
        yield* answersProblem(invite(onFirst, [onSecond, onSecond]), 400);
        yield* answersProblem(invite(onFirst, [Access.orgScope(org)]), 400);
        yield* answersProblem(invite(onFirst, [Access.NODE_SCOPE]), 400);
        yield* answersProblem(invite(Access.orgScope(org), [onFirst]), 400);
        yield* answersProblem(invite(Access.NODE_SCOPE, [onFirst]), 400);

        const created = yield* invite(onFirst, [Access.projectScope(project.id), onSpare]).pipe(
          bodyAs(Access.InviteCreated),
        );
        const preview = send(`/v1/invites/preview?code=${encodeURIComponent(created.code)}`);
        const before = yield* Effect.flatMap(preview, (sent) =>
          as(Access.InvitePreview)(sent.json),
        );
        assert.deepStrictEqual(before.additionalScopeNames, [
          "xpdustry / main",
          "xpdustry / spare",
        ]);

        const gone = yield* send.delete(`/v1/projects/${spare.id}`, cookie);
        assert.strictEqual(gone.status, 204);
        yield* answersProblem(preview, 404);
        const listed = yield* send
          .get(`/v1/orgs/${org}/invites`, cookie)
          .pipe(bodyAs(Access.InviteList));
        assert.deepStrictEqual(
          Arr.map(listed.invites, ({ additionalScopes, state }) => [state, additionalScopes]),
          [["withdrawn", [Access.projectScope(project.id), onSpare]]],
        );
      }),
    );
  });
});
