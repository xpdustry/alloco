/**
 * A token is allowed what both it and its owner hold. A refusal says what was missing and, when
 * the owner holds it, links the owner to the page that adds it: absolute once the node has a
 * public panel address.
 */
import { Access, type Ids } from "@alloco/contract";
import { TokenExtension } from "@alloco/contract/pure";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { ADMIN } from "#access/TestAccess.ts";
import { Domains } from "#catalog/Domains.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  as,
  Created,
  elsewhere,
  forbidden,
  harness,
  inviteBob,
  PROJECT,
  type Send,
  signIn,
} from "./TestHttp.ts";

const PANEL = "panel.example.com";

const mint = (send: Send, cookie: string, grants: ReadonlyArray<Access.TokenGrant>) =>
  send("/v1/me/tokens", { method: "POST", cookie, json: { name: "agent", grants } }).pipe(
    Effect.flatMap((sent) => as(Created)(sent.json)),
  );

const viewerOn = (org: Ids.OrgId): ReadonlyArray<Access.TokenGrant> => [
  { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
];

const createProject = (send: Send, bearer: string, org: Ids.OrgId) =>
  send(`/v1/orgs/${org}/projects`, { method: "POST", bearer, json: PROJECT });

const levelsOf = (missing: ReadonlyArray<Access.MissingRight>) =>
  Arr.flatMap(missing, (right) =>
    right.kind === "level" && right.level !== "none"
      ? [{ category: right.category, level: right.level, scope: right.scope }]
      : [],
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
  assert.deepStrictEqual(parsed, { tokenId: token, add: levelsOf(missing), reason: null });
  return url;
};

layer(TestStore.platform, { buildPerTest: true })("api/Tokens", (it) => {
  it.effect(
    "links the owner to what their token lacks, relative until the panel has a public address",
    () =>
      TestLifecycle.world(({ admin, org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
          const viewer = yield* mint(send, cookie, viewerOn(org));

          const before = yield* forbidden(createProject(send, viewer.secret, org));
          assert.isNotEmpty(levelsOf(before.missing));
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
            send(`/v1/me/tokens/${viewer.token.id}`, {
              method: "PATCH",
              cookie,
              json: {
                grants: [...viewerOn(org), ...levelsOf(after.missing)],
              },
            }),
            200,
          );
          yield* answers(createProject(send, viewer.secret, org), 201);
        }),
      ),
  );

  it.effect(
    "offers no link for what the owner lacks too, and hides what the token cannot see",
    () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const cookie = yield* signIn(send);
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
          yield* answers(send(`/v1/projects/${away.project.id}`, { cookie }), 200);
        }),
      ),
  );

  it.effect("decides checks as allow or deny, with the owner's link on a deny", () =>
    TestLifecycle.world(({ admin, org }) =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const cookie = yield* signIn(send);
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
          }).pipe(Effect.flatMap((sent) => as(Access.CheckResult)(sent.json)));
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
    ),
  );

  it.effect("keeps a person's own credentials and invites from every token", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const cookie = yield* signIn(send);
        const agent = yield* mint(send, cookie, [
          { scope: Access.NODE_SCOPE, roleId: Access.NODE_ADMIN_ROLE_ID },
        ]);
        const sessions = yield* send("/v1/me/sessions", { cookie }).pipe(
          Effect.flatMap((sent) => as(Access.SessionList)(sent.json)),
        );
        const session = sessions.sessions[0];
        if (session === undefined) return assert.fail("signed in");
        const invite = yield* send("/v1/invites", {
          method: "POST",
          cookie,
          json: { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
        }).pipe(Effect.flatMap((sent) => as(Access.InviteCreated)(sent.json)));
        const bearer = agent.secret;
        const personOnly = [
          send("/v1/me/tokens", { method: "POST", bearer, json: { name: "child", grants: [] } }),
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
      }),
    ),
  );

  it.effect("lets a token granted Node levels act on the node as a person would", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const cookie = yield* signIn(send);
        const reader = yield* mint(send, cookie, [
          { scope: Access.NODE_SCOPE, category: "node", level: "read" },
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
          { kind: "level", category: "node", level: "write", scope: Access.NODE_SCOPE },
        ]);
        assertExtends(refusal.extendUrl, reader.token.id, refusal.missing);

        const writer = yield* mint(send, cookie, [
          { scope: Access.NODE_SCOPE, category: "node", level: "write" },
        ]);
        yield* answers(createOrg(writer.secret), 201);
        const people = yield* mint(send, cookie, [
          { scope: Access.NODE_SCOPE, roleId: Access.NODE_ADMIN_ROLE_ID },
        ]);
        yield* answers(send("/v1/people", { bearer: people.secret }), 200);

        // Node full is the node's settings, its updates and its own backups, to a token as well.
        const full = yield* mint(send, cookie, [
          { scope: Access.NODE_SCOPE, category: "node", level: "full" },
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
            { kind: "level", category: "node", level: "full", scope: Access.NODE_SCOPE },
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
    ),
  );
});
