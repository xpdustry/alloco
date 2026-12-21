/**
 * A token is allowed what both it and its owner hold. A refusal says what was missing and, when
 * the owner holds it, links the owner to the page that adds it: absolute once the node has a
 * public panel address.
 */
import { Access, History, type Ids, System } from "@alloco/contract";
import { type Permissions, TokenExtension } from "@alloco/contract/pure";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

import * as PermissionRules from "#access/PermissionRules.ts";
import { NODE, type Place } from "#access/Places.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { ADMIN } from "#access/TestAccess.ts";
import { Domains } from "#catalog/Domains.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  bodyAs,
  Created,
  elsewhere,
  forbidden,
  inviteBob,
  PASSWORD,
  PROJECT,
  type Send,
  signIn,
  withAdmin,
  withSeed,
} from "./TestHttp.ts";

const PANEL = "panel.example.com";

const mint = (send: Send, cookie: string, grants: ReadonlyArray<Access.TokenGrant>) =>
  send
    .post("/v1/me/tokens", cookie, { expiresAt: null, name: "agent", grants })
    .pipe(bodyAs(Created));

/** Far enough ahead for any run of the suite. */
const LATER = "2099-01-01T00:00:00.000Z";

/** A token that follows its owner: no grants of its own. */
const mintAsOwner = (send: Send, cookie: string) =>
  send
    .post("/v1/me/tokens", cookie, {
      expiresAt: LATER,
      name: "laptop",
      grants: [],
      followsOwner: true,
    })
    .pipe(bodyAs(Created));

/** The caller's tokens by name: tokens minted in the same millisecond have no order. */
const tokensOf = (send: Send, cookie: string) =>
  send.get("/v1/me/tokens", cookie).pipe(
    bodyAs(Access.TokenList),
    Effect.map(({ tokens }) => tokens.toSorted((a, b) => a.name.localeCompare(b.name))),
  );

const viewerOn = (org: Ids.OrgId): ReadonlyArray<Access.TokenGrant> => [
  { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
];

const createProject = (send: Send, bearer: string, org: Ids.OrgId) =>
  send(`/v1/orgs/${org}/projects`, { method: "POST", bearer, json: PROJECT });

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
        send.patch(`/v1/me/tokens/${viewer.token.id}`, cookie, {
          grants: [...viewerOn(org), ...grantsOf(after.missing)],
        }),
        200,
      );
      yield* answers(createProject(send, viewer.secret, org), 201);
    }),
  );

  it.effect(
    "offers no link for what the owner lacks too, and hides what the token cannot see",
    withAdmin(function* ({ send, cookie }, { org }) {
      yield* inviteBob(send, cookie, Access.orgScope(org));
      const bob = yield* signIn(send, "bob");
      const theirs = yield* mint(send, bob, viewerOn(org));
      const refusal = yield* forbidden(createProject(send, theirs.secret, org));
      assert.isNotEmpty(refusal.missing);
      assert.isUndefined(refusal.extendUrl);

      const away = yield* elsewhere(send, cookie);
      const viewer = yield* mint(send, cookie, viewerOn(org));
      const hidden = yield* send(`/v1/projects/${away.project.id}`, {
        bearer: viewer.secret,
      });
      assert.strictEqual(hidden.status, 404);
      yield* answers(send.get(`/v1/projects/${away.project.id}`, cookie), 200);
    }),
  );

  it.effect(
    "gives a token approved for a server's files the floor of every place around the server",
    withSeed(function* ({ send, cookie, project, first }, { org }) {
      const agent = yield* mint(send, cookie, [
        { scope: Access.unitScope(first.id), permission: "console.read" },
      ]);
      // What the approval page shows as already granted, and ticked once approved, the node holds.
      const held = Effect.fn("Tokens.held")(function* (
        permission: Permissions.PermissionId,
        place: Place,
      ) {
        const readDb = yield* ReadDb;
        const now = yield* Clock.currentTimeMillis;
        const { subject } = yield* readDb.read(
          PrincipalLoader.loadSubject({ kind: "token", id: agent.token.id }, now),
        );
        return subject.kind === "token" && PermissionRules.holds(subject.own, permission, place);
      });
      const addresses = (scope: Access.Scope) =>
        send("/v1/checks", {
          method: "POST",
          bearer: agent.secret,
          json: { checks: [{ action: "network.read", targets: { scope } }] },
        }).pipe(
          bodyAs(Access.CheckResult),
          Effect.map(({ decisions }) => decisions[0]?.status),
        );
      const onOrg: Place = { kind: "org", org };
      assert.isTrue(yield* held("power.read", onOrg));
      assert.strictEqual(yield* addresses(Access.orgScope(org)), "allow");

      // Approving only the server's files, as the page sends them, gives the organisation's floor.
      yield* answers(
        send.patch(`/v1/me/tokens/${agent.token.id}`, cookie, {
          grants: [{ scope: Access.unitScope(first.id), permission: "files.read" }],
        }),
        200,
      );
      assert.isTrue(yield* held("power.read", onOrg));
      assert.isTrue(yield* held("network.read", { kind: "project", org, project: project.id }));
      assert.isFalse(yield* held("files.read", onOrg));
      assert.isFalse(yield* held("power.read", NODE));
      assert.strictEqual(yield* addresses(Access.orgScope(org)), "allow");
      assert.strictEqual(yield* addresses(Access.projectScope(project.id)), "allow");
    }),
  );

  it.effect(
    "decides checks as allow or deny, with the owner's link on a deny",
    withAdmin(function* ({ send, cookie }, { admin, org }) {
      const viewer = yield* mint(send, cookie, viewerOn(org));
      const check = () =>
        send("/v1/checks", {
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
        send("/v1/checks", {
          method: "POST",
          bearer,
          json: { checks: [{ action: "project.create", targets: { org } }] },
        }).pipe(bodyAs(Access.CheckResult));

      // As a viewer, bob may read the organisation and not create in it: nor may the token, and
      // no link can help.
      yield* answers(send(`/v1/orgs/${org}`, { bearer }), 200);
      const refusal = yield* forbidden(createProject(send, bearer, org));
      assert.isNotEmpty(refusal.missing);
      assert.isUndefined(refusal.extendUrl);
      assert.deepInclude((yield* check()).decisions[0], { status: "deny", extendUrl: null });

      // Made an owner, bob gains it, and the token with him, on its next request.
      yield* answers(
        send.patch(`/v1/memberships/${membership.id}`, cookie, { roleId: Access.OWNER_ROLE_ID }),
        200,
      );
      assert.deepInclude((yield* check()).decisions[0], { status: "allow" });
      yield* answers(createProject(send, bearer, org), 201);

      // Removed, he loses everything there, and so does the token.
      yield* answers(send.delete(`/v1/memberships/${membership.id}`, cookie), 204);
      yield* answers(send(`/v1/orgs/${org}`, { bearer }), 404);
      const me = yield* send("/v1/me", { bearer }).pipe(bodyAs(Access.Me));
      assert.deepInclude(me, { tokenId: laptop.token.id, followsOwner: true });
    }),
  );

  it.effect(
    "tells a credential whether it follows its owner's account",
    withAdmin(function* ({ send, cookie }, { org }) {
      const followsOwner = (caller: { readonly cookie?: string; readonly bearer?: string }) =>
        send("/v1/me", caller).pipe(
          bodyAs(Access.Me),
          Effect.map((me) => me.followsOwner),
        );
      const laptop = yield* mintAsOwner(send, cookie);
      const agent = yield* mint(send, cookie, viewerOn(org));
      assert.deepStrictEqual(
        [
          yield* followsOwner({ cookie }),
          yield* followsOwner({ bearer: agent.secret }),
          yield* followsOwner({ bearer: laptop.secret }),
        ],
        [false, false, true],
      );
    }),
  );

  it.effect(
    "mints a token that follows its owner and never expires, and refuses one with grants, at mint and by an edit",
    withAdmin(function* ({ send, cookie }, { org }) {
      yield* answers(
        send.post("/v1/me/tokens", cookie, {
          expiresAt: null,
          name: "forever",
          grants: [],
          followsOwner: true,
        }),
        201,
      );
      yield* answers(
        send.post("/v1/me/tokens", cookie, {
          expiresAt: LATER,
          name: "both",
          grants: viewerOn(org),
          followsOwner: true,
        }),
        400,
      );

      const laptop = yield* mintAsOwner(send, cookie);
      const regrant = yield* send.patch(`/v1/me/tokens/${laptop.token.id}`, cookie, {
        grants: viewerOn(org),
      });
      assert.strictEqual(regrant.status, 422);
      assert.deepInclude(regrant.json, { code: "invalid_token_grants", pointer: "/grants" });
      yield* answers(send.patch(`/v1/me/tokens/${laptop.token.id}`, cookie, { name: "desk" }), 200);

      // No edit makes an existing token follow its owner: the field is not an edit's.
      const agent = yield* mint(send, cookie, viewerOn(org));
      yield* answers(
        send.patch(`/v1/me/tokens/${agent.token.id}`, cookie, { followsOwner: true }),
        400,
      );
      const tokens = yield* tokensOf(send, cookie);
      assert.deepStrictEqual(
        Arr.map(tokens, (token) => [token.name, token.followsOwner, token.expiresAt === null]),
        [
          ["agent", false, true],
          ["desk", true, false],
          ["forever", true, true],
        ],
      );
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
        send(`/v1/me/tokens/${agent.token.id}`, { method: "DELETE", bearer: laptop.secret }),
      );
      assert.deepStrictEqual(other.missing, [{ kind: "person" }]);

      yield* answers(send("/v1/auth/logout", { method: "POST", bearer: laptop.secret }), 204);
      yield* answers(send("/v1/me", { bearer: laptop.secret }), 401);
      yield* answers(send("/v1/me", { bearer: agent.secret }), 200);
      yield* answers(send.get("/v1/me", cookie), 200);
      const tokens = yield* tokensOf(send, cookie);
      assert.deepStrictEqual(
        Arr.map(tokens, (token) => [token.name, token.revokedAt === null]),
        [
          ["agent", true],
          ["laptop", false],
        ],
      );
      const history = yield* send
        .get("/v1/history?scope=node&category=access", cookie)
        .pipe(bodyAs(History.HistoryPage));
      assert.deepInclude(history.entries[0], {
        actor: `token:${laptop.token.id}`,
        verb: "access.token.revoked",
      });
    }),
  );

  it.effect(
    "ends the tokens a token once minted when it signs itself out",
    withAdmin(function* ({ send, cookie }, { org }) {
      const laptop = yield* mintAsOwner(send, cookie);
      const child = yield* mint(send, cookie, viewerOn(org));
      const grandchild = yield* mint(send, cookie, viewerOn(org));
      // No token mints another today; one minted before carries its parent.
      yield* TestStore.write(
        SqlClient.SqlClient.use(
          (sql) => sql`
          UPDATE token SET parent_token_id = CASE id
            WHEN ${child.token.id} THEN ${laptop.token.id}
            ELSE ${child.token.id} END
          WHERE id IN (${child.token.id}, ${grandchild.token.id})
        `,
        ),
      );
      yield* answers(send("/v1/auth/logout", { method: "POST", bearer: laptop.secret }), 204);
      for (const bearer of [laptop.secret, child.secret, grandchild.secret]) {
        yield* answers(send("/v1/me", { bearer }), 401);
      }
      yield* answers(send.get("/v1/me", cookie), 200);
    }),
  );

  it.effect(
    "keeps a person's own credentials and invites from every token",
    withAdmin(function* ({ send, cookie }, { org }) {
      const agent = yield* mint(send, cookie, [
        { scope: Access.NODE_SCOPE, roleId: Access.NODE_ADMIN_ROLE_ID },
      ]);
      const laptop = yield* mintAsOwner(send, cookie);
      const sessions = yield* send.get("/v1/me/sessions", cookie).pipe(bodyAs(Access.SessionList));
      const session = sessions.sessions[0];
      if (session === undefined) return assert.fail("signed in");
      const invite = yield* send
        .post("/v1/invites", cookie, {
          scope: Access.orgScope(org),
          roleId: Access.VIEWER_ROLE_ID,
        })
        .pipe(bodyAs(Access.InviteCreated));
      const me = yield* send.get("/v1/me", cookie).pipe(bodyAs(Access.Me));
      const other = yield* send
        .post("/v1/people", cookie, { username: "otto", password: PASSWORD })
        .pipe(bodyAs(System.Person));
      for (const bearer of [agent.secret, laptop.secret]) {
        const personOnly = [
          // A new password is a way in as somebody who exists, the owner included.
          ...Arr.map([me.person.id, other.id], (person) =>
            send(`/v1/people/${person}/reset-password`, {
              method: "POST",
              bearer,
              json: { password: "another long passphrase" },
            }),
          ),
          send("/v1/me/tokens", {
            method: "POST",
            bearer,
            json: { expiresAt: null, name: "child", grants: [] },
          }),
          send(`/v1/me/tokens/${agent.token.id}`, {
            method: "PATCH",
            bearer,
            json: { name: "renamed" },
          }),
          send(`/v1/me/tokens/${agent.token.id}`, { method: "DELETE", bearer }),
          send(`/v1/me/sessions/${session.id}`, { method: "DELETE", bearer }),
          send("/v1/me/invites/accept", { method: "POST", bearer, json: { code: invite.code } }),
        ];
        for (const call of personOnly) {
          const refusal = yield* forbidden(call);
          assert.deepStrictEqual(refusal.missing, [{ kind: "person" }]);
          assert.isUndefined(refusal.extendUrl);
        }
        yield* answers(send("/v1/me", { bearer }), 200);
      }
      // Nothing was reset: both still sign in with what they had.
      yield* signIn(send);
      yield* signIn(send, "otto");
    }),
  );

  it.effect(
    "lets a token make new people and end sessions where its rights reach, and shows it",
    withAdmin(function* ({ send, cookie }, { org }) {
      const laptop = yield* mintAsOwner(send, cookie);
      const bearer = laptop.secret;
      const made = yield* send("/v1/people", {
        method: "POST",
        bearer,
        json: { username: "nina", password: PASSWORD },
      }).pipe(bodyAs(System.Person));
      yield* answers(
        send("/v1/invites", {
          method: "POST",
          bearer,
          json: { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
        }),
        201,
      );
      const nina = yield* signIn(send, "nina");
      yield* answers(send(`/v1/people/${made.id}/sessions`, { method: "DELETE", bearer }), 204);
      yield* answers(send.get("/v1/me", nina), 401);
      const history = yield* send
        .get("/v1/history?scope=node&category=access", cookie)
        .pipe(bodyAs(History.HistoryPage));
      assert.includeMembers(
        Arr.map(
          Arr.filter(history.entries, (entry) => entry.actor === `token:${laptop.token.id}`),
          (entry) => entry.verb,
        ),
        ["person.created", "person.signedOut"],
      );
    }),
  );

  it.effect(
    "lets a token granted node permissions act on the node as a person would",
    withAdmin(function* ({ send, cookie }) {
      const reader = yield* mint(send, cookie, [
        { scope: Access.NODE_SCOPE, permission: "node.read" },
      ]);
      yield* answers(send("/v1/node/health", { bearer: reader.secret }), 200);
      const createOrg = (bearer: string) =>
        send("/v1/orgs", {
          method: "POST",
          bearer,
          json: { name: "agents", budget: ADMIN.budget },
        });
      const refusal = yield* forbidden(createOrg(reader.secret));
      assert.deepStrictEqual(refusal.missing, [
        { kind: "permission", permission: "node.orgs", scope: Access.NODE_SCOPE },
      ]);
      assertExtends(refusal.extendUrl, reader.token.id, refusal.missing);

      const writer = yield* mint(send, cookie, [
        { scope: Access.NODE_SCOPE, permission: "node.orgs" },
        { scope: Access.NODE_SCOPE, permission: "node.recipes" },
        { scope: Access.NODE_SCOPE, permission: "node.operate" },
      ]);
      yield* answers(createOrg(writer.secret), 201);
      const people = yield* mint(send, cookie, [
        { scope: Access.NODE_SCOPE, roleId: Access.NODE_ADMIN_ROLE_ID },
      ]);
      yield* answers(send("/v1/people", { bearer: people.secret }), 200);

      // The node's settings, its updates and its own backups, to a token as well.
      const full = yield* mint(send, cookie, [
        { scope: Access.NODE_SCOPE, permission: "node.settings" },
      ]);
      const settings = { maxConcurrentStarts: 2, readyTimeoutSeconds: 90, revision: 1 };
      const adminOnly = (bearer: string) => [
        send("/v1/system/starts", { bearer }),
        send("/v1/system/starts", { method: "PUT", bearer, json: settings }),
        send("/v1/system/backups", { method: "POST", bearer }),
      ];
      for (const call of adminOnly(writer.secret)) {
        const lacking = yield* forbidden(call);
        assert.deepStrictEqual(lacking.missing, [
          { kind: "permission", permission: "node.settings", scope: Access.NODE_SCOPE },
        ]);
        assertExtends(lacking.extendUrl, writer.token.id, lacking.missing);
      }
      const done = yield* Effect.all(adminOnly(full.secret), { concurrency: 1 });
      assert.deepStrictEqual(
        Arr.map(done, (sent) => sent.status),
        [200, 200, 201],
        "start settings read and saved, alloco.db backed up",
      );
    }),
  );
});
