import { Access, Catalog, History, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { ADMIN, select } from "#access/TestAccess.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import {
  answers,
  asUnit,
  bodyAs,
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
    .post("/api/shares", admin, { scope: Access.unitScope(first.id), receivingOrgId: other.org.id })
    .pipe(bodyAs(Access.Share));
  return { admin, bob, first, other, share };
});

/** `unit` starts after `after`, as the start order editor records it. */
const startsAfter = (unit: Ids.UnitId, after: Ids.UnitId) =>
  Effect.flatMap(CommitCoordinator, (commits) =>
    commits.commit(
      WriteSql.use((sql) =>
        Effect.as(
          sql`INSERT INTO unit_dependency (unit_id, starts_after_unit_id) VALUES (${unit}, ${after})`,
          { result: undefined },
        ),
      ),
    ),
  );

layer(TestStore.platform, { buildPerTest: true })("api shares", (it) => {
  it.effect(
    "never bring a shared server's events to its receivers",
    withApi(function* ({ send }, { org }) {
      const { admin, bob, first, other } = yield* shared(send, org);
      const opened = yield* send.get("/api/events?scope=all", bob);
      assert.strictEqual(opened.status, 200);
      const live = yield* watch(opened);
      const opening = yield* live.next;
      assert.strictEqual(opening, ": open");
      yield* TestLifecycle.desire(first.id);
      yield* answers(send.post(`/api/units/${first.id}/actions/start`, admin), 200);
      yield* TestLifecycle.started(first.id);
      const own = yield* send
        .post(`/api/orgs/${other.org.id}/projects`, bob, { name: "sentinel" })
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
        send.get(`/api/units/${other.unit.id}`, who).pipe(
          bodyAs(Catalog.UnitSnapshot),
          Effect.map((snapshot) => snapshot.unit),
        );
      const before = yield* unit(bob);
      assert.deepStrictEqual(before.startsAfter, [first.id]);
      const opened = yield* send.get("/api/events?scope=all", bob);
      const live = yield* watch(opened);
      assert.strictEqual(yield* live.next, ": open");

      yield* answers(send.delete(`/api/shares/${share.id}`, admin), 204);
      const after = yield* unit(bob);
      assert.deepStrictEqual(after.startsAfter, [], "the foreign server is named no more");
      assert.isAbove(after.revision, before.revision, "an edit made over it is stale");
      let frame = yield* live.next;
      while (!(typeOf(frame) === "resource.changed" && frame.includes(other.unit.id))) {
        frame = yield* live.next;
      }
      yield* done(send, admin, send.delete(`/api/units/${first.id}`, admin));
    }),
  );

  it.effect(
    "name in a start order loop only the servers the caller sees, and count the rest",
    withApi(function* ({ send }, { org }) {
      const { admin, first, other } = yield* shared(send, org);
      // Elsewhere shares its server back; behind it, one it shares with nobody closes the loop.
      yield* send.post("/api/shares", admin, {
        scope: Access.unitScope(other.unit.id),
        receivingOrgId: org,
      });
      const hidden = yield* send
        .post(`/api/projects/${other.project.id}/units`, admin, { name: "hidden", kind: "game" })
        .pipe(asUnit);
      yield* startsAfter(other.unit.id, hidden.id);
      yield* startsAfter(hidden.id, first.id);
      yield* inviteBob(send, admin, Access.orgScope(org), Access.OWNER_ROLE_ID, "cid");
      const cid = yield* signIn(send, "cid");
      const { unit } = yield* send
        .get(`/api/units/${first.id}`, cid)
        .pipe(bodyAs(Catalog.UnitSnapshot));
      const looped = yield* refused(
        send.patch(`/api/units/${first.id}`, cid, {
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

  /** Each end of a share in `org`'s History: who, why, and all it says. */
  const endsIn = Effect.fn("Shares.endsIn")(function* (send: Send, cookie: string, org: Ids.OrgId) {
    const { entries } = yield* send
      .get(`/api/history?scope=org:${org}&category=access`, cookie)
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
        send.post("/api/shares", admin, {
          scope: Access.unitScope(first.id),
          receivingOrgId: other.org.id,
        }),
        201,
      );
      yield* done(send, cookie, send.delete(`/api/units/${first.id}`, cookie));
      const source = yield* endsIn(send, admin, org);
      assert.deepStrictEqual(source, [[`person:${bob.person.id}`, "bob", "server_deleted"]]);
      const receiver = yield* endsIn(send, admin, other.org.id);
      assert.deepStrictEqual(receiver, [["other-organisation", undefined, "server_deleted"]]);
    }),
  );

  it.effect.each(["organisation", "project", "missing server"] as const)(
    "never keep a place from being deleted when one names a %s",
    (named) =>
      withApi(function* ({ send }, { org }) {
        const admin = yield* signIn(send);
        const doomed = yield* send
          .post("/api/orgs", admin, { name: "doomed", budget: ADMIN.budget })
          .pipe(bodyAs(Access.Organisation));
        const project = yield* send
          .post(`/api/orgs/${org}/projects`, admin, { name: "empty" })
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
          WriteSql.use(
            (sql) => sql`
              INSERT INTO share
                (id, source_organisation_id, scope, receiving_organisation_id, created_at)
              VALUES (${share}, ${org}, ${scope}, ${doomed.id}, 0)
            `,
          ),
        );
        const place = named === "project" ? `projects/${project.id}` : `orgs/${doomed.id}`;
        yield* answers(send.delete(`/api/${place}`, admin), 204);
        const ended = yield* select`SELECT revoked_at IS NOT NULL FROM share WHERE id = ${share}`;
        assert.deepStrictEqual(ended, [[1]]);
        const filed = yield* endsIn(send, admin, org);
        assert.deepStrictEqual(filed, []);
      })(),
  );
});
