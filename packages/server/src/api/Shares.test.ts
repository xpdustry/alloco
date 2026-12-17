import { Access, Catalog, History, type Ids, Runtime } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

import { ADMIN } from "#access/TestAccess.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  bodyAs,
  Created,
  done,
  elsewhere,
  inviteBob,
  seed,
  type Send,
  signIn,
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
          grants: [{ scope: Access.orgScope(org), roleId: Access.OWNER_ROLE_ID }],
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
});
