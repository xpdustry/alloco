import { Access, Catalog } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { ADMIN } from "#access/TestAccess.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import { answersProblem, as, harness, inviteBob, seed, signIn } from "./TestHttp.ts";

const decodeList = as(Access.MembershipList);

layer(TestStore.platform, { buildPerTest: true })("scoped access holders", (it) => {
  describe("GET /v1/memberships?scope=", () => {
    it.effect("lists who holds a role reaching a server or a project, and on what", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project, first, second } = yield* seed(send, cookie, org);
          yield* inviteBob(send, cookie, Access.unitScope(first.id));
          const bob = yield* signIn(send, "bob");
          const holders = (scope: Access.Scope, who: string) =>
            send(`/v1/memberships?scope=${scope}`, { cookie: who }).pipe(
              Effect.flatMap((sent) => decodeList(sent.json)),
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
            send(`/v1/memberships?scope=${Access.projectScope(project.id)}`, { cookie: bob }),
            403,
          );
          yield* answersProblem(
            send(`/v1/memberships?scope=${Access.unitScope(second.id)}`, { cookie: bob }),
            404,
          );
          yield* answersProblem(
            send(`/v1/memberships?scope=${Access.NODE_SCOPE}`, { cookie: bob }),
            403,
          );
        }),
      ),
    );
  });

  describe("POST /v1/invites with additionalScopes", () => {
    it.effect("takes distinct projects and servers only, and ends whole with any of them", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const { project, first, second } = yield* seed(send, cookie, org);
          const spare = yield* send(`/v1/orgs/${org}/projects`, {
            method: "POST",
            cookie,
            json: { name: "spare" },
          }).pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
          const invite = (scope: Access.Scope, additionalScopes: ReadonlyArray<string>) =>
            send("/v1/invites", {
              method: "POST",
              cookie,
              json: { scope, additionalScopes, roleId: Access.VIEWER_ROLE_ID },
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
            Effect.flatMap((sent) => as(Access.InviteCreated)(sent.json)),
          );
          const preview = send(`/v1/invites/preview?code=${encodeURIComponent(created.code)}`);
          const before = yield* Effect.flatMap(preview, (sent) =>
            as(Access.InvitePreview)(sent.json),
          );
          assert.deepStrictEqual(before.additionalScopeNames, [
            "xpdustry / main",
            "xpdustry / spare",
          ]);

          const gone = yield* send(`/v1/projects/${spare.id}`, { method: "DELETE", cookie });
          assert.strictEqual(gone.status, 204);
          yield* answersProblem(preview, 404);
          const listed = yield* send(`/v1/orgs/${org}/invites`, { cookie }).pipe(
            Effect.flatMap((sent) => as(Access.InviteList)(sent.json)),
          );
          assert.deepStrictEqual(
            Arr.map(listed.invites, ({ additionalScopes, state }) => [state, additionalScopes]),
            [["withdrawn", [Access.projectScope(project.id), onSpare]]],
          );
        }),
      ),
    );
  });
});
