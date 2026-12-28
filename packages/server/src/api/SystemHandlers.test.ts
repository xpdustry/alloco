import { Access, Alerts, Catalog, Errors, type Ids, System } from "@alloco/contract";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { ADMIN } from "#access/TestAccess.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import * as GatewayConfig from "#domains/CaddyConfig.ts";
import { CaddySync } from "#domains/CaddySync.ts";
import { Domains } from "#domains/DomainService.ts";
import * as TestStore from "#store/TestStore.ts";
import { DEFAULTS } from "#system/LoginThrottle.ts";
import { ensureBackupAlert } from "#system/MasterKey.ts";
import { DISK_FAILED } from "#system/SelfUpdate.ts";
import * as TestSystem from "#system/TestSystem.ts";
import * as UpdateRecord from "#system/UpdateRecord.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import {
  answers,
  answersProblem,
  as,
  bodyAs,
  Created,
  elsewhere,
  encodeJson,
  harnessOf,
  PASSWORD,
  refused,
  routes,
  type Send,
  type Sent,
  sessionOf,
  signIn,
  withAdmin,
  withApi,
} from "./TestHttp.ts";

const decodeBackup = as(System.SystemBackup);
const decodeLogs = as(System.SystemLogsResponse);

const AT = Date.UTC(2026, 11, 6, 12);

const isoAt = (index: number) => DateTime.formatIso(DateTime.makeUnsafe(AT + index * 1000));

/** Lines as the node's logger writes them, one a second from `AT`. */
const LOG_LINES = [
  { message: "node.boot", level: "INFO", annotations: { version: "1.2.3" } },
  { message: ["http.request"], level: "DEBUG", annotations: {} },
  { message: "domain DNS check failed", level: "WARN", annotations: { domain: "play.example" } },
  {
    message: "a hot update failed after commit",
    level: "ERROR",
    annotations: { requestId: "abc" },
    cause: "Error: Disk Exploded\n    at somewhere",
  },
  { message: "unit.reconcile", level: "INFO", annotations: { unitId: "unt_1" } },
];

/** The node's log directory holding `LOG_LINES`. */
const writtenLog = Effect.gen(function* () {
  const lines = yield* Effect.forEach(
    LOG_LINES,
    (line, index) => encodeJson({ ...line, timestamp: isoAt(index), spans: {}, fiberId: "#1" }),
    { concurrency: 1 },
  );
  const dataDir = yield* TestStore.dataDir;
  return yield* TestSystem.keptLog(dataDir, lines);
});
const JsonObject = Schema.Record(Schema.String, Schema.Unknown);
const Throttled = Schema.Struct({ type: Schema.String, retryAfterSeconds: Schema.Int });
const PanelProxyConfig = Schema.Struct({
  apps: Schema.Struct({
    http: Schema.Struct({
      servers: Schema.Struct({
        alloco: Schema.Struct({
          routes: Schema.Array(
            Schema.Struct({
              handle: Schema.Array(
                Schema.Struct({
                  headers: Schema.optionalKey(
                    Schema.Struct({
                      request: Schema.Struct({
                        set: Schema.Record(Schema.String, Schema.Array(Schema.String)),
                      }),
                    }),
                  ),
                }),
              ),
            }),
          ),
        }),
      }),
    }),
  }),
});
const decodePanelProxyConfig = Schema.decodeUnknownEffect(PanelProxyConfig);

/** Someone made by the node admin with the test password, holding nothing yet. */
const createPerson = (send: Send, cookie: string, username: string) =>
  send.post("/v1/people", cookie, { username, password: PASSWORD }).pipe(
    Effect.tap((sent) => Effect.sync(() => assert.strictEqual(sent.status, 201))),
    bodyAs(System.Person),
  );

const createBob = (send: Send, cookie: string) => createPerson(send, cookie, "bob");

/** Grants `personId` the role `roleId` on the node. */
const grantNode = (send: Send, cookie: string, personId: string, roleId: Ids.RoleId) =>
  send.post("/v1/memberships", cookie, { personId, scope: Access.NODE_SCOPE, roleId }).pipe(
    Effect.tap((sent) => Effect.sync(() => assert.strictEqual(sent.status, 201))),
    bodyAs(Access.Membership),
  );

const peopleOf = (send: Send, cookie: string) =>
  send.get("/v1/people", cookie).pipe(bodyAs(System.PersonList));

const patch = (send: Send, cookie: string, personId: string, json: System.PersonUpdate) =>
  send.patch(`/v1/people/${personId}`, cookie, json);

const meAs = (send: Send, credential: { readonly cookie?: string; readonly bearer?: string }) =>
  send("/v1/me", credential);

const login = (send: Send, username: string, password: string) =>
  send("/v1/auth/login", { method: "POST", json: { username, password } });

layer(TestStore.platform, { buildPerTest: true })("system routes", (it) => {
  it.effect(
    "stores bounded build settings for the node admin, refusing a stale save",
    withAdmin(function* ({ send, cookie }) {
      const read = () =>
        send.get("/v1/system/builds", cookie).pipe(bodyAs(System.RevisedBuildSettings));
      const defaults = yield* read();
      assert.deepStrictEqual(defaults, { ...System.DEFAULT_BUILD_SETTINGS, revision: 1 });
      const settings = {
        cpuMillis: 3000,
        memoryBytes: 2 * 1024 ** 3,
        diskBytes: 4 * 1024 ** 3,
        timeoutMinutes: 8,
        revision: 1,
      };
      const update = () => send.put("/v1/system/builds", cookie, settings);
      yield* answers(update(), 200);
      const replayed = yield* refused(update(), 409);
      assert.strictEqual(replayed.code, "stale_revision");
      const saved = yield* read();
      assert.deepStrictEqual(saved, { ...settings, revision: 2 });
      yield* answersProblem(
        send.put("/v1/system/builds", cookie, { ...settings, timeoutMinutes: 121 }),
        400,
      );
      yield* createBob(send, cookie);
      const bob = yield* signIn(send, "bob");
      yield* answersProblem(send.get("/v1/system/builds", bob), 403);
      yield* answersProblem(send.put("/v1/system/builds", bob, settings), 403);
    }),
  );
  it.effect(
    "stores how the node paces its automatic starts for the node admin, refusing a stale save",
    withAdmin(function* ({ send, cookie }) {
      const read = () =>
        send.get("/v1/system/starts", cookie).pipe(bodyAs(System.RevisedStartSettings));
      const defaults = yield* read();
      assert.deepStrictEqual(defaults, { ...System.DEFAULT_START_SETTINGS, revision: 1 });
      assert.deepInclude(defaults, { maxConcurrentStarts: 4, readyTimeoutSeconds: 300 });
      const settings = { maxConcurrentStarts: 2, readyTimeoutSeconds: 90, revision: 1 };
      const update = (json: unknown = settings, who = cookie) =>
        send.put("/v1/system/starts", who, json);
      const saved = yield* update().pipe(bodyAs(System.RevisedStartSettings));
      assert.deepStrictEqual(saved, { ...settings, revision: 2 });
      const replayed = yield* refused(update(), 409);
      assert.strictEqual(replayed.code, "stale_revision");
      const kept = yield* read();
      assert.deepStrictEqual(kept, { ...settings, revision: 2 });
      for (const out of [
        { maxConcurrentStarts: 0 },
        { maxConcurrentStarts: 65 },
        { readyTimeoutSeconds: 4 },
        { readyTimeoutSeconds: 3601 },
      ]) {
        yield* answersProblem(update({ ...settings, revision: 2, ...out }), 400);
      }
      yield* createBob(send, cookie);
      const bob = yield* signIn(send, "bob");
      yield* answersProblem(send.get("/v1/system/starts", bob), 403);
      yield* answersProblem(update({ ...settings, revision: 2 }, bob), 403);
    }),
  );
  it.effect(
    "keeps the node settings for the node admin: the OTLP headers write-only, a refusal never quoting them",
    withAdmin(function* ({ send, cookie }) {
      const secret = "s3cr3t-collector-token";
      const read = (who = cookie) =>
        send.get("/v1/system/settings", who).pipe(bodyAs(System.NodeSettings));
      const update = (json: unknown, who = cookie) => send.patch("/v1/system/settings", who, json);
      const defaults = yield* read();
      assert.deepInclude(defaults, {
        logLevel: "info",
        keepSystemBackups: 7,
        nodeName: null,
        otlpEndpoint: null,
        hasOtlpHeaders: false,
        gatewayCpuMillis: 2000,
        gatewayMemoryMib: 1024,
        pendingRestart: [],
        revision: 1,
      });
      // The test node runs without launch.json, so it says why it cannot restart.
      assert.isFalse(defaults.restart.supported);
      assert.include(defaults.restart.unsupportedReason ?? "", "cannot restart itself");

      const saved = yield* update({
        revision: 1,
        logLevel: "debug",
        nodeName: "eu-1",
        otlpEndpoint: "https://otel.example:4318",
        otlpHeaders: `Authorization=Bearer ${secret}`,
        gatewayMemoryMib: 2048,
      }).pipe(bodyAs(System.NodeSettings));
      assert.deepInclude(saved, {
        logLevel: "debug",
        nodeName: "eu-1",
        otlpEndpoint: "https://otel.example:4318",
        hasOtlpHeaders: true,
        gatewayMemoryMib: 2048,
        revision: 2,
      });
      assert.deepStrictEqual(saved.pendingRestart, [
        "otlpEndpoint",
        "otlpHeaders",
        "gatewayMemoryMib",
      ]);
      const again = yield* send.get("/v1/system/settings", cookie);
      const againText = yield* encodeJson(again.json);
      assert.notInclude(againText, secret);

      // Leaving the headers out keeps them; null removes them.
      const kept = yield* update({ revision: 2, keepSystemBackups: 30 }).pipe(
        bodyAs(System.NodeSettings),
      );
      assert.isTrue(kept.hasOtlpHeaders);
      const stale = yield* refused(update({ revision: 2, logLevel: "warn" }), 409);
      assert.strictEqual(stale.code, "stale_revision");

      for (const [json, pointer] of [
        [{ otlpHeaders: secret }, "/otlpHeaders"],
        [{ otlpEndpoint: `https://user:${secret}@otel.example` }, "/otlpEndpoint"],
        [{ nodeName: "" }, "/nodeName"],
      ] as const) {
        const sent = yield* update({ revision: 3, ...json });
        const problem = yield* refused(Effect.succeed(sent), 422);
        assert.strictEqual(problem.code, "invalid_node_settings");
        assert.deepInclude(sent.json, { pointer });
        const sentText = yield* encodeJson(sent.json);
        assert.notInclude(sentText, secret);
      }
      for (const out of [
        { gatewayCpuMillis: 99 },
        { gatewayMemoryMib: 65_537 },
        { keepSystemBackups: 0 },
        { logLevel: "loud" },
      ]) {
        yield* answersProblem(update({ revision: 3, ...out }), 400);
      }

      const removed = yield* update({ revision: 3, otlpHeaders: null }).pipe(
        bodyAs(System.NodeSettings),
      );
      assert.isFalse(removed.hasOtlpHeaders);
      assert.deepStrictEqual(removed.pendingRestart, ["otlpEndpoint", "gatewayMemoryMib"]);

      const history = yield* send.get("/v1/history?scope=node&limit=20", cookie);
      const changes = yield* encodeJson(history.json);
      assert.include(changes, "system.settings.changed");
      assert.include(changes, "otlpHeaders");
      assert.notInclude(changes, secret);
      assert.notInclude(changes, "otel.example");

      yield* refused(send.post("/v1/system/restart", cookie), 409);

      yield* createBob(send, cookie);
      const bob = yield* signIn(send, "bob");
      yield* answersProblem(send.get("/v1/system/settings", bob), 403);
      yield* answersProblem(update({ revision: 4, logLevel: "trace" }, bob), 403);
      yield* answersProblem(send.post("/v1/system/restart", bob), 403);
    }),
  );
  it.effect(
    "hands the master key to a node admin who enters their password again, and to no one else",
    withAdmin(function* ({ send, cookie }) {
      const status = (who = cookie) =>
        send.get("/v1/system/master-key", who).pipe(bodyAs(System.MasterKeyStatus));
      const reveal = (password: string, who = cookie) =>
        send.post("/v1/system/master-key/export", who, { password });
      const confirm = (json: unknown, who = cookie) =>
        send.post("/v1/system/master-key/confirm", who, json);
      const reminder = Effect.gen(function* () {
        const { report } = yield* send
          .get("/v1/node/health", cookie)
          .pipe(bodyAs(Catalog.NodeHealthSnapshot));
        return Arr.findFirst(report.checks, ({ id }) => id === "master-key-backup").pipe(
          Option.map((check) => check.status),
          Option.getOrNull,
        );
      });

      const alerts = (state: Alerts.AlertState) =>
        send.get(`/v1/alerts?scope=node&state=${state}`, cookie).pipe(
          bodyAs(Alerts.AlertList),
          Effect.map(({ alerts }) => alerts.map(({ kind, occurrences }) => [kind, occurrences])),
        );
      yield* ensureBackupAlert;
      yield* ensureBackupAlert;
      const before = yield* status();
      assert.isNull(before.masterKeyBackedUpAt);
      assert.strictEqual(yield* reminder, "report");

      const wrong = yield* reveal("not the password");
      const problem = yield* refused(Effect.succeed(wrong), 422);
      assert.strictEqual(problem.code, "wrong_password");
      assert.deepInclude(wrong.json, { pointer: "/password" });

      const sent = yield* reveal(PASSWORD);
      assert.strictEqual(sent.headers["cache-control"], "no-store");
      const exported = yield* as(System.MasterKey)(sent.json);
      assert.match(exported.key, /^[0-9a-f]{64}$/u);
      assert.strictEqual(exported.fingerprint, before.fingerprint);
      assert.strictEqual(exported.installationId, before.installationId);
      const seenStill = yield* status();
      assert.isNull(seenStill.masterKeyBackedUpAt, "showing it is not saving it");

      // A token of the same admin, holding all they hold, gets the status alone.
      const minted = yield* send
        .post("/v1/me/tokens", cookie, {
          expiresAt: null,
          name: "agent",
          grants: [{ scope: Access.NODE_SCOPE, roleId: Access.NODE_ADMIN_ROLE_ID }],
        })
        .pipe(bodyAs(Created));
      const asToken = { bearer: minted.secret, method: "POST" } as const;
      const readable = yield* send("/v1/system/master-key", { bearer: minted.secret });
      const readableText = yield* encodeJson(readable.json);
      assert.strictEqual(readable.status, 200);
      assert.notInclude(readableText, exported.key);
      for (const [path, json] of [
        ["export", { password: PASSWORD }],
        ["confirm", { fingerprint: exported.fingerprint }],
      ] as const) {
        const denied = yield* send(`/v1/system/master-key/${path}`, { ...asToken, json });
        yield* answersProblem(Effect.succeed(denied), 403);
        assert.deepInclude(denied.json, { missing: [{ kind: "person" }] });
      }

      // Running the node's settings is not enough either.
      const operators = yield* send
        .post("/v1/node/roles", cookie, { name: "Settings", permissions: ["node.settings"] })
        .pipe(bodyAs(Access.Role));
      const { id: bobId } = yield* createBob(send, cookie);
      const bob = yield* signIn(send, "bob");
      yield* answersProblem(send.get("/v1/system/master-key", bob), 403);
      yield* grantNode(send, cookie, bobId, operators.id);
      yield* answersProblem(reveal(PASSWORD, bob), 403);
      yield* answersProblem(confirm({ fingerprint: exported.fingerprint }, bob), 403);

      const mismatched = yield* refused(confirm({ key: "0".repeat(64) }), 422);
      assert.strictEqual(mismatched.code, "wrong_master_key");
      yield* refused(confirm({ key: "my dog's name" }), 422);
      yield* refused(confirm({ fingerprint: "0".repeat(64) }), 422);
      assert.strictEqual(yield* reminder, "report");
      assert.deepStrictEqual(yield* alerts("open"), [["master_key_not_backed_up", 1]]);
      const confirmed = yield* confirm({ key: ` ${exported.key}\n` }).pipe(
        bodyAs(System.MasterKeyStatus),
      );
      assert.isNotNull(confirmed.masterKeyBackedUpAt);
      assert.strictEqual(yield* reminder, "pass");
      yield* ensureBackupAlert;
      assert.deepStrictEqual(yield* alerts("open"), []);
      assert.deepStrictEqual(yield* alerts("resolved"), [["master_key_not_backed_up", 1]]);

      const history = yield* send.get("/v1/history?scope=node&limit=50", cookie);
      const entries = yield* encodeJson(history.json);
      assert.include(entries, "system.masterKey.exported");
      assert.include(entries, "system.masterKey.confirmed");
      assert.notInclude(entries, exported.key);
    }),
  );
  it.effect(
    "stops guesses at the password that shows the master key",
    withAdmin(function* ({ send, cookie }) {
      const reveal = (password: string) =>
        send.post("/v1/system/master-key/export", cookie, { password });
      for (let attempt = 0; attempt < DEFAULTS.pair.attempts; attempt++) {
        yield* answersProblem(reveal("not the password"), 422);
      }
      const throttled = yield* reveal(PASSWORD);
      yield* answersProblem(Effect.succeed(throttled), 429);
      assert.strictEqual(throttled.headers["retry-after"], "900");
      yield* TestClock.adjust("15 minutes");
      yield* answers(reveal(PASSWORD), 200);
    }),
  );
  it.effect(
    "takes no change and starts no operation while a restart or update settles, as a rollback would undo them",
    () =>
      TestLifecycle.world(() =>
        Effect.gen(function* () {
          const data = "/srv/alloco/settling";
          const { send, connect } = yield* harnessOf(
            routes,
            TestSystem.layer({ update: { dataDir: data } }),
          );
          const cookie = yield* signIn(send);
          const { unit } = yield* elsewhere(send, cookie);
          const recordAt = (stage: UpdateRecord.Stage | "unreadable", kind?: "restart") =>
            TestSystem.recordUpdate(data, stage, kind);
          const change = () =>
            send.patch("/v1/system/settings", cookie, { revision: 1, logLevel: "debug" });
          const settling = (sent: Sent, what: string) => {
            assert.strictEqual(sent.status, 503);
            assert.strictEqual(sent.headers["retry-after"], "5");
            assert.deepInclude(sent.json, {
              type: "https://alloco.dev/problems/unavailable",
              service: "node",
              detail: `alloco is finishing ${what}; try again in a moment. If it does not finish, run \`alloco update resume\` on the host. After a disk error, check the disk and reboot the host first.`,
            });
          };

          yield* recordAt("running", "restart");
          const changed = yield* change();
          settling(changed, "a restart");
          const project = yield* send.post("/v1/projects", cookie, { name: "late" });
          settling(project, "a restart");
          // Signing out revokes a session a rollback would bring back, and a bootstrap makes one.
          const out = yield* send.post("/v1/auth/logout", cookie);
          settling(out, "a restart");
          const bootstrap = yield* send("/v1/auth/bootstrap", {
            method: "POST",
            json: {
              token: "abc",
              username: "carol",
              password: PASSWORD,
              organisationName: "carol",
              budget: ADMIN.budget,
            },
          });
          settling(bootstrap, "a restart");
          // A console takes commands and a forward files its session: neither upgrades.
          const console = yield* connect(`/v1/units/${unit.id}/console`, { cookie });
          assert.isUndefined(console.client);
          if (console.sent !== undefined) settling(console.sent, "a restart");
          const forward = yield* connect(
            `/v1/units/${unit.id}/ports/6567/forward?session=cli-run-1`,
            {
              cookie,
            },
          );
          assert.isUndefined(forward.client);
          if (forward.sent !== undefined) settling(forward.sent, "a restart");
          // Signing in still works, and a second restart says what runs.
          yield* signIn(send);
          const again = yield* send.post("/v1/system/restart", cookie);
          assert.notStrictEqual(again.status, 503);
          // Reads, health and readiness still answer.
          const read = yield* send.get("/v1/system/settings", cookie);
          assert.strictEqual(read.status, 200);
          const status = yield* send.get("/v1/system/update", cookie);
          assert.strictEqual(status.status, 200);
          const health = yield* send.get("/v1/live", cookie);
          assert.strictEqual(health.status, 200);
          // So does a permission check, though it is a POST: the panel asks one on every screen.
          const checked = yield* send.post("/v1/checks", cookie, {
            checks: [{ action: "system.read", targets: {} }],
          });
          assert.strictEqual(checked.status, 200);

          // The previous node a rollback starts again waits too, until the record is final.
          yield* recordAt("rolling_back");
          const previous = yield* change();
          settling(previous, "an update");
          // A record no one can read could be either: say how to recover, not to wait.
          yield* recordAt("unreadable");
          const unreadable = yield* change();
          assert.strictEqual(unreadable.status, 503);
          assert.deepInclude(unreadable.json, {
            type: "https://alloco.dev/problems/unavailable",
            detail:
              "alloco cannot tell whether an update or restart is still settling. The update record cannot be read. Run `alloco update status` on the host.",
          });

          // The disk does not give it: the record may be whole, so nothing is repaired by hand.
          const disk = yield* FakeHostControl;
          yield* disk.failReads(data, "EIO");
          const down = yield* change();
          assert.strictEqual(down.status, 503);
          assert.deepInclude(down.json, { service: "disk", detail: DISK_FAILED });
          yield* disk.failReads(data, undefined);

          yield* recordAt("running", "restart");
          const marker = yield* UpdateRecord.readMarker(data).pipe(
            Effect.flatMap(Effect.fromOption),
          );
          yield* UpdateRecord.writeMarker(data, {
            ...marker,
            copies: { database: "db", settings: "settings" },
          });
          const early = yield* change();
          settling(early, "a restart");
          const told = yield* send.get("/v1/system/update", cookie);
          assert.deepInclude(told.json, { needsRecovery: true });
          yield* recordAt("done", "restart");
          const saved = yield* change();
          assert.strictEqual(saved.status, 200);
        }),
      ),
  );
  describe("people", () => {
    it.effect(
      "lists people with active session counts and refuses duplicate usernames",
      withAdmin(function* ({ send, cookie }) {
        const bob = yield* createBob(send, cookie);
        assert.deepInclude(bob, { username: "bob", nodeMembership: null, disabled: false });
        yield* refused(
          send.post("/v1/people", cookie, { username: "bob", password: PASSWORD }),
          409,
        );
        const listed = yield* send.get("/v1/people", cookie).pipe(bodyAs(System.PersonList));
        // Both made in the same millisecond here, so in no set order.
        assert.sameDeepMembers(
          Arr.map(listed.people, (person) => [
            person.username,
            person.activeSessionCount,
            person.nodeMembership?.roleId ?? null,
          ]),
          [
            // The session bootstrap's world signed in with, and this one.
            [ADMIN.username, 2, Access.NODE_ADMIN_ROLE_ID],
            ["bob", 0, null],
          ],
        );
      }),
    );

    it.effect(
      "creates someone holding nothing, who sees the node once granted Node Viewer",
      withAdmin(function* ({ send, cookie }) {
        const bob = yield* createBob(send, cookie);
        const bobCookie = yield* signIn(send, "bob");
        const me = yield* meAs(send, { cookie: bobCookie }).pipe(bodyAs(Access.Me));
        assert.deepStrictEqual(me.node, []);
        yield* answersProblem(send.get("/v1/node/health", bobCookie), 403);
        yield* answersProblem(send.get("/v1/system/status", bobCookie), 403);

        const granted = yield* grantNode(send, cookie, bob.id, Access.NODE_VIEWER_ROLE_ID);
        const listed = yield* peopleOf(send, cookie);
        assert.deepStrictEqual(
          Arr.findFirst(listed.people, (person) => person.id === bob.id).pipe(
            Option.map((person) => person.nodeMembership),
            Option.getOrNull,
          ),
          { id: granted.id, roleId: Access.NODE_VIEWER_ROLE_ID },
        );
        yield* answers(send.get("/v1/node/health", bobCookie), 200);
        yield* answers(send.get("/v1/system/status", bobCookie), 200);
        // node.read lists no one and changes nothing.
        yield* answersProblem(send.get("/v1/people", bobCookie), 403);
        yield* answersProblem(
          send.post("/v1/orgs", bobCookie, { name: "mine", budget: ADMIN.budget }),
          403,
        );
      }),
    );

    it.effect(
      "never loses the last active node admin",
      withAdmin(function* ({ send, cookie }) {
        const admin = (yield* peopleOf(send, cookie)).people[0];
        const held = admin?.nodeMembership;
        if (admin === undefined || held === undefined || held === null) {
          return assert.fail("the bootstrapped admin holds Node Admin");
        }
        const lastAdmin = <R>(call: Effect.Effect<Sent, never, R>) =>
          Effect.map(refused(call, 409), (problem) =>
            assert.strictEqual(problem.code, "last_node_admin"),
          );
        const demote = (who: string, membership: Ids.MembershipId) =>
          send.patch(`/v1/memberships/${membership}`, who, {
            roleId: Access.NODE_VIEWER_ROLE_ID,
          });
        const remove = (who: string, membership: Ids.MembershipId) =>
          send.delete(`/v1/memberships/${membership}`, who);
        yield* lastAdmin(patch(send, cookie, admin.id, { disabled: true }));
        yield* lastAdmin(demote(cookie, held.id));
        yield* lastAdmin(remove(cookie, held.id));

        const bob = yield* createBob(send, cookie);
        const bobAdmin = yield* grantNode(send, cookie, bob.id, Access.NODE_ADMIN_ROLE_ID);
        const demoted = yield* demote(cookie, held.id).pipe(bodyAs(Access.Membership));
        assert.strictEqual(demoted.roleId, Access.NODE_VIEWER_ROLE_ID);
        // The admin's own session lost the right the moment the commit landed.
        yield* answersProblem(send.get("/v1/people", cookie), 403);
        const bobCookie = yield* signIn(send, "bob");
        yield* lastAdmin(patch(send, bobCookie, bob.id, { disabled: true }));
        yield* lastAdmin(remove(bobCookie, bobAdmin.id));
        yield* answers(
          send.patch(`/v1/memberships/${held.id}`, bobCookie, {
            roleId: Access.NODE_ADMIN_ROLE_ID,
          }),
          200,
        );
        yield* answers(remove(bobCookie, bobAdmin.id), 204);
      }),
    );

    it.effect(
      "disabling someone ends their sessions and tokens, and keeps them out",
      withAdmin(function* ({ send, cookie }) {
        const bob = yield* createBob(send, cookie);
        const bobCookie = yield* signIn(send, "bob");
        const minted = yield* send
          .post("/v1/me/tokens", bobCookie, { expiresAt: null, name: "agent", grants: [] })
          .pipe(bodyAs(Created));
        yield* answers(meAs(send, { bearer: minted.secret }), 200);

        const disabled = yield* patch(send, cookie, bob.id, { disabled: true }).pipe(
          bodyAs(System.Person),
        );
        assert.deepInclude(disabled, { disabled: true, activeSessionCount: 0 });
        yield* answersProblem(meAs(send, { cookie: bobCookie }), 401);
        yield* answersProblem(meAs(send, { bearer: minted.secret }), 401);
        yield* answersProblem(login(send, "bob", PASSWORD), 401);

        yield* answers(patch(send, cookie, bob.id, { disabled: false }), 200);
        yield* signIn(send, "bob");
        // Re-enabling brings back the account, never the credentials it lost.
        yield* answersProblem(meAs(send, { bearer: minted.secret }), 401);
      }),
    );

    it.effect(
      "resets a password and signs the person out everywhere",
      withAdmin(function* ({ send, cookie }) {
        const bob = yield* createBob(send, cookie);
        const bobCookie = yield* signIn(send, "bob");
        const fresh = "a much longer new passphrase";
        yield* answers(
          send.post(`/v1/people/${bob.id}/reset-password`, cookie, { password: fresh }),
          204,
        );
        yield* answersProblem(meAs(send, { cookie: bobCookie }), 401);
        yield* answersProblem(login(send, "bob", PASSWORD), 401);
        yield* answers(login(send, "bob", fresh), 200);
        yield* answersProblem(
          send.post(`/v1/people/${bob.id}/reset-password`, cookie, { password: "short" }),
          400,
        );

        const signedIn = yield* login(send, "bob", fresh);
        const freshCookie = sessionOf(signedIn).value;
        yield* answers(meAs(send, { cookie: freshCookie }), 200);
        yield* answers(send.delete(`/v1/people/${bob.id}/sessions`, cookie), 204);
        const listed = yield* send.get("/v1/people", cookie).pipe(bodyAs(System.PersonList));
        const after = Arr.findFirst(listed.people, (person) => person.id === bob.id);
        assert.strictEqual(after._tag === "Some" ? after.value.activeSessionCount : -1, 0);
        yield* answersProblem(meAs(send, { cookie: freshCookie }), 401);
        yield* answersProblem(
          send.delete("/v1/people/per_00000000000000000000000000/sessions", cookie),
          404,
        );
      }),
    );

    it.effect(
      "resets only the password of someone whose rights the caller covers",
      withAdmin(function* ({ send, cookie }) {
        const admin = (yield* peopleOf(send, cookie)).people[0];
        if (admin === undefined) return assert.fail("bootstrapped admin");
        const role = yield* send
          .post("/v1/node/roles", cookie, {
            name: "People",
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
        const carol = yield* createPerson(send, cookie, "carol");
        yield* grantNode(send, cookie, carol.id, role.id);
        const bob = yield* createBob(send, cookie);
        const carolCookie = yield* signIn(send, "carol");
        const reset = (personId: string) =>
          send.post(`/v1/people/${personId}/reset-password`, carolCookie, {
            password: "a much longer new passphrase",
          });
        yield* answers(reset(bob.id), 204);
        // A new password is a way in as the admin, whose node permissions Carol does not hold.
        const refusal = yield* answersProblem(reset(admin.id), 403);
        assert.strictEqual(refusal.type, "https://alloco.dev/problems/forbidden");
        yield* answers(login(send, ADMIN.username, PASSWORD), 200);
      }),
    );

    it.effect(
      "refuses a reset alike whoever it names, to someone with no business resetting",
      withAdmin(function* ({ send, cookie }, { org }) {
        const admin = (yield* peopleOf(send, cookie)).people[0];
        if (admin === undefined) return assert.fail("bootstrapped admin");
        const dave = yield* createPerson(send, cookie, "dave");
        yield* answers(
          send.post("/v1/memberships", cookie, {
            personId: dave.id,
            scope: Access.orgScope(org),
            roleId: Access.OWNER_ROLE_ID,
          }),
          201,
        );
        yield* createPerson(send, cookie, "carol");
        const carolCookie = yield* signIn(send, "carol");
        const refusals = yield* Effect.forEach(
          [admin.id, dave.id, "per_00000000000000000000000000"],
          (personId) =>
            Effect.gen(function* () {
              const sent = yield* send.post(`/v1/people/${personId}/reset-password`, carolCookie, {
                password: "a much longer new passphrase",
              });
              yield* answersProblem(Effect.succeed(sent), 403);
              yield* as(Errors.Forbidden)(sent.json);
              const body = yield* as(JsonObject)(sent.json);
              return Rec.remove(body, "instance");
            }),
          { concurrency: 1 },
        );
        const refused = {
          type: "https://alloco.dev/problems/forbidden",
          title: "Permission denied",
          status: 403,
          detail: "Missing rights.",
          missing: [
            { kind: "permission", permission: "people.impersonate", scope: Access.NODE_SCOPE },
          ],
        };
        assert.deepStrictEqual<unknown>(
          refusals,
          [refused, refused, refused],
          "a Node Admin, a person holding an organisation she cannot see, and nobody at all",
        );
        yield* answers(login(send, "dave", PASSWORD), 200);
      }),
    );
  });

  describe("login throttling", () => {
    it.effect(
      "answers 429 with Retry-After once one address keeps failing, until it lapses",
      withApi(function* ({ send }) {
        for (let attempt = 0; attempt < DEFAULTS.pair.attempts; attempt++) {
          yield* answersProblem(login(send, ADMIN.username, "not the password"), 401);
        }
        const throttled = yield* login(send, ADMIN.username, PASSWORD);
        const problem = yield* answersProblem(Effect.succeed(throttled), 429);
        assert.strictEqual(problem.type, "https://alloco.dev/problems/too-many-requests");
        const { retryAfterSeconds } = yield* as(Throttled)(throttled.json);
        assert.strictEqual(retryAfterSeconds, 15 * 60);
        assert.strictEqual(throttled.headers["retry-after"], "900");
        assert.notProperty(throttled.headers, "set-cookie");

        yield* TestClock.adjust("15 minutes");
        const signedIn = yield* login(send, ADMIN.username, PASSWORD);
        assert.strictEqual(signedIn.status, 200);
        assert.isString(sessionOf(signedIn).value);
        // A success starts the pair over: the next mistakes are counted from nothing.
        for (let attempt = 1; attempt < DEFAULTS.pair.attempts; attempt++) {
          yield* answersProblem(login(send, ADMIN.username, "not the password"), 401);
        }
        yield* answers(login(send, ADMIN.username, PASSWORD), 200);
      }),
    );

    it.effect(
      "trusts client IP only from loopback carrying this boot's gateway proxy token",
      withApi(function* ({ send }, world) {
        const caddySync = yield* CaddySync;
        const domains = yield* Domains;
        yield* domains.setPanelHostname(world.admin, { hostname: "panel.example.com" });
        yield* caddySync.reconcileNow;
        const last = yield* TestCatalog.lastAppliedCaddyConfig;
        const config = yield* Effect.orDie(decodePanelProxyConfig(last));
        const setHeaders =
          config.apps.http.servers.alloco.routes[1]?.handle[0]?.headers?.request.set;
        const proxyToken = setHeaders?.[GatewayConfig.PROXY_TOKEN_HEADER]?.[0] ?? "";
        assert.isNotEmpty(proxyToken);
        assert.deepStrictEqual(setHeaders?.[GatewayConfig.CLIENT_IP_HEADER], [
          "{http.vars.client_ip}",
        ]);

        const asClient = (
          remoteAddress: string,
          password: string,
          headers: Readonly<Record<string, string>> = {},
        ) =>
          send("/v1/auth/login", {
            method: "POST",
            remoteAddress,
            headers,
            json: { username: ADMIN.username, password },
          });

        // Loopback without the proxy token cannot spoof another client IP.
        for (let attempt = 0; attempt < DEFAULTS.pair.attempts; attempt++) {
          yield* asClient("127.0.0.1", "not the password", {
            "x-forwarded-for": `198.51.100.${attempt + 1}`,
            "x-alloco-client-ip": `198.51.100.${attempt + 1}`,
          });
        }
        yield* answersProblem(
          asClient("127.0.0.1", PASSWORD, { "x-alloco-client-ip": "203.0.113.99" }),
          429,
        );

        // Valid proxy token on loopback isolates each real client IP.
        for (let attempt = 0; attempt < DEFAULTS.pair.attempts; attempt++) {
          yield* asClient("127.0.0.1", "not the password", {
            "x-alloco-proxy": proxyToken,
            "x-alloco-client-ip": "198.51.100.7",
          });
        }
        yield* answersProblem(
          asClient("127.0.0.1", PASSWORD, {
            "x-alloco-proxy": proxyToken,
            "x-alloco-client-ip": "198.51.100.7",
          }),
          429,
        );
        const forwarded = yield* asClient("127.0.0.1", PASSWORD, {
          "x-alloco-proxy": proxyToken,
          "x-alloco-client-ip": "203.0.113.1",
        });
        assert.strictEqual(forwarded.status, 200);
        // The session remembers the client IP the gateway vouched for, not the loopback peer.
        const listed = yield* send
          .get("/v1/me/sessions", sessionOf(forwarded).value)
          .pipe(bodyAs(Access.SessionList));
        assert.deepStrictEqual(
          Arr.map(
            Arr.filter(listed.sessions, (session) => session.current),
            (session) => session.ip,
          ),
          ["203.0.113.1"],
        );

        // A non-loopback peer cannot use the proxy token to spoof another client IP.
        for (let attempt = 0; attempt < DEFAULTS.pair.attempts; attempt++) {
          yield* asClient("198.51.100.99", "not the password", {
            "x-alloco-proxy": proxyToken,
            "x-alloco-client-ip": `203.0.113.${attempt + 10}`,
          });
        }
        yield* answersProblem(
          asClient("198.51.100.99", PASSWORD, {
            "x-alloco-proxy": proxyToken,
            "x-alloco-client-ip": "203.0.113.200",
          }),
          429,
        );
      }),
    );
  });

  describe("node log", () => {
    it.effect("pages the log newest first for the node admin alone, filtered and counted", () =>
      TestLifecycle.world(() =>
        Effect.gen(function* () {
          const dir = yield* writtenLog;
          const { send } = yield* harnessOf(routes, TestSystem.layer({ logs: { dir } }));
          const cookie = yield* signIn(send);
          const read = (query: string) =>
            send.get(`/v1/system/logs${query}`, cookie).pipe(
              Effect.tap((sent) => Effect.sync(() => assert.strictEqual(sent.status, 200))),
              bodyAs(System.SystemLogsResponse),
            );

          const messages = (logs: System.SystemLogsResponse) =>
            Arr.map(logs.entries, (entry) => entry.message);

          const all = yield* read("");
          assert.deepStrictEqual(messages(all), [
            "unit.reconcile",
            "a hot update failed after commit",
            "domain DNS check failed",
            "http.request",
            "node.boot",
          ]);
          assert.deepStrictEqual(all.counts, { debug: 1, info: 2, warn: 1, error: 1 });
          assert.isNull(all.nextCursor);
          const failed = all.entries[1];
          assert.strictEqual(failed?.level, "ERROR");
          assert.strictEqual(failed?.timestamp, isoAt(3));
          assert.deepStrictEqual(failed?.annotations, { requestId: "abc" });
          assert.strictEqual(failed?.cause, "Error: Disk Exploded\n    at somewhere");
          assert.isNull(all.entries[3]?.annotations ?? null);

          // Levels pick buckets, in any order; the counts stay those of the whole log.
          const loud = yield* read("?levels=ERROR,WARN");
          assert.deepStrictEqual(messages(loud), [
            "a hot update failed after commit",
            "domain DNS check failed",
          ]);
          assert.deepStrictEqual(loud.counts, all.counts);
          const quiet = yield* read("?levels=INFO");
          assert.deepStrictEqual(messages(quiet), ["unit.reconcile", "node.boot"]);
          const debugged = yield* read("?levels=DEBUG");
          assert.deepStrictEqual(messages(debugged), ["http.request"]);

          // Over messages, annotations and causes alike, case aside; the counts follow the search.
          const exploded = yield* read("?search=disk%20EXPLODED");
          assert.deepStrictEqual(messages(exploded), ["a hot update failed after commit"]);
          assert.deepStrictEqual(exploded.counts, { debug: 0, info: 0, warn: 0, error: 1 });
          const byAnnotation = yield* read("?search=play.example&levels=INFO,WARN");
          assert.deepStrictEqual(messages(byAnnotation), ["domain DNS check failed"]);
          assert.deepStrictEqual(byAnnotation.counts, { debug: 0, info: 0, warn: 1, error: 0 });
          const nothing = yield* read("?search=unt_1&levels=WARN");
          assert.deepStrictEqual(nothing, {
            entries: [],
            counts: { debug: 0, info: 1, warn: 0, error: 0 },
            nextCursor: null,
          });

          // Page by page with each page's cursor, until none is left.
          const first = yield* read("?limit=2");
          assert.deepStrictEqual(messages(first), [
            "unit.reconcile",
            "a hot update failed after commit",
          ]);
          assert.deepStrictEqual(first.counts, all.counts);
          const second = yield* read(`?limit=2&before=${first.nextCursor ?? ""}`);
          assert.deepStrictEqual(messages(second), ["domain DNS check failed", "http.request"]);
          const third = yield* read(`?limit=2&before=${second.nextCursor ?? ""}`);
          assert.deepStrictEqual(messages(third), ["node.boot"]);
          assert.isNull(third.nextCursor);

          yield* Effect.forEach(
            [
              "limit=0",
              "limit=501",
              "levels=TRACE",
              "levels=",
              "levels=INFO,",
              "levels=info",
              "before=yesterday",
              `before=1|00000000|1${"0".repeat(130)}`,
            ],
            (query) => answersProblem(send.get(`/v1/system/logs?${query}`, cookie), 400),
            { concurrency: 1 },
          );

          const bob = yield* createBob(send, cookie).pipe(Effect.andThen(signIn(send, "bob")));
          yield* answersProblem(send.get("/v1/system/logs", bob), 403);
          yield* answersProblem(send("/v1/system/logs"), 401);
        }),
      ),
    );

    it.effect("answers an empty log before the node has written one", () =>
      TestLifecycle.world(() =>
        Effect.gen(function* () {
          const dir = `${yield* TestStore.dataDir}/never-written`;
          const { send } = yield* harnessOf(routes, TestSystem.layer({ logs: { dir } }));
          const cookie = yield* signIn(send);
          const sent = yield* send.get("/v1/system/logs?levels=ERROR&search=x", cookie);
          assert.strictEqual(sent.status, 200);
          const empty = yield* decodeLogs(sent.json);
          assert.deepStrictEqual(empty, {
            entries: [],
            counts: { debug: 0, info: 0, warn: 0, error: 0 },
            nextCursor: null,
          });
        }),
      ),
    );
  });

  describe("system backups and status", () => {
    it.effect(
      "answers a system backup the disk has no room for as a full disk, with the reason",
      withAdmin(function* ({ send, cookie }) {
        yield* TestSystem.leaveRoom(1);
        const made = yield* send.post("/v1/system/backups", cookie);
        // Every other room refusal (volume backups, uploads, Files) answers 409 node_disk_full.
        yield* answersProblem(Effect.succeed(made), 409);
        const problem = yield* as(Schema.Struct({ code: Schema.String, detail: Schema.String }))(
          made.json,
        );
        assert.strictEqual(problem.code, "node_disk_full");
        assert.include(problem.detail, "Not enough disk space for this system backup");
      }),
    );
    it.effect(
      "takes, lists, reports and deletes alloco.db backups",
      withAdmin(function* ({ send, cookie }) {
        const made = yield* send.post("/v1/system/backups", cookie);
        assert.strictEqual(made.status, 201);
        const backup = yield* decodeBackup(made.json);
        assert.strictEqual(backup.kind, "manual");
        assert.match(backup.sha256, /^[0-9a-f]{64}$/u);

        const listed = yield* send
          .get("/v1/system/backups", cookie)
          .pipe(bodyAs(System.SystemBackupList));
        assert.deepStrictEqual(
          Arr.map(listed.backups, (one) => one.id),
          [backup.id],
        );
        const status = yield* send
          .get("/v1/system/status", cookie)
          .pipe(bodyAs(System.SystemStatus));
        assert.strictEqual(status.lastBackup?.id, backup.id);
        assert.strictEqual(status.gateway.container.state, "unmanaged");

        yield* answers(send.delete(`/v1/system/backups/${backup.id}`, cookie), 204);
        yield* answersProblem(send.delete(`/v1/system/backups/${backup.id}`, cookie), 404);
        const bobCookie = yield* createBob(send, cookie).pipe(Effect.andThen(signIn(send, "bob")));
        yield* answersProblem(send.get("/v1/system/status", bobCookie), 403);
        yield* answersProblem(send.post("/v1/system/backups", bobCookie), 403);
      }),
    );
  });
});
