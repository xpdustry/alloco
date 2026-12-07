import { Access, Catalog, type Ids, Runtime } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  as,
  elsewhere,
  harness,
  inviteBob,
  seed,
  type Send,
  signIn,
  watch,
} from "./TestHttp.ts";

/** Org A shares one of its servers with Org B, whose Owner, Bob, holds nothing in Org A. */
const shared = Effect.fn("Shares.shared")(function* (send: Send, org: Ids.OrgId) {
  const admin = yield* signIn(send);
  const { first } = yield* seed(send, admin, org);
  const other = yield* elsewhere(send, admin);
  yield* inviteBob(send, admin, Access.orgScope(other.org.id), Access.OWNER_ROLE_ID);
  const bob = yield* signIn(send, "bob");
  const share = yield* send("/v1/shares", {
    method: "POST",
    cookie: admin,
    json: { scope: Access.unitScope(first.id), receivingOrgId: other.org.id },
  }).pipe(Effect.flatMap((sent) => as(Access.Share)(sent.json)));
  return { admin, bob, first, other, share };
});

/** `unit` starts after `after`, as the start order editor records it. */
const startsAfter = (unit: Ids.UnitId, after: Ids.UnitId) =>
  Effect.flatMap(CommitCoordinator, (commits) =>
    commits.commit(
      SqlClient.SqlClient.use((sql) =>
        Effect.as(
          sql`INSERT INTO unit_dependencies (unit_id, starts_after_unit_id) VALUES (${unit}, ${after})`,
          { result: undefined },
        ),
      ),
    ),
  );

const stateOf = (send: Send, cookie: string, unit: Ids.UnitId, action: string) =>
  send(`/v1/units/${unit}/actions/${action}`, { method: "POST", cookie }).pipe(
    Effect.flatMap((sent) => as(Runtime.PowerActionResult)(sent.json)),
    Effect.map((result) => result.state),
  );

layer(TestStore.platform, { buildPerTest: true })("api shares", (it) => {
  it.effect("name a shared server to its receivers, and give them nothing else of it", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const { bob, first, other, share } = yield* shared(send, org);
        const { incoming } = yield* send(`/v1/orgs/${other.org.id}/shares`, { cookie: bob }).pipe(
          Effect.flatMap((sent) => as(Access.SharesOverview)(sent.json)),
        );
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
          yield* answersProblem(send(read, { cookie: bob }), 404);
        }
        yield* answersProblem(send(`${unit}/actions/start`, { method: "POST", cookie: bob }), 404);
      }),
    ),
  );

  it.effect("never bring a shared server's events to its receivers", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const { admin, bob, first, other } = yield* shared(send, org);
        const opened = yield* send(`/v1/events?scope=org:${other.org.id}`, { cookie: bob });
        assert.strictEqual(opened.status, 200);
        const live = yield* watch(opened);
        const opening = yield* live.next;
        assert.strictEqual(opening, ": open");
        yield* TestLifecycle.desire(first.id);
        yield* answers(
          send(`/v1/units/${first.id}/actions/start`, { method: "POST", cookie: admin }),
          200,
        );
        yield* TestLifecycle.started(first.id);
        const own = yield* send(`/v1/orgs/${other.org.id}/projects`, {
          method: "POST",
          cookie: bob,
          json: { name: "sentinel" },
        }).pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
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
    ),
  );

  it.effect("let a receiver's server wait for a shared server only while the share lives", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send } = yield* harness;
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
        yield* answers(send(`/v1/shares/${share.id}`, { method: "DELETE", cookie: admin }), 204);
        yield* stateOf(send, admin, other.unit.id, "start");
        yield* TestLifecycle.started(other.unit.id);
      }),
    ),
  );
});
