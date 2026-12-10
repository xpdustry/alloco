import { Access, Alerts, type Ids, System } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { SqlClient } from "effect/sql";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { Authorizer } from "#access/Authorizer.ts";
import { ADMIN, select } from "#access/TestAccess.ts";
import { fetchUnit } from "#catalog/UnitRows.ts";
import { retireUnit } from "#catalog/Units.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import { WAIT_MS } from "#lifecycle/TestLifecycleHarness.ts";
import { raise } from "#ops/Alerts.ts";
import * as TestOps from "#ops/TestOps.ts";
import * as TestStore from "#store/TestStore.ts";

import {
  answers,
  answersProblem,
  as,
  asUnit,
  Created,
  done,
  elsewhere,
  framesOf,
  harness,
  inviteBob,
  makeVolume,
  PASSWORD,
  revisionAt,
  type Send,
  seed,
  signIn,
  typeOf,
  watch,
} from "./TestHttp.ts";

const check = <A, E, R>(effect: Effect.Effect<A, E, R>, assertion: (actual: A) => void) =>
  Effect.map(effect, assertion);

const decodeList = as(Alerts.AlertList);

/** The `state` an `alert.changed` frame carries. */
const stateOf = (frame: string) => /"state":"(?<state>\w+)"/u.exec(frame)?.groups?.["state"];
const decodeAlert = as(Alerts.Alert);

/** The next `alert.changed` frame of a stream, as the alert it names and its state. */
const nextChange = Effect.fn("Alerts.nextChange")(function* (
  live: Effect.Success<ReturnType<typeof watch>>,
) {
  for (;;) {
    const frame = yield* live.next;
    if (typeOf(frame) !== "alert.changed") continue;
    return [/"resourceId":"(?<id>alr_\w+)"/u.exec(frame)?.groups?.["id"], stateOf(frame)];
  }
});

/** The kinds of the unit's open `dependency_ready_timeout` alerts. */
const openWaitsOf = (unitId: Ids.UnitId) =>
  Effect.map(
    select`
      SELECT kind FROM alert
      WHERE kind = 'dependency_ready_timeout' AND subject = ${`unit:${unitId}`}
        AND resolved_at IS NULL
    `,
    Arr.map(([kind]) => kind),
  );

/** Starts `unitId` after `late` and lets its wait run out: it runs, with an alert about them. */
const startedWithout = Effect.fn("Alerts.startedWithout")(function* (
  send: Send,
  cookie: string,
  unitId: Ids.UnitId,
  late: ReadonlyArray<Ids.UnitId>,
) {
  yield* TestOps.write(
    Effect.forEach(
      late,
      (id) =>
        SqlClient.SqlClient.use(
          (sql) =>
            sql`INSERT INTO unit_dependency (unit_id, starts_after_unit_id) VALUES (${unitId}, ${id})`,
        ),
      { concurrency: 1, discard: true },
    ),
  );
  yield* TestLifecycle.desire(unitId);
  yield* answers(send(`/v1/units/${unitId}/actions/start`, { method: "POST", cookie }), 200);
  yield* TestLifecycle.unitIs(unitId, (unit) => unit.state === "waiting");
  yield* TestClock.adjust(WAIT_MS);
  yield* TestLifecycle.unitIs(unitId, (unit) => unit.state === "running");
});

/** `test`, on a project whose first unit and volume each have an alert, and one about the node. */
const withAlerts = <A, E, R>(
  test: (fixture: Effect.Success<ReturnType<typeof fixtureOf>>) => Effect.Effect<A, E, R>,
) => TestLifecycle.world(({ org }) => Effect.flatMap(fixtureOf(org), test));

const fixtureOf = Effect.fn("Alerts.fixtureOf")(function* (org: TestLifecycle.World["org"]) {
  const { send } = yield* harness;
  const cookie = yield* signIn(send);
  const { project, first, second } = yield* seed(send, cookie, org);
  const late = yield* TestOps.alerted(Access.unitScope(first.id), `unit:${first.id}`, 1000);
  const halted = yield* TestOps.alerted(
    Access.unitScope(first.id),
    `unit:${first.id}`,
    2000,
    "crash_loop_halted",
  );
  const backup = yield* TestOps.alerted(
    Access.projectScope(project.id),
    "volume:vol_world",
    3000,
    "backup_failed",
  );
  const node = yield* TestOps.alerted("node", "domain:play.example", 4000, "certificate_failed");
  const list = (query: string, who = cookie) =>
    send(`/v1/alerts?${query}`, { cookie: who }).pipe(
      Effect.flatMap((sent) => decodeList(sent.json)),
    );
  const idsOf = (query: string, who = cookie) =>
    Effect.map(list(query, who), (found) => Arr.map(found.alerts, (alert) => alert.id));
  const act = (id: string, verb: "acknowledge" | "resolve", who = cookie) =>
    send(`/v1/alerts/${id}/${verb}`, { method: "POST", cookie: who });
  return {
    send,
    cookie,
    org,
    project,
    first,
    second,
    late,
    halted,
    backup,
    node,
    list,
    idsOf,
    act,
  };
});

layer(TestStore.platform, { buildPerTest: true })("alert routes", (it) => {
  it.effect("lists what the caller reads, newest first, a page at a time, by scope and state", () =>
    withAlerts(({ send, cookie, org, project, first, late, halted, backup, node, list, idsOf }) =>
      Effect.gen(function* () {
        yield* check(idsOf(""), (actual) =>
          assert.deepStrictEqual(actual, [node, backup, halted, late]),
        );
        yield* check(idsOf("scope=node"), (actual) => assert.deepStrictEqual(actual, [node]));
        yield* check(idsOf(`scope=${Access.orgScope(org)}`), (actual) =>
          assert.deepStrictEqual(actual, [backup, halted, late]),
        );
        yield* check(idsOf(`scope=${Access.projectScope(project.id)}`), (actual) =>
          assert.deepStrictEqual(actual, [backup, halted, late]),
        );
        yield* check(idsOf(`scope=${Access.unitScope(first.id)}`), (actual) =>
          assert.deepStrictEqual(actual, [halted, late]),
        );

        const page = yield* list("limit=3");
        assert.deepStrictEqual(
          Arr.map(page.alerts, (alert) => alert.id),
          [node, backup, halted],
        );
        assert.strictEqual(page.nextBefore, halted);
        const rest = yield* list(`limit=3&before=${page.nextBefore}`);
        assert.deepStrictEqual(
          Arr.map(rest.alerts, (alert) => alert.id),
          [late],
        );
        assert.strictEqual(rest.nextBefore, null);

        const [found] = (yield* list(`scope=${Access.unitScope(first.id)}&limit=1`)).alerts;
        assert.deepInclude(found, {
          id: halted,
          kind: "crash_loop_halted",
          severity: "warning",
          scope: Access.unitScope(first.id),
          subject: `unit:${first.id}`,
          detail: { dependencies: 1 },
          occurrences: 1,
          acknowledgedAt: null,
          acknowledgedBy: null,
          resolvedAt: null,
        });
        yield* check(idsOf("state=resolved"), (actual) => assert.deepStrictEqual(actual, []));
        yield* check(idsOf("state=open"), (actual) => assert.lengthOf(actual, 4));
        yield* answersProblem(send("/v1/alerts?limit=0", { cookie }), 400);
        yield* answersProblem(send("/v1/alerts?state=acknowledged", { cookie }), 400);
      }),
    ),
  );

  it.effect("acknowledging says who saw it and keeps it open, resolving ends it", () =>
    withAlerts(({ first, late, halted, idsOf, act }) =>
      Effect.gen(function* () {
        const seen = yield* act(late, "acknowledge").pipe(
          Effect.flatMap((sent) => decodeAlert(sent.json)),
        );
        assert.isNotNull(seen.acknowledgedAt);
        assert.match(seen.acknowledgedBy ?? "", /^person:per_/u);
        assert.isNull(seen.resolvedAt);
        const again = yield* act(late, "acknowledge").pipe(
          Effect.flatMap((sent) => decodeAlert(sent.json)),
        );
        assert.deepStrictEqual(again, seen, "the first to see it stays named");
        const all = yield* idsOf("");
        yield* check(idsOf("state=open"), (actual) => assert.deepStrictEqual(actual, all));

        const ended = yield* act(late, "resolve").pipe(
          Effect.flatMap((sent) => decodeAlert(sent.json)),
        );
        assert.isNotNull(ended.resolvedAt);
        assert.deepStrictEqual(ended.acknowledgedBy, seen.acknowledgedBy);
        yield* check(idsOf("state=resolved"), (actual) => assert.deepStrictEqual(actual, [late]));
        yield* check(idsOf("state=open"), (actual) => assert.notInclude(actual, late));
        const twice = yield* act(late, "resolve").pipe(
          Effect.flatMap((sent) => decodeAlert(sent.json)),
        );
        assert.deepStrictEqual(twice, ended);

        const scope = Access.unitScope(first.id);
        // The condition coming back is a new alert: the ended one is history.
        const back = yield* TestOps.alerted(scope, `unit:${first.id}`, 9000);
        assert.notStrictEqual(back, late);
        yield* check(idsOf(`scope=${scope}&state=open`), (actual) =>
          assert.deepStrictEqual(actual, [back, halted]),
        );
        // Raised again while open, it is the same alert, counted.
        yield* check(TestOps.alerted(scope, `unit:${first.id}`, 9500), (actual) =>
          assert.strictEqual(actual, back),
        );
        yield* answersProblem(act("alr_00000000000000000000000000", "resolve"), 404);
      }),
    ),
  );

  it.effect("shows nobody an alert they cannot read, and lets them change none", () =>
    withAlerts(({ send, cookie, org, second, late, backup, node, idsOf, act }) =>
      Effect.gen(function* () {
        const theirs = yield* TestOps.alerted(Access.unitScope(second.id), `unit:${second.id}`);
        yield* inviteBob(send, cookie, Access.unitScope(second.id));
        const bob = yield* signIn(send, "bob");
        yield* check(idsOf("", bob), (actual) => assert.deepStrictEqual(actual, [theirs]));
        yield* check(idsOf(`scope=${Access.orgScope(org)}`, bob), (actual) =>
          assert.deepStrictEqual(actual, [theirs]),
        );
        yield* check(idsOf("scope=node", bob), (actual) => assert.deepStrictEqual(actual, []));
        // A cursor they cannot read pages nothing, as one that never existed.
        yield* check(idsOf(`before=${node}`, bob), (actual) => assert.deepStrictEqual(actual, []));
        for (const hidden of [late, backup, node]) {
          yield* answersProblem(act(hidden, "acknowledge", bob), 404);
          yield* answersProblem(act(hidden, "resolve", bob), 404);
        }
        yield* check(idsOf("state=open"), (actual) => assert.lengthOf(actual, 5));
        // Reading it is not enough to change it: that takes Power write where it is filed.
        for (const verb of ["acknowledge", "resolve"] as const) {
          const sent = yield* act(theirs, verb, bob);
          assert.strictEqual(sent.status, 403);
          const missing: unknown = Predicate.hasProperty(sent.json, "missing")
            ? sent.json.missing
            : null;
          assert.deepStrictEqual(missing, [
            {
              kind: "level",
              category: "power",
              level: "write",
              scope: Access.unitScope(second.id),
            },
          ]);
        }
        yield* check(idsOf("state=open"), (actual) => assert.lengthOf(actual, 5));
        yield* answersProblem(send("/v1/alerts", {}), 401);
      }),
    ),
  );

  it.effect("refuses an agent that only reads an alert the change, and hides the node's", () =>
    withAlerts(({ send, cookie, org, late, node, idsOf }) =>
      Effect.gen(function* () {
        const minted = yield* send("/v1/me/tokens", {
          method: "POST",
          cookie,
          json: {
            name: "agent",
            grants: [{ scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID }],
          },
        }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
        const asAgent = (id: string, verb: "acknowledge" | "resolve") =>
          send(`/v1/alerts/${id}/${verb}`, { method: "POST", bearer: minted.secret });
        const refused = yield* asAgent(late, "acknowledge");
        assert.strictEqual(refused.status, 403);
        assert.isTrue(
          Predicate.hasProperty(refused.json, "extendUrl") &&
            typeof refused.json.extendUrl === "string",
          "its owner may acknowledge it, so the refusal links to extending the token",
        );
        yield* check(select`SELECT acknowledged_at FROM alert WHERE id = ${late}`, (actual) =>
          assert.deepStrictEqual(actual, [[null]], "the refusal changed nothing"),
        );
        // An alert about the node is not the token's to read without Node read.
        yield* answersProblem(asAgent(node, "resolve"), 404);
        yield* check(idsOf("state=open"), (actual) => assert.include(actual, node));
      }),
    ),
  );

  it.effect("names a late dependency only to whoever may see it now, and stores no name", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const admin = yield* signIn(send);
        const { first: vault } = yield* seed(send, admin, org);
        const other = yield* elsewhere(send, admin);
        const web = other.unit;
        const cache = yield* send(`/v1/projects/${other.project.id}/units`, {
          method: "POST",
          cookie: admin,
          json: { name: "cache", kind: "game" },
        }).pipe(Effect.flatMap((sent) => asUnit(sent.json)));
        // `web` starts after `cache`, beside it, and after `vault`, shared from another organisation.
        yield* TestOps.write(
          SqlClient.SqlClient.use((sql) =>
            Effect.all(
              [
                sql`UPDATE unit SET name = 'vault' WHERE id = ${vault.id}`,
                sql`UPDATE unit SET name = 'web' WHERE id = ${web.id}`,
                sql`
                INSERT INTO unit_dependency (unit_id, starts_after_unit_id)
                VALUES (${web.id}, ${vault.id}), (${web.id}, ${cache.id})
              `,
              ],
              { concurrency: 1 },
            ),
          ),
        );
        const share = yield* send("/v1/shares", {
          method: "POST",
          cookie: admin,
          json: { scope: Access.unitScope(vault.id), receivingOrgId: other.org.id },
        }).pipe(Effect.flatMap((sent) => as(Access.Share)(sent.json)));
        // Bob owns the receiving organisation: he reaches `cache` and lists what is shared with it.
        yield* inviteBob(send, admin, Access.orgScope(other.org.id), Access.OWNER_ROLE_ID);
        const bob = yield* signIn(send, "bob");
        // Carol owns `web` alone: she reads its alerts and the organisation's shares, not `cache`.
        const carol = yield* send("/v1/people", {
          method: "POST",
          cookie: admin,
          json: { username: "carol", password: PASSWORD },
        }).pipe(Effect.flatMap((sent) => as(System.Person)(sent.json)));
        yield* answers(
          send("/v1/memberships", {
            method: "POST",
            cookie: admin,
            json: {
              personId: carol.id,
              scope: Access.unitScope(web.id),
              roleId: Access.OWNER_ROLE_ID,
            },
          }),
          201,
        );
        const unitOwner = yield* signIn(send, "carol");

        yield* TestLifecycle.desire(web.id);
        yield* answers(
          send(`/v1/units/${web.id}/actions/start`, { method: "POST", cookie: admin }),
          200,
        );
        yield* TestLifecycle.unitIs(web.id, (unit) => unit.state === "waiting");
        yield* TestClock.adjust(WAIT_MS);
        yield* TestLifecycle.unitIs(web.id, (unit) => unit.state === "running");

        const summaryFor = (who: string) =>
          send(`/v1/alerts?scope=${Access.unitScope(web.id)}`, { cookie: who }).pipe(
            Effect.flatMap((sent) => decodeList(sent.json)),
            Effect.map((found) =>
              Arr.map(found.alerts, (alert) => [alert.kind, alert.summary, alert.detail]),
            ),
          );
        const says = (summary: string) => [
          ["dependency_ready_timeout", summary, { unit: "web", dependencies: 2 }],
        ];
        const everything = says(
          "web started without cache and vault: they were not ready in time.",
        );
        yield* check(summaryFor(admin), (actual) => assert.deepStrictEqual(actual, everything));
        yield* check(summaryFor(bob), (actual) => assert.deepStrictEqual(actual, everything));
        yield* check(summaryFor(unitOwner), (actual) =>
          assert.deepStrictEqual(
            actual,
            says("web started without vault and 1 other unit: they were not ready in time."),
          ),
        );
        // What is kept names no unit but its own: who sees which is decided as it is read.
        yield* check(
          select`SELECT summary, detail_json FROM alert WHERE subject = ${Access.unitScope(web.id)}`,
          (actual) =>
            assert.deepStrictEqual(actual, [
              [
                "web started without 2 units it starts after: they were not ready in time.",
                '{"unit":"web","dependencies":2}',
              ],
            ]),
        );

        // Once the share is revoked, its receivers no longer learn what the vault is called.
        yield* answers(send(`/v1/shares/${share.id}`, { method: "DELETE", cookie: admin }), 204);
        yield* check(summaryFor(bob), (actual) =>
          assert.deepStrictEqual(
            actual,
            says("web started without cache and 1 other unit: they were not ready in time."),
          ),
        );
        yield* check(summaryFor(unitOwner), (actual) =>
          assert.deepStrictEqual(
            actual,
            says("web started without 2 units it starts after: they were not ready in time."),
          ),
        );
        yield* check(summaryFor(admin), (actual) => assert.deepStrictEqual(actual, everything));
      }),
    ),
  );

  it.effect("ends a dependent's alert once its start order no longer names the late unit", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const admin = yield* signIn(send);
        const { first: db, second: web } = yield* seed(send, admin, org);
        yield* TestOps.write(
          SqlClient.SqlClient.use(
            (sql) =>
              sql`INSERT INTO unit_dependency (unit_id, starts_after_unit_id) VALUES (${web.id}, ${db.id})`,
          ),
        );
        yield* TestLifecycle.desire(web.id);
        yield* answers(
          send(`/v1/units/${web.id}/actions/start`, { method: "POST", cookie: admin }),
          200,
        );
        yield* TestLifecycle.unitIs(web.id, (unit) => unit.state === "waiting");
        yield* TestClock.adjust(WAIT_MS);
        yield* TestLifecycle.unitIs(web.id, (unit) => unit.state === "running");
        const open = send(`/v1/alerts?scope=${Access.unitScope(web.id)}&state=open`, {
          cookie: admin,
        }).pipe(
          Effect.flatMap((sent) => decodeList(sent.json)),
          Effect.map((found) => Arr.map(found.alerts, (alert) => alert.kind)),
        );
        yield* check(open, (actual) =>
          assert.deepStrictEqual(actual, ["dependency_ready_timeout"]),
        );

        const revision = yield* revisionAt(send, admin, `/v1/units/${web.id}`, "unit");
        yield* answers(
          send(`/v1/units/${web.id}`, {
            method: "PATCH",
            cookie: admin,
            json: { revision, startsAfter: [] },
          }),
          200,
        );
        yield* check(open, (actual) => assert.deepStrictEqual(actual, []));
      }),
    ),
  );

  it.effect("ends a dependent's alert once the share of the late dependency is revoked", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const admin = yield* signIn(send);
        const { first: vault } = yield* seed(send, admin, org);
        const other = yield* elsewhere(send, admin);
        const share = yield* send("/v1/shares", {
          method: "POST",
          cookie: admin,
          json: { scope: Access.unitScope(vault.id), receivingOrgId: other.org.id },
        }).pipe(Effect.flatMap((sent) => as(Access.Share)(sent.json)));
        yield* startedWithout(send, admin, other.unit.id, [vault.id]);
        yield* check(openWaitsOf(other.unit.id), (actual) =>
          assert.deepStrictEqual(actual, ["dependency_ready_timeout"]),
        );

        const waited = yield* Effect.map(
          select`
            SELECT id FROM alert WHERE kind = 'dependency_ready_timeout' AND resolved_at IS NULL
          `,
          ([row]) => row?.[0],
        );
        const live = yield* Effect.flatMap(
          send(`/v1/events?scope=org:${other.org.id}`, { cookie: admin }),
          watch,
        );
        // The vault is no longer one the receiving organisation's unit may wait for.
        yield* answers(send(`/v1/shares/${share.id}`, { method: "DELETE", cookie: admin }), 204);
        yield* check(openWaitsOf(other.unit.id), (actual) => assert.deepStrictEqual(actual, []));
        yield* check(nextChange(live), (actual) =>
          assert.deepStrictEqual(actual, [waited, "resolved"], "the stream says the alert ended"),
        );
      }),
    ),
  );

  it.effect(
    "ends the alerts of whatever is deleted, in the deletion's own commit, and says so",
    () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const admin = yield* signIn(send);
          const { project, first, second } = yield* seed(send, admin, org);
          const volume = yield* makeVolume(send, admin, project.id, "world");
          const spare = yield* send("/v1/orgs", {
            method: "POST",
            cookie: admin,
            json: { name: "spare", budget: ADMIN.budget },
          }).pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));
          const onUnit = yield* TestOps.alerted(
            Access.unitScope(first.id),
            `unit:${first.id}`,
            0,
            "crash_loop_halted",
          );
          const onVolume = yield* TestOps.alerted(
            Access.projectScope(project.id),
            `volume:${volume.id}`,
            1,
            "backup_failed",
          );
          const onProject = yield* TestOps.alerted(
            Access.projectScope(project.id),
            "domain:play.example",
            2,
            "certificate_failed",
          );
          const onOrg = yield* TestOps.alerted(
            Access.orgScope(spare.id),
            "domain:spare.example",
            3,
            "certificate_failed",
          );
          const open = Effect.map(
            select`SELECT id FROM alert WHERE resolved_at IS NULL ORDER BY raised_at`,
            Arr.map(([id]) => id),
          );
          yield* check(open, (actual) =>
            assert.deepStrictEqual(actual, [onUnit, onVolume, onProject, onOrg]),
          );
          const live = yield* Effect.flatMap(
            send(`/v1/events?scope=org:${org}`, { cookie: admin }),
            watch,
          );
          const told = (alert: Ids.AlertId) =>
            check(nextChange(live), (actual) =>
              assert.deepStrictEqual(
                actual,
                [alert, "resolved"],
                "the stream says the alert ended",
              ),
            );

          yield* done(
            send,
            admin,
            send(`/v1/units/${first.id}`, { method: "DELETE", cookie: admin }),
          );
          yield* check(open, (actual) =>
            assert.deepStrictEqual(actual, [onVolume, onProject, onOrg]),
          );
          yield* told(onUnit);
          yield* check(
            select`
            SELECT a.resolved_at = u.deleted_at FROM alert a JOIN unit u ON a.scope = 'unit:' || u.id
            WHERE a.id = ${onUnit}
          `,
            (actual) => assert.deepStrictEqual(actual, [[1]]),
          );

          const gone = yield* send(`/v1/volumes/${volume.id}`, { method: "DELETE", cookie: admin });
          assert.isBelow(gone.status, 300);
          yield* check(open, (actual) => assert.deepStrictEqual(actual, [onProject, onOrg]));
          yield* told(onVolume);
          yield* check(
            select`
            SELECT a.resolved_at = v.deleted_at FROM alert a
            JOIN volume v ON a.subject = 'volume:' || v.id WHERE a.id = ${onVolume}
          `,
            (actual) => assert.deepStrictEqual(actual, [[1]]),
          );

          yield* done(
            send,
            admin,
            send(`/v1/units/${second.id}`, { method: "DELETE", cookie: admin }),
          );
          yield* answers(
            send(`/v1/projects/${project.id}`, { method: "DELETE", cookie: admin }),
            204,
          );
          yield* check(open, (actual) => assert.deepStrictEqual(actual, [onOrg]));
          yield* told(onProject);
          yield* check(
            select`
            SELECT a.resolved_at = p.deleted_at FROM alert a
            JOIN project p ON a.scope = 'project:' || p.id WHERE a.id = ${onProject}
          `,
            (actual) => assert.deepStrictEqual(actual, [[1]]),
          );

          yield* answers(send(`/v1/orgs/${spare.id}`, { method: "DELETE", cookie: admin }), 204);
          yield* check(open, (actual) => assert.deepStrictEqual(actual, []));
          yield* check(
            select`
            SELECT a.resolved_at = o.deleted_at FROM alert a
            JOIN organisation o ON a.scope = 'org:' || o.id WHERE a.id = ${onOrg}
          `,
            (actual) => assert.deepStrictEqual(actual, [[1]]),
          );
        }),
      ),
  );

  it.effect(
    "streams an alert's changes only to readers of its scope, until their access ends",
    () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send } = yield* harness;
          const admin = yield* signIn(send);
          const { project, first, second } = yield* seed(send, admin, org);
          // Bob reads `second` alone: the project's stream brings him nothing of `first`.
          const membership = yield* inviteBob(send, admin, Access.unitScope(second.id));
          const bob = yield* signIn(send, "bob");
          const act = (id: string, verb: "acknowledge" | "resolve") =>
            send(`/v1/alerts/${id}/${verb}`, { method: "POST", cookie: admin });
          const path = `/v1/events?scope=project:${project.id}`;
          const adminStream = yield* send(path, { cookie: admin });
          const bobStream = yield* send(path, { cookie: bob });
          const everything = yield* watch(adminStream);
          const only = yield* watch(bobStream);
          for (const live of [everything, only]) {
            const opened = yield* live.next;
            assert.strictEqual(opened, ": open");
          }

          const hidden = yield* TestOps.alerted(
            Access.unitScope(first.id),
            `unit:${first.id}`,
            1,
            "crash_loop_halted",
          );
          const shown = yield* TestOps.alerted(
            Access.unitScope(second.id),
            `unit:${second.id}`,
            2,
            "crash_loop_halted",
          );
          // A project's own alerts reach only whoever reads its configuration.
          const filed = yield* TestOps.alerted(
            Access.projectScope(project.id),
            "volume:vol_world",
            3,
            "backup_failed",
          );
          yield* answers(act(shown, "acknowledge"), 200);
          yield* answers(act(hidden, "acknowledge"), 200);
          // Both see this rename: what came before it is all either was going to be told.
          const revision = yield* revisionAt(send, admin, `/v1/units/${second.id}`, "unit");
          yield* answers(
            send(`/v1/units/${second.id}`, {
              method: "PATCH",
              cookie: admin,
              json: { name: "renamed", revision },
            }),
            200,
          );
          const alertsUntilRename = Effect.fn("alertsUntilRename")(function* (
            live: Effect.Success<ReturnType<typeof watch>>,
          ) {
            const told: Array<string> = [];
            for (;;) {
              const frame = yield* live.next;
              if (typeOf(frame) === "resource.changed" && frame.includes(second.id)) return told;
              if (typeOf(frame) !== "alert.changed") continue;
              const which = [hidden, filed].find((id) => frame.includes(id)) ?? shown;
              told.push(
                `${which === hidden ? "hidden" : which === filed ? "filed" : "shown"} ${stateOf(frame)}`,
              );
            }
          });
          yield* check(alertsUntilRename(everything), (actual) =>
            assert.deepStrictEqual(actual, [
              "hidden open",
              "shown open",
              "filed open",
              "shown acknowledged",
              "hidden acknowledged",
            ]),
          );
          yield* check(alertsUntilRename(only), (actual) =>
            assert.deepStrictEqual(actual, ["shown open", "shown acknowledged"]),
          );

          // Once Bob's access ends, nothing more of the alert reaches him.
          yield* answers(
            send(`/v1/memberships/${membership.id}`, { method: "DELETE", cookie: admin }),
            204,
          );
          yield* answers(act(shown, "resolve"), 200);
          const after = yield* only.rest;
          assert.isFalse(
            after.some((frame) => frame.includes(shown)),
            `told after access ended: ${after.join(" | ")}`,
          );
        }),
      ),
  );

  it.effect("tells nothing of a server to whoever stopped reading it a commit before", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send, admin, second, onSecond, told } = yield* bobOnBoth(org);
        yield* answers(
          send(`/v1/memberships/${onSecond.id}`, { method: "DELETE", cookie: admin }),
          204,
        );
        const alert = yield* TestOps.alerted(
          Access.unitScope(second.id),
          `unit:${second.id}`,
          1,
          "crash_loop_halted",
        );
        yield* done(
          send,
          admin,
          send(`/v1/units/${second.id}`, { method: "DELETE", cookie: admin }),
        );
        yield* check(
          select`SELECT resolved_at IS NOT NULL FROM alert WHERE id = ${alert}`,
          (actual) => assert.deepStrictEqual(actual, [[1]]),
        );
        yield* check(told, (frames) =>
          assert.deepStrictEqual(
            Arr.filter(frames, (frame) => frame.includes(second.id) || frame.includes(alert)),
            [],
          ),
        );
      }),
    ),
  );

  it.effect("tells whoever read a server until its deletion that its alerts ended, no more", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { second, told } = yield* bobOnBoth(org);
        const authorizer = yield* Authorizer;
        // An alert raised in the deleting commit itself is no reader's to hear of any longer.
        yield* authorizer.runSystem(
          "raised as it goes",
          "unit.delete",
          { unit: second.id },
          Effect.fn("raisedAsItGoes")(function* () {
            const raised = yield* raise({
              kind: "crash_loop_halted",
              severity: "warning",
              scope: Access.unitScope(second.id),
              subject: `unit:${second.id}`,
              summary: "Halted.",
              detail: {},
              at: 1,
            });
            const located = yield* fetchUnit(second.id);
            const now = yield* Clock.currentTimeMillis;
            const { events } = yield* retireUnit(located, now);
            return { result: undefined, events: [raised, ...events] };
          }),
        );
        yield* check(told, (frames) =>
          assert.deepStrictEqual(
            Arr.map(
              Arr.filter(frames, (frame) => frame.includes(second.id)),
              (frame) => [typeOf(frame), stateOf(frame)],
            ),
            [
              ["alert.changed", "resolved"],
              ["resource.deleted", undefined],
            ],
          ),
        );
      }),
    ),
  );
});

/**
 * Bob reads `first` and `second` alone, on a project stream he pulls nothing more from until
 * `told`: then everything since comes in one batch, up to a rename of `first` that `told` makes.
 */
const bobOnBoth = Effect.fn("Alerts.bobOnBoth")(function* (org: Ids.OrgId) {
  const { send } = yield* harness;
  const admin = yield* signIn(send);
  const { project, first, second } = yield* seed(send, admin, org);
  yield* inviteBob(send, admin, Access.unitScope(first.id));
  const bob = yield* signIn(send, "bob");
  const invite = yield* send("/v1/invites", {
    method: "POST",
    cookie: admin,
    json: { scope: Access.unitScope(second.id), roleId: Access.VIEWER_ROLE_ID },
  }).pipe(Effect.flatMap((sent) => as(Access.InviteCreated)(sent.json)));
  const onSecond = yield* send("/v1/me/invites/accept", {
    method: "POST",
    cookie: bob,
    json: { code: invite.code },
  }).pipe(Effect.flatMap((sent) => as(Access.Membership)(sent.json)));
  const opened = yield* send(`/v1/events?scope=project:${project.id}`, { cookie: bob });
  const pull = yield* Stream.toPull(framesOf(opened));
  const openedFrames = yield* pull;
  assert.deepStrictEqual(openedFrames, [": open"]);
  const told = Effect.gen(function* () {
    const revision = yield* revisionAt(send, admin, `/v1/units/${first.id}`, "unit");
    yield* answers(
      send(`/v1/units/${first.id}`, {
        method: "PATCH",
        cookie: admin,
        json: { name: "renamed", revision },
      }),
      200,
    );
    const frames: Array<string> = [];
    for (;;) {
      for (const frame of yield* pull) {
        if (typeOf(frame) === "resource.changed" && frame.includes(first.id)) return frames;
        frames.push(frame);
      }
    }
  });
  return { send, admin, second, onSecond, told };
});
