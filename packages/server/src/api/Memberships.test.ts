import { Access, Catalog } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";

import { ADMIN } from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";

import { answersProblem, bodyAs, inviteBob, PASSWORD, signIn, withSeed } from "./TestHttp.ts";

layer(TestStore.platform, { buildPerTest: true })("scoped access holders", (it) => {
  describe("GET /api/memberships?scope=", () => {
    it.effect(
      "lists who holds a role reaching a server or a project, and on what",
      withSeed(function* ({ send, cookie, project, first, second }, { org }) {
        yield* inviteBob(send, cookie, Access.unitScope(first.id));
        const bob = yield* signIn(send, "bob");
        const holders = (scope: Access.Scope, who: string) =>
          send.get(`/api/memberships?scope=${scope}`, who).pipe(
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
          send.get(`/api/memberships?scope=${Access.projectScope(project.id)}`, bob),
          403,
        );
        yield* answersProblem(
          send.get(`/api/memberships?scope=${Access.unitScope(second.id)}`, bob),
          404,
        );
        yield* answersProblem(send.get(`/api/memberships?scope=${Access.NODE_SCOPE}`, bob), 403);
      }),
    );
  });

  describe("GET /api/memberships?scope= names", () => {
    it.effect(
      "names the roles and places listed to whoever reads one project's members, and no others",
      withSeed(function* ({ send, cookie, project, first }, { org }) {
        const role = (name: string, permissions: ReadonlyArray<Access.Permission>) =>
          send
            .post(`/api/orgs/${org}/roles`, cookie, { name, permissions })
            .pipe(bodyAs(Access.Role));
        const keeper = yield* role("Keeper", ["members.read", "console.send"]);
        const unused = yield* role("Unused", ["files.read"]);
        const away = yield* role("Away", ["settings.read"]);
        const other = yield* send
          .post(`/api/orgs/${org}/projects`, cookie, { name: "other" })
          .pipe(bodyAs(Catalog.Project));
        const join = (username: string, scope: Access.Scope, roleId: Access.Role["id"]) =>
          send.post("/api/invites", cookie, { scope, roleId }).pipe(
            bodyAs(Access.InviteCreated),
            Effect.flatMap((invite) =>
              send("/api/invites/accept", {
                method: "POST",
                json: { code: invite.code, username, password: PASSWORD },
              }),
            ),
            bodyAs(Access.Membership),
          );
        const named = yield* send
          .get(`/api/orgs/${org}`, cookie)
          .pipe(bodyAs(Access.OrganisationSnapshot));
        yield* join("bob", Access.projectScope(project.id), keeper.id);
        yield* join("cid", Access.unitScope(first.id), Access.VIEWER_ROLE_ID);
        yield* join("dot", Access.projectScope(other.id), away.id);
        const bob = yield* signIn(send, "bob");

        const listed = yield* send
          .get(`/api/memberships?scope=${Access.projectScope(project.id)}`, bob)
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
        yield* answersProblem(send.get(`/api/orgs/${org}/roles`, bob), 403);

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
});
