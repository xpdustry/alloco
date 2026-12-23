import { Access, Catalog, History, Ids, Runtime } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import { ADMIN, select } from "#access/TestAccess.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { type CommitBody, CommitCoordinator } from "#store/Commit.ts";
import { StoreFull } from "#store/Errors.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  asUnit,
  bodyAs,
  Created,
  done,
  elsewhere,
  inviteBob,
  refused,
  seed,
  type Send,
  signIn,
  typeOf,
  watch,
  withApi,
} from "./TestHttp.ts";

/** Org A shares one of its servers with Org B, whose Owner, Bob, holds nothing in Org A. */
const shared = Effect.fn("Shares.shared")(function* (send: Send, org: Ids.OrgId) {
  const admin = yield* signIn(send);
  const { first } = yield* seed(send, admin, org);
  const other = yield* elsewhere(send, admin);
  yield* inviteBob(send, admin, Access.orgScope(other.org.id), Access.OWNER_ROLE_ID);
  const bob = yield* signIn(send, "bob");
  const share = yield* send
    .post("/v1/shares", admin, { scope: Access.unitScope(first.id), receivingOrgId: other.org.id })
    .pipe(bodyAs(Access.Share));
  return { admin, bob, first, other, share };
});

/** `unit` starts after `after`, as the start order editor records it. */
const startsAfter = (unit: Ids.UnitId, after: Ids.UnitId) =>
  Effect.flatMap(CommitCoordinator, (commits) =>
    commits.commit(
      SqlClient.SqlClient.use((sql) =>
        Effect.as(
          sql`INSERT INTO unit_dependency (unit_id, starts_after_unit_id) VALUES (${unit}, ${after})`,
          { result: undefined },
        ),
      ),
    ),
  );

const stateOf = (send: Send, cookie: string, unit: Ids.UnitId, action: string) =>
  send.post(`/v1/units/${unit}/actions/${action}`, cookie).pipe(
    bodyAs(Runtime.PowerActionResult),
    Effect.map((result) => result.state),
  );

layer(TestStore.platform, { buildPerTest: true })("api shares", (it) => {
  it.effect(
    "name a shared server to its receivers, and give them nothing else of it",
    withApi(function* ({ send }, { org }) {
      const { bob, first, other, share } = yield* shared(send, org);
      const { incoming } = yield* send
        .get(`/v1/orgs/${other.org.id}/shares`, bob)
        .pipe(bodyAs(Access.SharesOverview));
      assert.deepStrictEqual(
        Arr.map(incoming, (each) => [each.id, each.name, each.sourceOrganisationName]),
        [[share.id, first.name, "xpdustry"]],
      );
      const unit = `/v1/units/${first.id}`;
      for (const read of [
        unit,
        `${unit}/metrics`,
        `${unit}/runs`,
        `${unit}/ports`,
        `${unit}/variables`,
        `/v1/projects/${first.projectId}`,
        `/v1/events?scope=unit:${first.id}`,
      ]) {
        yield* answersProblem(send.get(read, bob), 404);
      }
      yield* answersProblem(send.post(`${unit}/actions/start`, bob), 404);
    }),
  );

  it.effect(
    "never bring a shared server's events to its receivers",
    withApi(function* ({ send }, { org }) {
      const { admin, bob, first, other } = yield* shared(send, org);
      const opened = yield* send.get(`/v1/events?scope=org:${other.org.id}`, bob);
      assert.strictEqual(opened.status, 200);
      const live = yield* watch(opened);
      const opening = yield* live.next;
      assert.strictEqual(opening, ": open");
      yield* TestLifecycle.desire(first.id);
      yield* answers(send.post(`/v1/units/${first.id}/actions/start`, admin), 200);
      yield* TestLifecycle.started(first.id);
      const own = yield* send
        .post(`/v1/orgs/${other.org.id}/projects`, bob, { name: "sentinel" })
        .pipe(bodyAs(Catalog.Project));
      const frames: Array<string> = [];
      while (!frames.some((frame) => frame.includes(own.id))) {
        const frame = yield* live.next;
        frames.push(frame);
      }
      assert.deepStrictEqual(
        Arr.filter(frames, (frame) => frame.includes(first.id)),
        [],
      );
    }),
  );

  it.effect(
    "take a receiver's start order off a shared server when revoked, so its owner can delete it",
    withApi(function* ({ send }, { org }) {
      const { admin, bob, first, other, share } = yield* shared(send, org);
      yield* startsAfter(other.unit.id, first.id);
      const unit = (who: string) =>
        send.get(`/v1/units/${other.unit.id}`, who).pipe(
          bodyAs(Catalog.UnitSnapshot),
          Effect.map((snapshot) => snapshot.unit),
        );
      const before = yield* unit(bob);
      assert.deepStrictEqual(before.startsAfter, [first.id]);
      const opened = yield* send.get(`/v1/events?scope=unit:${other.unit.id}`, bob);
      const live = yield* watch(opened);
      assert.strictEqual(yield* live.next, ": open");

      yield* answers(send.delete(`/v1/shares/${share.id}`, admin), 204);
      const after = yield* unit(bob);
      assert.deepStrictEqual(after.startsAfter, [], "the foreign server is named no more");
      assert.isAbove(after.revision, before.revision, "an edit made over it is stale");
      let frame = yield* live.next;
      while (!(typeOf(frame) === "resource.changed" && frame.includes(other.unit.id))) {
        frame = yield* live.next;
      }
      yield* done(send, admin, send.delete(`/v1/units/${first.id}`, admin));
    }),
  );

  it.effect(
    "name in a start order loop only the servers the caller sees, and count the rest",
    withApi(function* ({ send }, { org }) {
      const { admin, first, other } = yield* shared(send, org);
      // Elsewhere shares its server back; behind it, one it shares with nobody closes the loop.
      yield* send.post("/v1/shares", admin, {
        scope: Access.unitScope(other.unit.id),
        receivingOrgId: org,
      });
      const hidden = yield* send
        .post(`/v1/projects/${other.project.id}/units`, admin, { name: "hidden", kind: "game" })
        .pipe(asUnit);
      yield* startsAfter(other.unit.id, hidden.id);
      yield* startsAfter(hidden.id, first.id);
      yield* inviteBob(send, admin, Access.orgScope(org), Access.OWNER_ROLE_ID, "cid");
      const cid = yield* signIn(send, "cid");
      const { unit } = yield* send
        .get(`/v1/units/${first.id}`, cid)
        .pipe(bodyAs(Catalog.UnitSnapshot));
      const looped = yield* refused(
        send.patch(`/v1/units/${first.id}`, cid, {
          revision: unit.revision,
          startsAfter: [other.unit.id],
        }),
        422,
      );
      assert.deepStrictEqual(looped, {
        code: "dependency_cycle",
        detail: `The start order would loop: ${first.id} → 2 other servers → ${first.id}.`,
      });
    }),
  );

  it.effect(
    "let a receiver's server wait for a shared server only while the share lives",
    withApi(function* ({ send }, { org }) {
      const { admin, first, other, share } = yield* shared(send, org);
      yield* startsAfter(other.unit.id, first.id);
      yield* TestLifecycle.desire(other.unit.id);
      yield* stateOf(send, admin, other.unit.id, "start");
      // A live share is waited for, until a person starts it anyway.
      yield* TestLifecycle.unitIs(other.unit.id, (unit) => unit.state === "waiting");
      yield* stateOf(send, admin, other.unit.id, "cancel-wait");
      yield* TestLifecycle.unitIs(other.unit.id, (unit) => unit.state === "running");
      yield* stateOf(send, admin, other.unit.id, "stop");

      // A revoked share is not: the start runs at once, never waiting its 120 s out.
      yield* answers(send.delete(`/v1/shares/${share.id}`, admin), 204);
      yield* stateOf(send, admin, other.unit.id, "start");
      yield* TestLifecycle.started(other.unit.id);
    }),
  );

  /** Each end of a share in `org`'s History: who, why, and all it says. */
  const endsIn = Effect.fn("Shares.endsIn")(function* (send: Send, cookie: string, org: Ids.OrgId) {
    const { entries } = yield* send
      .get(`/v1/history?scope=org:${org}&category=access`, cookie)
      .pipe(bodyAs(History.HistoryPage));
    return Arr.map(
      Arr.filter(entries, (entry) => entry.verb === "access.share.revoked"),
      (entry) => [entry.actor, entry.actorName?.name, entry.detail["because"]],
    );
  });

  it.effect(
    "end in both Histories when the server is deleted, naming who asked only on its side",
    withApi(function* ({ send }, { org }) {
      const admin = yield* signIn(send);
      const { first } = yield* seed(send, admin, org);
      const other = yield* elsewhere(send, admin);
      const bob = yield* inviteBob(send, admin, Access.orgScope(org), Access.OWNER_ROLE_ID);
      const cookie = yield* signIn(send, "bob");
      yield* answers(
        send.post("/v1/shares", admin, {
          scope: Access.unitScope(first.id),
          receivingOrgId: other.org.id,
        }),
        201,
      );
      yield* done(send, cookie, send.delete(`/v1/units/${first.id}`, cookie));
      const source = yield* endsIn(send, admin, org);
      assert.deepStrictEqual(source, [[`person:${bob.person.id}`, "bob", "server_deleted"]]);
      const receiver = yield* endsIn(send, admin, other.org.id);
      assert.deepStrictEqual(receiver, [["other-organisation", undefined, "server_deleted"]]);
    }),
  );

  it.effect(
    "still name who asked on their own side once their token is gone",
    withApi(function* ({ send }, { org }) {
      const { admin, first, other } = yield* shared(send, org);
      const { token } = yield* send
        .post("/v1/me/tokens", admin, {
          name: "cleanup",
          expiresAt: null,
          // It reached both sides, so only its revocation hides it from the other.
          grants: [org, other.org.id].map((each) => ({
            scope: Access.orgScope(each),
            roleId: Access.OWNER_ROLE_ID,
          })),
        })
        .pipe(bodyAs(Created));
      yield* answers(send.delete(`/v1/me/tokens/${token.id}`, admin), 204);
      yield* TestCatalog.retire(first.id, `token:${token.id}`);
      const source = yield* endsIn(send, admin, org);
      assert.deepStrictEqual(source, [[`token:${token.id}`, "cleanup", "server_deleted"]]);
      const receiver = yield* endsIn(send, admin, other.org.id);
      assert.deepStrictEqual(receiver, [["other-organisation", undefined, "server_deleted"]]);
    }),
  );

  it.effect(
    "end in the source's History when the receiving organisation is deleted",
    withApi(function* ({ send }, { org }) {
      const admin = yield* signIn(send);
      const { first } = yield* seed(send, admin, org);
      const doomed = yield* send
        .post("/v1/orgs", admin, { name: "doomed", budget: ADMIN.budget })
        .pipe(bodyAs(Access.Organisation));
      yield* answers(
        send.post("/v1/shares", admin, {
          scope: Access.unitScope(first.id),
          receivingOrgId: doomed.id,
        }),
        201,
      );
      yield* answers(send.delete(`/v1/orgs/${doomed.id}`, admin), 204);
      const ends = yield* endsIn(send, admin, org);
      assert.deepStrictEqual(
        ends.map(([, name, because]) => [name, because]),
        [[ADMIN.username, "organisation_deleted"]],
      );
    }),
  );

  it.effect(
    "end as of the attempt that deletes the server, not one a full disk refused",
    withApi(function* ({ send }, { org }) {
      const { admin, bob, first, other } = yield* shared(send, org);
      const now = yield* Clock.currentTimeMillis;
      const { secret } = yield* send
        .post("/v1/me/tokens", admin, {
          name: "cleanup",
          expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 100)),
          grants: [],
          followsOwner: true,
        })
        .pipe(bodyAs(Created));
      const commits = yield* CommitCoordinator;
      const { commit } = commits;
      const refused = yield* Deferred.make<void>();
      let full = true;
      Object.assign(commits, {
        commit: <A, E>(body: CommitBody<A, E>) =>
          commit(
            Effect.tap(body, ({ events = [] }) => {
              const deletes = events.some(
                (event) => event.type === "resource.deleted" && event.resourceId === first.id,
              );
              if (!full || !deletes) return Effect.void;
              full = false;
              return Effect.andThen(
                Deferred.succeed(refused, undefined),
                StoreFull.make({ operation: "commit" }),
              );
            }),
          ),
      });
      const deleting = yield* Effect.forkChild(
        done(send, admin, send(`/v1/units/${first.id}`, { method: "DELETE", bearer: secret })),
      );
      yield* Deferred.await(refused);
      yield* TestClock.adjust("50 millis");
      const late = yield* send
        .post("/v1/orgs", admin, { name: "late", budget: ADMIN.budget })
        .pipe(bodyAs(Access.Organisation));
      yield* answers(
        send.post("/v1/shares", admin, {
          scope: Access.unitScope(first.id),
          receivingOrgId: late.id,
        }),
        201,
      );
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(deleting);

      const receiver = yield* endsIn(send, bob, other.org.id);
      assert.deepStrictEqual(receiver, [["other-organisation", undefined, "server_deleted"]]);
      const { entries } = yield* send
        .get(`/v1/history?scope=org:${late.id}&category=access&search=share`, admin)
        .pipe(bodyAs(History.HistoryPage));
      assert.deepStrictEqual(
        entries.map((entry) => entry.verb),
        ["access.share.revoked", "access.share.created"],
      );
    }),
  );

  it.effect.each(["organisation", "project", "missing server"] as const)(
    "never keep a place from being deleted when one names a %s",
    (named) =>
      withApi(function* ({ send }, { org }) {
        const admin = yield* signIn(send);
        const doomed = yield* send
          .post("/v1/orgs", admin, { name: "doomed", budget: ADMIN.budget })
          .pipe(bodyAs(Access.Organisation));
        const project = yield* send
          .post(`/v1/orgs/${org}/projects`, admin, { name: "empty" })
          .pipe(bodyAs(Catalog.Project));
        const gone = yield* Ids.make("unt");
        const scope = {
          organisation: Access.orgScope(org),
          project: Access.projectScope(project.id),
          "missing server": Access.unitScope(gone),
        }[named];
        const share = yield* Ids.make("shr");
        // The API makes no such share, but the store accepts one.
        yield* TestStore.write(
          SqlClient.SqlClient.use(
            (sql) => sql`
              INSERT INTO share
                (id, source_organisation_id, scope, receiving_organisation_id, created_at)
              VALUES (${share}, ${org}, ${scope}, ${doomed.id}, 0)
            `,
          ),
        );
        const place = named === "project" ? `projects/${project.id}` : `orgs/${doomed.id}`;
        yield* answers(send.delete(`/v1/${place}`, admin), 204);
        const ended = yield* select`SELECT revoked_at IS NOT NULL FROM share WHERE id = ${share}`;
        assert.deepStrictEqual(ended, [[1]]);
        const filed = yield* endsIn(send, admin, org);
        assert.deepStrictEqual(filed, []);
      })(),
  );
});
