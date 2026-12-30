/**
 * A token is allowed what both it and its owner hold. A refusal says what was missing and, when
 * the owner holds it, links the owner to the page that adds it: absolute once the node has a
 * public panel address.
 */
import { Access, History, type Ids, System, TokenExtension } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { Domains } from "#domains/Domains.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  bodyAs,
  Created,
  forbidden,
  inviteBob,
  PASSWORD,
  PROJECT,
  type Send,
  signIn,
  withAdmin,
  mint,
} from "./TestHttp.ts";

const PANEL = "panel.example.com";

/** Far enough ahead for any run of the suite. */
const LATER = "2099-01-01T00:00:00.000Z";

/** A token that follows its owner: no grants of its own. */
const mintAsOwner = (send: Send, cookie: string) =>
  send
    .post("/api/me/tokens", cookie, {
      expiresAt: LATER,
      name: "laptop",
      grants: [],
      followsOwner: true,
    })
    .pipe(bodyAs(Created));

/** The caller's tokens by name: tokens minted in the same millisecond have no order. */
const tokensOf = (send: Send, cookie: string) =>
  send.get("/api/me/tokens", cookie).pipe(
    bodyAs(Access.TokenList),
    Effect.map(({ tokens }) => tokens.toSorted((a, b) => a.name.localeCompare(b.name))),
  );

const viewerOn = (org: Ids.OrgId): ReadonlyArray<Access.TokenGrant> => [
  { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
];

const createProject = (send: Send, bearer: string, org: Ids.OrgId) =>
  send(`/api/orgs/${org}/projects`, { method: "POST", bearer, json: PROJECT });

const grantsOf = (missing: ReadonlyArray<Access.MissingRight>) =>
  Arr.flatMap(missing, (right) =>
    right.kind === "permission" ? [{ permission: right.permission, scope: right.scope }] : [],
  );

/** Reads `link` back as the panel will, and checks it adds exactly what `missing` names. */
const assertExtends = (
  link: string | undefined | null,
  token: Ids.TokenId,
  missing: ReadonlyArray<Access.MissingRight>,
) => {
  if (link === undefined || link === null) return assert.fail("no extendUrl");
  const url = new URL(link, "http://relative.invalid");
  const parsed = TokenExtension.parse(url.pathname, url.search);
  assert.deepStrictEqual(parsed, { tokenId: token, add: grantsOf(missing), reason: null });
  return url;
};

layer(TestStore.platform, { buildPerTest: true })("api/Tokens", (it) => {
  it.effect(
    "links the owner to what their token lacks, relative until the panel has a public address",
    withAdmin(function* ({ send, cookie }, { admin, org }) {
      const viewer = yield* mint(send, cookie, viewerOn(org));

      const before = yield* forbidden(createProject(send, viewer.secret, org));
      assert.isNotEmpty(grantsOf(before.missing));
      const relative = assertExtends(before.extendUrl, viewer.token.id, before.missing);
      assert.isTrue(before.extendUrl?.startsWith("/account/tokens/"), before.extendUrl);
      assert.strictEqual(relative.host, "relative.invalid");

      const domains = yield* Domains;
      yield* domains.setPanelHostname(admin, { hostname: PANEL });
      const after = yield* forbidden(createProject(send, viewer.secret, org));
      const absolute = assertExtends(after.extendUrl, viewer.token.id, after.missing);
      assert.strictEqual(absolute.origin, `https://${PANEL}`);
      assert.strictEqual(after.extendUrl, `https://${PANEL}${before.extendUrl ?? ""}`);

      // Once granted what the link asks, the same call runs.
      yield* answers(
        send.patch(`/api/me/tokens/${viewer.token.id}`, cookie, {
          grants: [...viewerOn(org), ...grantsOf(after.missing)],
        }),
        200,
      );
      yield* answers(createProject(send, viewer.secret, org), 201);
    }),
  );

  it.effect(
    "decides checks as allow or deny, with the owner's link on a deny",
    withAdmin(function* ({ send, cookie }, { admin, org }) {
      const viewer = yield* mint(send, cookie, viewerOn(org));
      const check = () =>
        send("/api/checks", {
          method: "POST",
          bearer: viewer.secret,
          json: {
            checks: [
              { action: "org.read", targets: { org } },
              { action: "project.create", targets: { org } },
            ],
          },
        }).pipe(bodyAs(Access.CheckResult));
      const [read, create] = (yield* check()).decisions;
      assert.deepInclude(read, { status: "allow", missing: [], extendUrl: null });
      assert.strictEqual(create?.status, "deny");
      assertExtends(create?.extendUrl, viewer.token.id, create?.missing ?? []);
      assert.isTrue(create?.extendUrl?.startsWith("/account/tokens/"));

      const domains = yield* Domains;
      yield* domains.setPanelHostname(admin, { hostname: PANEL });
      const [, absolute] = (yield* check()).decisions;
      assert.strictEqual(absolute?.extendUrl, `https://${PANEL}${create?.extendUrl ?? ""}`);
    }),
  );

  it.effect(
    "lets a token that follows its owner do what they may do now, and nothing more",
    withAdmin(function* ({ send, cookie }, { org }) {
      const membership = yield* inviteBob(send, cookie, Access.orgScope(org));
      const bob = yield* signIn(send, "bob");
      const laptop = yield* mintAsOwner(send, bob);
      assert.isTrue(laptop.token.followsOwner);
      assert.deepStrictEqual(laptop.token.grants, []);
      const [listed] = yield* tokensOf(send, bob);
      assert.deepInclude(listed, { id: laptop.token.id, followsOwner: true, grants: [] });
      const bearer = laptop.secret;
      const check = () =>
        send("/api/checks", {
          method: "POST",
          bearer,
          json: { checks: [{ action: "project.create", targets: { org } }] },
        }).pipe(bodyAs(Access.CheckResult));

      // As a viewer, bob may read the organisation and not create in it: nor may the token, and
      // no link can help.
      yield* answers(send(`/api/orgs/${org}`, { bearer }), 200);
      const refusal = yield* forbidden(createProject(send, bearer, org));
      assert.isNotEmpty(refusal.missing);
      assert.isUndefined(refusal.extendUrl);
      assert.deepInclude((yield* check()).decisions[0], { status: "deny", extendUrl: null });

      // Made an owner, bob gains it, and the token with him, on its next request.
      yield* answers(
        send.patch(`/api/memberships/${membership.id}`, cookie, { roleId: Access.OWNER_ROLE_ID }),
        200,
      );
      assert.deepInclude((yield* check()).decisions[0], { status: "allow" });
      yield* answers(createProject(send, bearer, org), 201);

      // Removed, he loses everything there, and so does the token.
      yield* answers(send.delete(`/api/memberships/${membership.id}`, cookie), 204);
      yield* answers(send(`/api/orgs/${org}`, { bearer }), 404);
      const me = yield* send("/api/me", { bearer }).pipe(bodyAs(Access.Me));
      assert.deepInclude(me, { tokenId: laptop.token.id, followsOwner: true });
    }),
  );

  it.effect(
    "lets a token sign itself out, and nothing else of its owner's",
    withAdmin(function* ({ send, cookie }) {
      const laptop = yield* mintAsOwner(send, cookie);
      const agent = yield* mint(send, cookie, [
        { scope: Access.NODE_SCOPE, roleId: Access.NODE_ADMIN_ROLE_ID },
      ]);
      // Revoking another token stays a person's, whatever the token holds.
      const other = yield* forbidden(
        send(`/api/me/tokens/${agent.token.id}`, { method: "DELETE", bearer: laptop.secret }),
      );
      assert.deepStrictEqual(other.missing, [{ kind: "person" }]);

      yield* answers(send("/api/auth/logout", { method: "POST", bearer: laptop.secret }), 204);
      yield* answers(send("/api/me", { bearer: laptop.secret }), 401);
      yield* answers(send("/api/me", { bearer: agent.secret }), 200);
      yield* answers(send.get("/api/me", cookie), 200);
      const tokens = yield* tokensOf(send, cookie);
      assert.deepStrictEqual(
        Arr.map(tokens, (token) => [token.name, token.revokedAt === null]),
        [
          ["agent", true],
          ["laptop", false],
        ],
      );
      const history = yield* send
        .get("/api/history?scope=node&category=access", cookie)
        .pipe(bodyAs(History.HistoryPage));
      assert.deepInclude(history.entries[0], {
        actor: `token:${laptop.token.id}`,
        verb: "access.token.revoked",
      });
    }),
  );

  it.effect(
    "keeps a person's own credentials and invites from every token",
    withAdmin(function* ({ send, cookie }, { org }) {
      const agent = yield* mint(send, cookie, [
        { scope: Access.NODE_SCOPE, roleId: Access.NODE_ADMIN_ROLE_ID },
      ]);
      const laptop = yield* mintAsOwner(send, cookie);
      const sessions = yield* send.get("/api/me/sessions", cookie).pipe(bodyAs(Access.SessionList));
      const session = sessions.sessions[0];
      if (session === undefined) return assert.fail("signed in");
      const invite = yield* send
        .post("/api/invites", cookie, {
          scope: Access.orgScope(org),
          roleId: Access.VIEWER_ROLE_ID,
        })
        .pipe(bodyAs(Access.InviteCreated));
      const me = yield* send.get("/api/me", cookie).pipe(bodyAs(Access.Me));
      const other = yield* send
        .post("/api/people", cookie, { username: "otto", password: PASSWORD })
        .pipe(bodyAs(System.Person));
      for (const bearer of [agent.secret, laptop.secret]) {
        const personOnly = [
          // A new password is a way in as somebody who exists, the owner included.
          ...Arr.map([me.person.id, other.id], (person) =>
            send(`/api/people/${person}/reset-password`, {
              method: "POST",
              bearer,
              json: { password: "another long passphrase" },
            }),
          ),
          send("/api/me/tokens", {
            method: "POST",
            bearer,
            json: { expiresAt: null, name: "child", grants: [] },
          }),
          send(`/api/me/tokens/${agent.token.id}`, {
            method: "PATCH",
            bearer,
            json: { name: "renamed" },
          }),
          send(`/api/me/tokens/${agent.token.id}`, { method: "DELETE", bearer }),
          send(`/api/me/sessions/${session.id}`, { method: "DELETE", bearer }),
          send("/api/me/invites/accept", { method: "POST", bearer, json: { code: invite.code } }),
        ];
        for (const call of personOnly) {
          const refusal = yield* forbidden(call);
          assert.deepStrictEqual(refusal.missing, [{ kind: "person" }]);
          assert.isUndefined(refusal.extendUrl);
        }
        yield* answers(send("/api/me", { bearer }), 200);
      }
      // Nothing was reset: both still sign in with what they had.
      yield* signIn(send);
      yield* signIn(send, "otto");
    }),
  );
});
