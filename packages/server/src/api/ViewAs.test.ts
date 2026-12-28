/** A session that sees the node as someone else: who may, what it shows, and how it ends. */
import { Access, Catalog, History, SessionEndpoints, System } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";

import { ADMIN } from "#access/TestAccess.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  as,
  bodyAs,
  Created,
  elsewhere,
  inviteBob,
  PASSWORD,
  type Send,
  signIn,
  typeOf,
  watch,
  withSeed,
} from "./TestHttp.ts";

const Refused = Schema.Struct({ detail: Schema.String });

const meOf = (send: Send, cookie: string) =>
  send.get("/v1/me", cookie).pipe(bodyAs(SessionEndpoints.MeSnapshot));

/** Who a session sees the node as, and whose it is. */
const eyesOf = (send: Send, cookie: string) =>
  Effect.map(meOf(send, cookie), (me) => [me.person.username, me.viewing?.by.username ?? null]);

const orgsOf = (send: Send, cookie: string) =>
  send.get("/v1/orgs", cookie).pipe(
    bodyAs(Access.OrganisationList),
    Effect.map((list) => Arr.map(list.organisations, (org) => org.name)),
  );

const view = (send: Send, cookie: string, person: string) =>
  send.post(`/v1/people/${person}/view`, cookie);

const stop = (send: Send, cookie: string) => send("/v1/me/view", { method: "DELETE", cookie });

/** The views filed in the node's history, oldest first: who, what, and as whom. */
const filed = (send: Send, cookie: string) =>
  send.get("/v1/history?scope=node", cookie).pipe(
    bodyAs(History.HistoryPage),
    Effect.map((list) =>
      Arr.reverse(
        Arr.flatMap(list.entries, (entry) =>
          entry.verb.startsWith("person.view.")
            ? [`${entry.actorName?.name ?? "?"} ${entry.verb} ${String(entry.detail["member"])}`]
            : [],
        ),
      ),
    ),
  );

const SEEN = [
  `${ADMIN.username} person.view.started bob`,
  `${ADMIN.username} person.view.ended bob`,
];
const ITSELF = [ADMIN.username, null];
const AS_BOB = ["bob", ADMIN.username];

layer(TestStore.platform, { buildPerTest: true })("viewing as someone else", (it) => {
  it.effect(
    "shows what they see and no more, changes nothing, and gives the session back",
    withSeed(function* ({ send, cookie, first, project }, { org }) {
      yield* elsewhere(send, cookie);
      const { person } = yield* inviteBob(send, cookie, Access.orgScope(org));
      const bob = yield* signIn(send, "bob");
      const mine = yield* orgsOf(send, cookie);

      yield* answers(view(send, cookie, person.id), 204);
      const me = yield* meOf(send, cookie);
      assert.strictEqual(me.person.username, "bob");
      assert.deepStrictEqual(me.node, []);
      assert.deepStrictEqual(me.organisations, (yield* meOf(send, bob)).organisations);
      assert.deepStrictEqual(yield* orgsOf(send, cookie), yield* orgsOf(send, bob));
      assert.isBelow((yield* orgsOf(send, cookie)).length, mine.length);
      yield* answersProblem(send.get("/v1/people", cookie), 403);

      // Bob, a Viewer, is refused for his own sake; what he may do is refused for the view's.
      const start = yield* send
        .post(`/v1/units/${first.id}/actions/start`, cookie)
        .pipe(bodyAs(Refused));
      assert.strictEqual(start.detail, "Missing rights.");
      const mint = yield* send.post("/v1/me/tokens", cookie, {
        name: "x",
        grants: [{ scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID }],
        expiresAt: null,
      });
      assert.strictEqual(mint.status, 403);
      assert.include((yield* as(Refused)(mint.json)).detail, "read-only");

      // Where Bob is signed in, and his tokens, stay his.
      yield* answersProblem(send.get("/v1/me/sessions", cookie), 403);
      yield* answersProblem(send.get("/v1/me/tokens", cookie), 403);
      assert.deepStrictEqual(yield* eyesOf(send, bob), ["bob", null]);

      yield* answers(stop(send, cookie), 204);
      yield* answers(stop(send, cookie), 204);
      assert.deepStrictEqual(yield* eyesOf(send, cookie), ITSELF);
      assert.deepStrictEqual(yield* orgsOf(send, cookie), mine);
      yield* send
        .patch(`/v1/projects/${project.id}`, cookie, { name: "mine again", revision: 1 })
        .pipe(bodyAs(Catalog.Project));
      assert.deepStrictEqual(yield* filed(send, cookie), SEEN, "once each, under the admin's name");
    }),
  );

  it.effect(
    "takes covering all they hold, and is never of oneself, the disabled, or by a token",
    withSeed(function* ({ send, cookie }, { org }) {
      const { person } = yield* inviteBob(send, cookie, Access.orgScope(org));
      const bob = yield* signIn(send, "bob");
      const steward = yield* send
        .post("/v1/node/roles", cookie, {
          name: "Steward",
          permissions: [
            "members.read",
            "members.manage",
            "roles.manage",
            "shares.manage",
            "people.manage",
            "people.impersonate",
            "node.access",
          ],
        })
        .pipe(bodyAs(Access.Role));
      const sam = yield* send
        .post("/v1/people", cookie, { username: "sam", password: PASSWORD })
        .pipe(bodyAs(System.Person));
      yield* answers(
        send.post("/v1/memberships", cookie, {
          personId: sam.id,
          scope: Access.NODE_SCOPE,
          roleId: steward.id,
        }),
        201,
      );
      const admin = (yield* meOf(send, cookie)).person.id;
      const token = yield* send
        .post("/v1/me/tokens", cookie, {
          name: "root",
          grants: [],
          followsOwner: true,
          expiresAt: null,
        })
        .pipe(bodyAs(Created));
      yield* answersProblem(view(send, bob, sam.id), 403);
      yield* answersProblem(view(send, yield* signIn(send, "sam"), person.id), 403);
      yield* answersProblem(view(send, cookie, admin), 403);
      yield* answersProblem(
        send(`/v1/people/${person.id}/view`, { method: "POST", bearer: token.secret }),
        403,
      );
      yield* answers(send.patch(`/v1/people/${sam.id}`, cookie, { disabled: true }), 200);
      yield* answersProblem(view(send, cookie, sam.id), 403);
      assert.deepStrictEqual(yield* eyesOf(send, cookie), ITSELF);
      assert.deepStrictEqual(yield* filed(send, cookie), []);
    }),
  );

  it.effect(
    "does not go from one view to another, and ends by the hour or by signing out",
    withSeed(function* ({ send, cookie }, { org }) {
      const { person } = yield* inviteBob(send, cookie, Access.orgScope(org));
      const other = yield* signIn(send);
      yield* answers(view(send, cookie, person.id), 204);
      yield* answersProblem(view(send, cookie, person.id), 403);
      assert.deepStrictEqual(yield* eyesOf(send, other), ITSELF, "one session, not the person");

      const until = Option.getOrThrow(
        Option.fromNullishOr((yield* meOf(send, cookie)).viewing),
      ).until;
      const left = DateTime.toEpochMillis(until) - (yield* DateTime.now).epochMilliseconds;
      assert.isAtMost(left, 60 * 60 * 1000);
      yield* TestClock.adjust("59 minutes");
      assert.deepStrictEqual(yield* eyesOf(send, cookie), AS_BOB);
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual(yield* eyesOf(send, cookie), ITSELF);

      yield* answers(view(send, cookie, person.id), 204);
      yield* answers(send.post("/v1/auth/logout", cookie), 204);
      yield* answersProblem(send.get("/v1/me", cookie), 401);
      assert.deepStrictEqual(yield* filed(send, other), [SEEN[0], SEEN[0], SEEN[1]]);
    }),
  );

  it.effect(
    "ends once they are disabled, or the viewer no longer covers them",
    withSeed(function* ({ send, cookie }, { org }) {
      const { person } = yield* inviteBob(send, cookie, Access.orgScope(org));
      const nora = yield* send
        .post("/v1/people", cookie, { username: "nora", password: PASSWORD })
        .pipe(bodyAs(System.Person));
      const held = yield* send
        .post("/v1/memberships", cookie, {
          personId: nora.id,
          scope: Access.NODE_SCOPE,
          roleId: Access.NODE_ADMIN_ROLE_ID,
        })
        .pipe(bodyAs(Access.Membership));
      const hers = yield* signIn(send, "nora");
      yield* answers(view(send, hers, person.id), 204);
      yield* answers(view(send, cookie, person.id), 204);
      const other = yield* signIn(send);

      yield* answers(
        send.patch(`/v1/memberships/${held.id}`, other, { roleId: Access.NODE_VIEWER_ROLE_ID }),
        200,
      );
      assert.deepStrictEqual(yield* eyesOf(send, hers), ["nora", null]);
      assert.deepStrictEqual(yield* eyesOf(send, cookie), AS_BOB);
      yield* answers(send.patch(`/v1/people/${person.id}`, other, { disabled: true }), 200);
      assert.deepStrictEqual(yield* eyesOf(send, cookie), ITSELF);
    }),
  );

  it.effect(
    "tells every open tab of the session as a view starts and ends",
    withSeed(function* ({ send, cookie }, { org }) {
      const { person } = yield* inviteBob(send, cookie, Access.orgScope(org));
      const open = (scope: string) =>
        Effect.flatMap(send.get(`/v1/events?scope=${scope}`, cookie), (opened) =>
          Effect.tap(watch(opened), (live) => live.next),
        );
      const tabs = [yield* open("me"), yield* open(`org:${org}`)];
      const told = Effect.forEach(tabs, (tab) => Effect.map(tab.next, typeOf), { concurrency: 1 });
      yield* answers(view(send, cookie, person.id), 204);
      assert.deepStrictEqual(
        yield* told,
        Arr.map(tabs, () => "capabilities.invalidated"),
      );
      yield* answers(stop(send, cookie), 204);
      assert.deepStrictEqual(
        yield* told,
        Arr.map(tabs, () => "capabilities.invalidated"),
      );
    }),
  );

  it.effect(
    "closes a view's event stream as its hour ends, so the tab asks again who it is",
    withSeed(function* ({ send, cookie }, { org }) {
      const { person } = yield* inviteBob(send, cookie, Access.orgScope(org));
      yield* answers(view(send, cookie, person.id), 204);
      const live = yield* Effect.flatMap(send.get("/v1/events?scope=me", cookie), watch);
      yield* live.next;
      yield* TestClock.adjust("1 hour");
      const rest = yield* live.rest;
      assert.isTrue(Arr.every(rest, (frame) => frame.startsWith(": ping")));
    }),
  );
});
