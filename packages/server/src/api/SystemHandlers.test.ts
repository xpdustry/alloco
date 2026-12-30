import { Access, Alerts, Catalog, type Ids, System } from "@alloco/contract";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { ADMIN } from "#access/TestAccess.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import * as GatewayConfig from "#domains/CaddyConfig.ts";
import { CaddySync } from "#domains/CaddySync.ts";
import { Domains } from "#domains/Domains.ts";
import * as TestStore from "#store/TestStore.ts";
import { ATTEMPTS } from "#system/LoginThrottle.ts";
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
  mint,
} from "./TestHttp.ts";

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
  send.post("/api/people", cookie, { username, password: PASSWORD }).pipe(
    Effect.tap((sent) => Effect.sync(() => assert.strictEqual(sent.status, 201))),
    bodyAs(System.Person),
  );

const createBob = (send: Send, cookie: string) => createPerson(send, cookie, "bob");

/** Grants `personId` the role `roleId` on the node. */
const grantNode = (send: Send, cookie: string, personId: string, roleId: Ids.RoleId) =>
  send.post("/api/memberships", cookie, { personId, scope: Access.NODE_SCOPE, roleId }).pipe(
    Effect.tap((sent) => Effect.sync(() => assert.strictEqual(sent.status, 201))),
    bodyAs(Access.Membership),
  );

const meAs = (send: Send, credential: { readonly cookie?: string; readonly bearer?: string }) =>
  send("/api/me", credential);

const login = (send: Send, username: string, password: string) =>
  send("/api/auth/login", { method: "POST", json: { username, password } });

layer(TestStore.platform, { buildPerTest: true })("system routes", (it) => {
  it.effect(
    "hands the master key to a node admin who enters their password again, and to no one else",
    withAdmin(function* ({ send, cookie }) {
      const status = (who = cookie) =>
        send.get("/api/system/master-key", who).pipe(bodyAs(System.MasterKeyStatus));
      const reveal = (password: string, who = cookie) =>
        send.post("/api/system/master-key/export", who, { password });
      const confirm = (json: unknown, who = cookie) =>
        send.post("/api/system/master-key/confirm", who, json);
      const reminder = Effect.gen(function* () {
        const { report } = yield* send
          .get("/api/node/health", cookie)
          .pipe(bodyAs(Catalog.NodeHealthSnapshot));
        return Arr.findFirst(report.checks, ({ id }) => id === "master-key-backup").pipe(
          Option.map((check) => check.status),
          Option.getOrNull,
        );
      });

      const alerts = (state: Alerts.AlertState) =>
        send.get(`/api/alerts?scope=node&state=${state}`, cookie).pipe(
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
      const minted = yield* mint(send, cookie, [
        { scope: Access.NODE_SCOPE, roleId: Access.NODE_ADMIN_ROLE_ID },
      ]);
      const asToken = { bearer: minted.secret, method: "POST" } as const;
      const readable = yield* send("/api/system/master-key", { bearer: minted.secret });
      const readableText = yield* encodeJson(readable.json);
      assert.strictEqual(readable.status, 200);
      assert.notInclude(readableText, exported.key);
      for (const [path, json] of [
        ["export", { password: PASSWORD }],
        ["confirm", { fingerprint: exported.fingerprint }],
      ] as const) {
        const denied = yield* send(`/api/system/master-key/${path}`, { ...asToken, json });
        yield* answersProblem(Effect.succeed(denied), 403);
        assert.deepInclude(denied.json, { missing: [{ kind: "person" }] });
      }

      // Running the node's settings is not enough either.
      const operators = yield* send
        .post("/api/node/roles", cookie, { name: "Settings", permissions: ["node.settings"] })
        .pipe(bodyAs(Access.Role));
      const { id: bobId } = yield* createBob(send, cookie);
      const bob = yield* signIn(send, "bob");
      yield* answersProblem(send.get("/api/system/master-key", bob), 403);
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

      const history = yield* send.get("/api/history?scope=node&limit=50", cookie);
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
        send.post("/api/system/master-key/export", cookie, { password });
      for (let attempt = 0; attempt < ATTEMPTS.pair; attempt++) {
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
            send.patch("/api/system/settings", cookie, { revision: 1, logLevel: "debug" });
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
          const project = yield* send.post("/api/projects", cookie, { name: "late" });
          settling(project, "a restart");
          // Signing out revokes a session a rollback would bring back, and a bootstrap makes one.
          const out = yield* send.post("/api/auth/logout", cookie);
          settling(out, "a restart");
          const bootstrap = yield* send("/api/auth/bootstrap", {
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
          // A console takes commands, so it does not upgrade.
          const console = yield* connect(`/api/units/${unit.id}/console`, { cookie });
          assert.isUndefined(console.client);
          if (console.sent !== undefined) settling(console.sent, "a restart");
          // Signing in still works, and a second restart says what runs.
          yield* signIn(send);
          const again = yield* send.post("/api/system/restart", cookie);
          assert.notStrictEqual(again.status, 503);
          // Reads, health and readiness still answer.
          const read = yield* send.get("/api/system/settings", cookie);
          assert.strictEqual(read.status, 200);
          const status = yield* send.get("/api/system/update", cookie);
          assert.strictEqual(status.status, 200);
          const health = yield* send.get("/api/live", cookie);
          assert.strictEqual(health.status, 200);
          // So does a permission check, though it is a POST: the panel asks one on every screen.
          const checked = yield* send.post("/api/checks", cookie, {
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
            copies: { database: "db" },
          });
          const early = yield* change();
          settling(early, "a restart");
          const told = yield* send.get("/api/system/update", cookie);
          assert.deepInclude(told.json, { needsRecovery: true });
          yield* recordAt("done", "restart");
          const saved = yield* change();
          assert.strictEqual(saved.status, 200);
        }),
      ),
  );
  describe("people", () => {
    it.effect(
      "resets a password and signs the person out everywhere",
      withAdmin(function* ({ send, cookie }) {
        const bob = yield* createBob(send, cookie);
        const bobCookie = yield* signIn(send, "bob");
        const fresh = "a much longer new passphrase";
        yield* answers(
          send.post(`/api/people/${bob.id}/reset-password`, cookie, { password: fresh }),
          204,
        );
        yield* answersProblem(meAs(send, { cookie: bobCookie }), 401);
        yield* answersProblem(login(send, "bob", PASSWORD), 401);
        yield* answers(login(send, "bob", fresh), 200);
        yield* answersProblem(
          send.post(`/api/people/${bob.id}/reset-password`, cookie, { password: "short" }),
          400,
        );

        const signedIn = yield* login(send, "bob", fresh);
        const freshCookie = sessionOf(signedIn).value;
        yield* answers(meAs(send, { cookie: freshCookie }), 200);
        yield* answers(send.delete(`/api/people/${bob.id}/sessions`, cookie), 204);
        const listed = yield* send.get("/api/people", cookie).pipe(bodyAs(System.PersonList));
        const after = Arr.findFirst(listed.people, (person) => person.id === bob.id);
        assert.strictEqual(after._tag === "Some" ? after.value.activeSessionCount : -1, 0);
        yield* answersProblem(meAs(send, { cookie: freshCookie }), 401);
        yield* answersProblem(
          send.delete("/api/people/per_00000000000000000000000000/sessions", cookie),
          404,
        );
      }),
    );
  });

  describe("login throttling", () => {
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
          send("/api/auth/login", {
            method: "POST",
            remoteAddress,
            headers,
            json: { username: ADMIN.username, password },
          });

        // Loopback without the proxy token cannot spoof another client IP.
        for (let attempt = 0; attempt < ATTEMPTS.pair; attempt++) {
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
        for (let attempt = 0; attempt < ATTEMPTS.pair; attempt++) {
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
          .get("/api/me/sessions", sessionOf(forwarded).value)
          .pipe(bodyAs(Access.SessionList));
        assert.deepStrictEqual(
          Arr.map(
            Arr.filter(listed.sessions, (session) => session.current),
            (session) => session.ip,
          ),
          ["203.0.113.1"],
        );

        // A non-loopback peer cannot use the proxy token to spoof another client IP.
        for (let attempt = 0; attempt < ATTEMPTS.pair; attempt++) {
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
});
