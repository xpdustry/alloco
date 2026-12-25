import { Access, History, System } from "@alloco/contract";
import {
  as,
  elsewhere,
  inviteBob,
  jsonText,
  ORIGIN,
  signIn,
  withSeed,
} from "@alloco/server/api/TestHttp.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { mcpFor, mintToken, refusal } from "#TestMcp.ts";

const adminGrants = [{ scope: Access.NODE_SCOPE, roleId: Access.NODE_ADMIN_ROLE_ID }];

const answer = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  Effect.flatMap(as(Schema.Tuple([schema])));

const changed = <S extends Schema.Top & { readonly DecodingServices: never }>(result: S) =>
  answer(Schema.Struct({ result }));

layer(TestStore.platform, { buildPerTest: true })("labs/node/Access integration", (it) => {
  it.effect(
    "grants an existing account a role, changes it and removes it as the token",
    withSeed(function* ({ send, cookie, first, second }, { org }) {
      const bob = yield* inviteBob(send, cookie, Access.orgScope(org));
      const { token, secret } = yield* mintToken(cookie, "staff", adminGrants);
      const call = yield* mcpFor(secret);
      const [{ people }] = yield* call("alloco_people_list", {}).pipe(answer(System.PersonList));
      const person = yield* Effect.fromNullishOr(people.find((p) => p.username === "bob"));
      assert.strictEqual(person.id, bob.person.id);
      const scope = Access.unitScope(first.id);
      const [{ result }] = yield* call("alloco_member_grant", {
        personId: person.id,
        scope,
        roleId: Access.OPERATOR_ROLE_ID,
      }).pipe(changed(Access.Membership));
      const [{ memberships }] = yield* call("alloco_members_list", { scope }).pipe(
        answer(Access.MembershipList),
      );
      assert.deepInclude(memberships, result);
      const membershipId = result.id;
      const [updated] = yield* call("alloco_member_update", {
        membershipId,
        roleId: Access.HOST_ROLE_ID,
      }).pipe(changed(Access.Membership));
      assert.strictEqual(updated.result.roleId, Access.HOST_ROLE_ID);
      const elsewhereInOrg = Access.unitScope(second.id);
      const [moved] = yield* call("alloco_member_update", {
        membershipId,
        scope: elsewhereInOrg,
      }).pipe(changed(Access.Membership));
      assert.strictEqual(moved.result.scope, elsewhereInOrg);
      assert.strictEqual(moved.result.roleId, Access.HOST_ROLE_ID);
      const removed = yield* call("alloco_member_remove", { membershipId });
      assert.deepStrictEqual(removed, [{ result: null }]);
      const [{ entries }] = yield* call("alloco_history_list", {
        orgId: org,
        category: "access",
      }).pipe(answer(History.HistoryPage));
      assert.deepStrictEqual(
        entries.filter((row) => row.actor === `token:${token.id}`).map((row) => row.verb),
        [
          "access.member.removed",
          // The move, filed as leaving one place and joining another.
          "access.member.granted",
          "access.member.removed",
          "access.member.updated",
          "access.member.granted",
        ],
      );
    }),
  );

  it.effect(
    "shows a multi-place invite code only at creation and records both changes without it",
    withSeed(function* ({ cookie, first, second }, { org }) {
      const { token, secret } = yield* mintToken(cookie, "inviter", adminGrants);
      const call = yield* mcpFor(secret);
      const additionalScopes = [Access.unitScope(second.id)];
      const [{ result, next }] = yield* call("alloco_invite_create", {
        scope: Access.unitScope(first.id),
        additionalScopes,
        roleId: Access.VIEWER_ROLE_ID,
      }).pipe(answer(Schema.Struct({ result: Access.InviteCreated, next: Schema.String })));
      assert.include(next, "shown only once");
      assert.isNotEmpty(result.code);
      assert.deepStrictEqual(result.invite.additionalScopes, additionalScopes);
      const listed = yield* call("alloco_invites_list", { orgId: org });
      const listedText = yield* jsonText(listed);
      assert.notInclude(listedText, result.code);
      const [{ invites }] = yield* as(Schema.Tuple([Access.InviteList]))(listed);
      assert.deepStrictEqual(invites, [result.invite]);
      const withdrawn = yield* call("alloco_invite_withdraw", { inviteId: result.invite.id });
      assert.deepStrictEqual(withdrawn, [{ result: null }]);
      const history = yield* call("alloco_history_list", { orgId: org, category: "access" });
      const historyText = yield* jsonText(history);
      assert.notInclude(historyText, result.code);
      const [{ entries }] = yield* as(Schema.Tuple([History.HistoryPage]))(history);
      assert.deepStrictEqual(
        entries.map((row) => [row.verb, row.actor]),
        [
          ["access.invite.withdrawn", `token:${token.id}`],
          ["access.invite.created", `token:${token.id}`],
        ],
      );
    }),
  );

  it.effect(
    "checks the token's grant ceiling on every scope, then the owner's current rights",
    withSeed(function* ({ send, cookie, first, second }, { org }) {
      const home = Access.orgScope(org);
      const bob = yield* inviteBob(send, cookie, home, Access.OWNER_ROLE_ID);
      const scope = Access.unitScope(first.id);
      const other = Access.unitScope(second.id);
      const limited = yield* mintToken(cookie, "limited", [
        { scope, roleId: Access.OWNER_ROLE_ID },
        ...Arr.map(
          ["members.read", "members.manage", "roles.manage", "shares.manage"] as const,
          (permission) => ({ scope: other, permission }),
        ),
      ]);
      const call = yield* mcpFor(limited.secret);
      const roleId = Access.OPERATOR_ROLE_ID;
      const grant = yield* call("alloco_member_grant", {
        scope: other,
        personId: bob.person.id,
        roleId,
      }).pipe(Effect.flip, Effect.flatMap(refusal));
      const invite = yield* call("alloco_invite_create", {
        scope,
        additionalScopes: [other],
        roleId,
      }).pipe(Effect.flip, Effect.flatMap(refusal));
      for (const denied of [grant, invite]) {
        assert.strictEqual(denied.status, 403);
        assert.strictEqual(
          denied.problem["detail"],
          "You can only grant permissions you have on this resource.",
        );
        assert.deepInclude(denied.missing ?? [], {
          kind: "permission",
          permission: "power.control",
          scope: other,
        });
        assert.include(denied.extendUrl ?? "", `${ORIGIN}/account/tokens/${limited.token.id}`);
      }
      const bobCookie = yield* signIn(send, "bob");
      const owner = yield* mintToken(bobCookie, "owner", [
        { scope: home, roleId: Access.OWNER_ROLE_ID },
      ]);
      const asBob = yield* mcpFor(owner.secret);
      const administrator = yield* mintToken(cookie, "admin", adminGrants);
      const admin = yield* mcpFor(administrator.secret);
      yield* admin("alloco_member_update", { membershipId: bob.id, roleId: Access.VIEWER_ROLE_ID });
      const denied = yield* asBob("alloco_invite_create", {
        scope,
        roleId: Access.VIEWER_ROLE_ID,
      }).pipe(Effect.flip, Effect.flatMap(refusal));
      assert.strictEqual(denied.status, 403);
      assert.isUndefined(denied.extendUrl);
      assert.deepInclude(denied.missing ?? [], {
        kind: "permission",
        permission: "members.manage",
        scope,
      });
      const [{ invites }] = yield* admin("alloco_invites_list", { orgId: org }).pipe(
        answer(Access.InviteList),
      );
      assert.isFalse(invites.some((invite) => invite.state === "pending"));
    }),
  );

  it.effect(
    "copies and edits organisation roles with revision checks and token attribution",
    withSeed(function* ({ cookie }, { org: orgId }) {
      const { token, secret } = yield* mintToken(cookie, "roles", adminGrants);
      const call = yield* mcpFor(secret);
      const [{ roles }] = yield* call("alloco_roles_list", { orgId }).pipe(answer(Access.RoleList));
      const viewer = yield* Effect.fromNullishOr(roles.find((r) => r.id === Access.VIEWER_ROLE_ID));
      const [created] = yield* call("alloco_role_create", {
        orgId,
        name: "Reader",
        permissions: viewer.permissions,
      }).pipe(changed(Access.Role));
      const [{ result }] = yield* call("alloco_role_duplicate", {
        orgId,
        roleId: created.result.id,
        name: "Copy",
      }).pipe(changed(Access.Role));
      assert.deepStrictEqual(result.permissions, viewer.permissions);
      const edit = {
        orgId,
        roleId: result.id,
        name: "Support",
        permissions: result.permissions,
        revision: result.revision,
      };
      const [updated] = yield* call("alloco_role_update", edit).pipe(changed(Access.Role));
      assert.strictEqual(updated.result.revision, result.revision + 1);
      const stale = yield* call("alloco_role_update", edit).pipe(
        Effect.flip,
        Effect.flatMap(refusal),
      );
      assert.strictEqual(stale.status, 409);
      assert.strictEqual(stale.problem["code"], "stale_revision");
      assert.include(stale.hint, "Read it again");
      const deleted = yield* call("alloco_role_delete", { orgId, roleId: result.id });
      assert.deepStrictEqual(deleted, [{ result: null }]);
      const [{ entries }] = yield* call("alloco_history_list", { orgId, category: "access" }).pipe(
        answer(History.HistoryPage),
      );
      assert.deepStrictEqual(
        entries.map((row) => row.verb),
        [
          "access.role.deleted",
          "access.role.updated",
          "access.role.created",
          "access.role.created",
        ],
      );
      assert.isTrue(entries.every((row) => row.actor === `token:${token.id}`));
    }),
  );

  it.effect(
    "records the sharing token on both sides of a share and its revocation",
    withSeed(function* ({ send, cookie, first }, { org }) {
      const { org: receiver } = yield* elsewhere(send, cookie);
      const { token, secret } = yield* mintToken(cookie, "shares", adminGrants);
      const call = yield* mcpFor(secret);
      const [{ result }] = yield* call("alloco_share_create", {
        scope: Access.unitScope(first.id),
        receivingOrgId: receiver.id,
      }).pipe(changed(Access.Share));
      const [{ incoming }] = yield* call("alloco_shares_list", { orgId: receiver.id }).pipe(
        answer(Access.SharesOverview),
      );
      assert.deepStrictEqual(incoming, [result]);
      const revoked = yield* call("alloco_share_revoke", { shareId: result.id });
      assert.deepStrictEqual(revoked, [{ result: null }]);
      for (const orgId of [org, receiver.id]) {
        const [{ entries }] = yield* call("alloco_history_list", {
          orgId,
          category: "access",
        }).pipe(answer(History.HistoryPage));
        assert.deepStrictEqual(
          entries.map((row) => [row.verb, row.actor, row.detail["shareId"]]),
          [
            ["access.share.revoked", `token:${token.id}`, result.id],
            ["access.share.created", `token:${token.id}`, result.id],
          ],
        );
      }
    }),
  );

  it.effect.each([
    { side: "source", scoped: false },
    { side: "receiving", scoped: false },
    { side: "source", scoped: true },
    { side: "receiving", scoped: true },
  ] as const)(
    "keeps a revoker from the $side organisation unnamed in the other, only its token kept out: $scoped",
    ({ side, scoped }) =>
      withSeed(function* ({ send, cookie, first, second }, { org }) {
        const { org: receiver, unit: abroad } = yield* elsewhere(send, cookie);
        const [own, other] = side === "source" ? [org, receiver.id] : [receiver.id, org];
        const bob = yield* inviteBob(send, cookie, Access.orgScope(own), Access.OWNER_ROLE_ID);
        const bobCookie = yield* signIn(send, "bob");
        const { token, secret } = yield* mintToken(bobCookie, "private-migration", [
          { scope: Access.orgScope(own), roleId: Access.OWNER_ROLE_ID },
        ]);
        const administrator = yield* mintToken(cookie, "admin", adminGrants);
        const admin = yield* mcpFor(administrator.secret);
        const asBob = yield* mcpFor(secret);
        // Bob may be known over there; a token that cannot reach it is still none of its business.
        if (scoped) {
          yield* admin("alloco_member_grant", {
            personId: bob.person.id,
            scope: Access.unitScope(side === "source" ? abroad.id : second.id),
            roleId: Access.VIEWER_ROLE_ID,
          });
        }
        const [{ result }] = yield* admin("alloco_share_create", {
          scope: Access.unitScope(first.id),
          receivingOrgId: receiver.id,
        }).pipe(changed(Access.Share));
        yield* asBob("alloco_share_revoke", { shareId: result.id });
        const revocation = Effect.fn("McpAccess.test.revocation")(function* (orgId: typeof org) {
          const [{ entries }] = yield* admin("alloco_history_list", {
            orgId,
            search: "stopped sharing",
          }).pipe(answer(History.HistoryPage));
          assert.strictEqual(entries.length, 1);
          return yield* Effect.fromNullishOr(entries[0]);
        });
        const named = yield* revocation(own);
        assert.strictEqual(named.actor, `token:${token.id}`);
        const unnamed = yield* revocation(other);
        assert.strictEqual(unnamed.actor, "other-organisation");
        assert.isNull(unnamed.actorName);
        const shown = yield* jsonText(unnamed);
        for (const secretName of [token.id, bob.person.id, "bob", "private-migration"]) {
          assert.notInclude(shown, secretName);
        }
        const found = Effect.fn("McpAccess.test.found")(function* (search: string) {
          const [{ entries }] = yield* admin("alloco_history_list", { orgId: other, search }).pipe(
            answer(History.HistoryPage),
          );
          return entries.map((row) => row.id);
        });
        const byToken = yield* found("private-migration");
        assert.deepStrictEqual(byToken, []);
        const byAlloco = yield* found("alloco system");
        assert.notInclude(byAlloco, unnamed.id);
        const byOther = yield* found("the other organisation");
        assert.include(byOther, unnamed.id);
      })(),
  );
});
