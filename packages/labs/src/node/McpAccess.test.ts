import { Access, History } from "@alloco/contract";
import {
  as,
  bodyAs,
  elsewhere,
  inviteBob,
  jsonText,
  signIn,
  withSeed,
} from "@alloco/server/api/TestHttp.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { mcpFor, mintToken } from "#TestMcp.ts";

const adminGrants = [{ scope: Access.NODE_SCOPE, roleId: Access.NODE_ADMIN_ROLE_ID }];

const answer = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  Effect.flatMap(as(Schema.Tuple([schema])));

const Denied = Schema.Struct({
  detail: Schema.optionalKey(Schema.String),
  missing: Schema.Array(Schema.Unknown),
  extendUrl: Schema.optionalKey(Schema.String),
});

layer(TestStore.platform, { buildPerTest: true })("labs/node/Access integration", (it) => {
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
      const roleId = Access.OPERATOR_ROLE_ID;
      const grant = yield* send("/api/memberships", {
        method: "POST",
        bearer: limited.secret,
        json: { scope: other, personId: bob.person.id, roleId },
      });
      const invite = yield* send("/api/invites", {
        method: "POST",
        bearer: limited.secret,
        json: { scope, additionalScopes: [other], roleId },
      });
      for (const sent of [grant, invite]) {
        assert.strictEqual(sent.status, 403);
        const denied = yield* as(Denied)(sent.json);
        assert.strictEqual(
          denied.detail,
          "You can only grant permissions you have on this resource.",
        );
        assert.deepInclude(denied.missing, {
          kind: "permission",
          permission: "power.control",
          scope: other,
        });
        assert.include(denied.extendUrl ?? "", `/account/tokens/${limited.token.id}`);
      }
      const bobCookie = yield* signIn(send, "bob");
      const owner = yield* mintToken(bobCookie, "owner", [
        { scope: home, roleId: Access.OWNER_ROLE_ID },
      ]);
      const administrator = yield* mintToken(cookie, "admin", adminGrants);
      const admin = yield* mcpFor(administrator.secret);
      yield* admin("alloco_member_update", { membershipId: bob.id, roleId: Access.VIEWER_ROLE_ID });
      const denied = yield* send("/api/invites", {
        method: "POST",
        bearer: owner.secret,
        json: { scope, roleId: Access.VIEWER_ROLE_ID },
      }).pipe(
        Effect.tap(({ status }) => Effect.sync(() => assert.strictEqual(status, 403))),
        bodyAs(Denied),
      );
      assert.isUndefined(denied.extendUrl);
      assert.deepInclude(denied.missing, {
        kind: "permission",
        permission: "members.manage",
        scope,
      });
      const { invites } = yield* send
        .get(`/api/orgs/${org}/invites`, cookie)
        .pipe(bodyAs(Access.InviteList));
      assert.isFalse(invites.some((invite) => invite.state === "pending"));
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
        // Bob may be known over there; a token that cannot reach it is still none of its business.
        if (scoped) {
          yield* send.post("/api/memberships", cookie, {
            personId: bob.person.id,
            scope: Access.unitScope(side === "source" ? abroad.id : second.id),
            roleId: Access.VIEWER_ROLE_ID,
          });
        }
        const share = yield* send
          .post("/api/shares", cookie, {
            scope: Access.unitScope(first.id),
            receivingOrgId: receiver.id,
          })
          .pipe(bodyAs(Access.Share));
        const revoked = yield* send(`/api/shares/${share.id}`, {
          method: "DELETE",
          bearer: secret,
        });
        assert.isBelow(revoked.status, 300);
        const revocation = Effect.fn("McpAccess.test.revocation")(function* (orgId: typeof org) {
          const [{ entries }] = yield* admin("alloco_history_list", {
            scope: Access.orgScope(orgId),
            search: "share.revoked",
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
          const [{ entries }] = yield* admin("alloco_history_list", {
            scope: Access.orgScope(other),
            search,
          }).pipe(answer(History.HistoryPage));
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
