import { Access, Alerts } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { ADMIN, select } from "#access/TestAccess.ts";
import * as TestOps from "#ops/TestOps.ts";
import * as TestStore from "#store/TestStore.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import {
  answers,
  answersProblem,
  bodyAs,
  done,
  inviteBob,
  makeVolume,
  seeded,
  signIn,
  testWith,
  typeOf,
  watch,
  withSeed,
  mint,
} from "./TestHttp.ts";

const check = <A, E, R>(effect: Effect.Effect<A, E, R>, assertion: (actual: A) => void) =>
  Effect.map(effect, assertion);

/** The `state` an `alert.changed` frame carries. */
const stateOf = (frame: string) => /"state":"(?<state>\w+)"/u.exec(frame)?.groups?.["state"];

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

/** `test`, on a project whose first unit and volume each have an alert, and one about the node. */
const withAlerts = testWith(({ org, admin }) => fixtureOf(org, admin));

const fixtureOf = Effect.fn("Alerts.fixtureOf")(function* (
  org: TestLifecycle.World["org"],
  admin: TestLifecycle.World["admin"],
) {
  const { send, cookie, project, first, second } = yield* seeded(org);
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
    send.get(`/api/alerts?${query}`, who).pipe(bodyAs(Alerts.AlertList));
  const idsOf = (query: string, who = cookie) =>
    Effect.map(list(query, who), (found) => Arr.map(found.alerts, (alert) => alert.id));
  const act = (id: string, verb: "acknowledge" | "resolve", who = cookie) =>
    send.post(`/api/alerts/${id}/${verb}`, who);
  return {
    send,
    cookie,
    admin,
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
  it.effect(
    "lists what the caller reads, newest first, a page at a time, by scope and state",
    withAlerts(function* ({
      send,
      cookie,
      org,
      project,
      first,
      late,
      halted,
      backup,
      node,
      list,
      idsOf,
    }) {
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
      yield* answersProblem(send.get("/api/alerts?limit=0", cookie), 400);
      yield* answersProblem(send.get("/api/alerts?state=acknowledged", cookie), 400);
    }),
  );

  it.effect(
    "acknowledging says who saw it and keeps it open, resolving ends it",
    withAlerts(function* ({ first, late, halted, idsOf, act }) {
      const seen = yield* act(late, "acknowledge").pipe(bodyAs(Alerts.Alert));
      assert.isNotNull(seen.acknowledgedAt);
      assert.match(seen.acknowledgedBy ?? "", /^person:per_/u);
      assert.isNull(seen.resolvedAt);
      const again = yield* act(late, "acknowledge").pipe(bodyAs(Alerts.Alert));
      assert.deepStrictEqual(again, seen, "the first to see it stays named");
      const all = yield* idsOf("");
      yield* check(idsOf("state=open"), (actual) => assert.deepStrictEqual(actual, all));

      const ended = yield* act(late, "resolve").pipe(bodyAs(Alerts.Alert));
      assert.isNotNull(ended.resolvedAt);
      assert.deepStrictEqual(ended.acknowledgedBy, seen.acknowledgedBy);
      yield* check(idsOf("state=resolved"), (actual) => assert.deepStrictEqual(actual, [late]));
      yield* check(idsOf("state=open"), (actual) => assert.notInclude(actual, late));
      const twice = yield* act(late, "resolve").pipe(bodyAs(Alerts.Alert));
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
  );

  it.effect(
    "counts only visible open notifications and operations needing attention in the selected organisation",
    withAlerts(function* ({ send, cookie, admin, org, first, second, late, halted, node, act }) {
      const stuck = yield* TestLifecycle.stuckOperation(admin, first.id);
      yield* answers(act(late, "acknowledge"), 200);
      yield* answers(act(halted, "resolve"), 200);
      const notifications = (who: string, query = `?orgId=${org}`) =>
        send.get(`/api/notifications${query}`, who).pipe(bodyAs(Alerts.Notifications));
      const global = yield* notifications(cookie, "");
      assert.deepStrictEqual(
        global.alerts.map(({ id }) => id),
        [node],
      );
      assert.isEmpty(global.operations);
      assert.strictEqual(global.unseen, 1);
      const all = yield* notifications(cookie);
      assert.strictEqual(all.unseen, 3);
      assert.lengthOf(all.alerts, 3);
      assert.deepInclude(all.operations[0], {
        id: stuck,
        kind: "test",
        scope: Access.unitScope(first.id),
      });
      yield* inviteBob(send, cookie, Access.unitScope(second.id));
      const bob = yield* signIn(send, "bob");
      const theirs = yield* TestOps.alerted(Access.unitScope(second.id), `unit:${second.id}`);
      const own = yield* notifications(bob);
      assert.deepStrictEqual(
        own.alerts.map(({ id }) => id),
        [theirs],
      );
      assert.isEmpty(own.operations);
      assert.strictEqual(own.unseen, 1);
    }),
  );

  it.effect(
    "only a person who can save the master key sees its alert, which only confirmation resolves",
    withAlerts(function* ({ send, cookie, node, act }) {
      const minted = yield* mint(send, cookie, [
        { scope: Access.NODE_SCOPE, roleId: Access.NODE_ADMIN_ROLE_ID },
      ]);
      const token = { bearer: minted.secret };
      const admin = yield* send.get("/api/events?scope=all", cookie).pipe(Effect.flatMap(watch));
      const agent = yield* send("/api/events?scope=all", token).pipe(Effect.flatMap(watch));
      const key = yield* TestOps.alerted("node", "node", 5000, "master_key_not_backed_up");
      const alerts = (path: string) =>
        send(path, token).pipe(
          bodyAs(Alerts.AlertList),
          Effect.map(({ alerts }) => Arr.map(alerts, (alert) => alert.id)),
        );
      assert.deepStrictEqual(yield* alerts("/api/alerts?scope=node"), [node]);
      assert.deepStrictEqual(yield* alerts(`/api/alerts?before=${key}`), []);
      for (const verb of ["acknowledge", "resolve"]) {
        yield* answersProblem(
          send(`/api/alerts/${key}/${verb}`, { ...token, method: "POST" }),
          404,
        );
      }
      yield* answersProblem(act(key, "resolve"), 403);
      yield* answers(act(key, "acknowledge"), 200);
      const notifications = (who: { cookie: string } | { bearer: string }) =>
        send("/api/notifications", who).pipe(
          bodyAs(Alerts.Notifications),
          Effect.map(({ alerts }) => Arr.map(alerts, (alert) => alert.id)),
        );
      assert.deepStrictEqual(yield* notifications({ cookie }), [key, node]);
      assert.deepStrictEqual(yield* notifications(token), [node]);
      yield* answers(act(node, "resolve"), 200);
      assert.deepStrictEqual(yield* nextChange(admin), [key, "open"]);
      assert.deepStrictEqual(yield* nextChange(agent), [node, "resolved"]);

      for (let i = 0; i < 25; i++) {
        yield* TestOps.alerted("node", `domain:${i}.example`, 6000 + i, "certificate_failed");
      }
      const busy = yield* notifications({ cookie });
      assert.lengthOf(busy, 25);
      assert.include(busy, key);
      assert.strictEqual(
        (yield* send.get("/api/notifications", cookie).pipe(bodyAs(Alerts.Notifications))).unseen,
        25,
      );
    }),
  );

  it.effect(
    "ends the alerts of whatever is deleted, in the deletion's own commit, and says so",
    withSeed(function* ({ send, cookie: admin, project, first, second }) {
      const volume = yield* makeVolume(send, admin, project.id, "world");
      const spare = yield* send
        .post("/api/orgs", admin, { name: "spare", budget: ADMIN.budget })
        .pipe(bodyAs(Access.Organisation));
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
      const live = yield* Effect.flatMap(send.get("/api/events?scope=all", admin), watch);

      yield* done(send, admin, send.delete(`/api/units/${first.id}`, admin));
      yield* check(open, (actual) => assert.deepStrictEqual(actual, [onVolume, onProject, onOrg]));
      yield* check(
        select`
            SELECT a.resolved_at = u.deleted_at FROM alert a JOIN unit u ON a.scope = 'unit:' || u.id
            WHERE a.id = ${onUnit}
          `,
        (actual) => assert.deepStrictEqual(actual, [[1]]),
      );

      const gone = yield* send.delete(`/api/volumes/${volume.id}`, admin);
      assert.isBelow(gone.status, 300);
      yield* check(open, (actual) => assert.deepStrictEqual(actual, [onProject, onOrg]));
      yield* check(nextChange(live), (actual) =>
        assert.deepStrictEqual(actual, [onVolume, "resolved"], "the stream says the alert ended"),
      );
      yield* check(
        select`
            SELECT a.resolved_at = v.deleted_at FROM alert a
            JOIN volume v ON a.subject = 'volume:' || v.id WHERE a.id = ${onVolume}
          `,
        (actual) => assert.deepStrictEqual(actual, [[1]]),
      );

      yield* done(send, admin, send.delete(`/api/units/${second.id}`, admin));
      yield* answers(send.delete(`/api/projects/${project.id}`, admin), 204);
      yield* check(open, (actual) => assert.deepStrictEqual(actual, [onOrg]));
      yield* check(
        select`
            SELECT a.resolved_at = p.deleted_at FROM alert a
            JOIN project p ON a.scope = 'project:' || p.id WHERE a.id = ${onProject}
          `,
        (actual) => assert.deepStrictEqual(actual, [[1]]),
      );

      yield* answers(send.delete(`/api/orgs/${spare.id}`, admin), 204);
      yield* check(open, (actual) => assert.deepStrictEqual(actual, []));
      yield* check(
        select`
            SELECT a.resolved_at = o.deleted_at FROM alert a
            JOIN organisation o ON a.scope = 'org:' || o.id WHERE a.id = ${onOrg}
          `,
        (actual) => assert.deepStrictEqual(actual, [[1]]),
      );
    }),
  );
});
