import { Access, Api, Catalog } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import * as McpHandlers from "@alloco/mcp/McpHandlers.ts";
import { tools } from "@alloco/mcp/McpToolkit.ts";
import { envLines } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { FakeEngineControl, revealed } from "@alloco/runtime/engine/FakeEngine.ts";
import { Authenticator } from "@alloco/server/access/Authenticator.ts";
import { ADMIN, select } from "@alloco/server/access/TestAccess.ts";
import {
  answers,
  answersProblem,
  answerText,
  as,
  asAdmin,
  Created,
  elsewhere,
  expectClosed,
  expectNext,
  harness,
  inviteBob,
  ORIGIN,
  PASSWORD,
  seed,
  seeded,
  type Sent,
  sessionOf,
  signIn,
} from "@alloco/server/api/TestHttp.ts";
import * as TestBuilds from "@alloco/server/builds/TestBuilds.ts";
import { recipeYaml } from "@alloco/server/recipes/TestRecipes.ts";
import { CommitCoordinator } from "@alloco/server/store/Commit.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { WriteSql } from "@alloco/server/store/WriteSql.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import { HttpClient, HttpClientResponse, HttpServerResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import * as Order from "effect/Order";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

const frames = (sent: Sent) =>
  sent.response.body._tag === "Stream"
    ? sent.response.body.stream.pipe(Stream.orDie, Stream.decodeText)
    : Effect.die("expected SSE").pipe(Stream.fromEffect);

const marker = "alloco-access-synthetic-marker";

layer(TestStore.platform, { buildPerTest: true })("labs/node/AccessBoundaries", (it) => {
  it.effect.each(["token", "session", "disabled account", "membership", "expiry"] as const)(
    "revalidates already-open event and console streams when revoking %s",
    (kind) =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send, connect } = yield* harness;
          const admin = yield* signIn(send);
          const { first } = yield* seed(send, admin, org);
          const seat = yield* inviteBob(send, admin, Access.orgScope(org), Access.OWNER_ROLE_ID);
          const login = yield* send("/v1/auth/login", {
            method: "POST",
            json: { username: "bob", password: PASSWORD },
          });
          const session = yield* as(Access.SignedIn)(login.json);
          const cookie = sessionOf(login).value;
          const mint = yield* send("/v1/me/tokens", {
            method: "POST",
            cookie,
            json: {
              expiresAt: null,
              name: "watcher",
              grants: [{ scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID }],
            },
          }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
          const credential = kind === "token" ? { bearer: mint.secret } : { cookie };
          if (kind === "expiry") {
            const now = yield* Clock.currentTimeMillis;
            const commits = yield* CommitCoordinator;
            yield* commits.commit(
              WriteSql.use((sql) =>
                sql`UPDATE session SET expires_at = ${now + 10_000} WHERE id = ${session.sessionId}`.pipe(
                  Effect.as({ result: undefined }),
                ),
              ),
            );
          }
          const sse = `/v1/events?scope=unit:${first.id}`;
          const ws = `/v1/units/${first.id}/console`;
          const opened = yield* send(sse, credential);
          assert.strictEqual(opened.status, 200);
          const { client } = yield* connect(ws, credential);
          if (client === undefined) return yield* Effect.die("console upgrade was refused");
          yield* expectNext(client, { type: "ready" });
          const rest = yield* frames(opened).pipe(Stream.toPull);
          const opening = yield* rest;
          assert.deepStrictEqual(opening, [": open\n\n"]);
          if (kind === "expiry") {
            yield* TestClock.adjust("10 seconds");
          } else {
            const end = {
              token: send(`/v1/me/tokens/${mint.token.id}`, { method: "DELETE", cookie }),
              session: send(`/v1/me/sessions/${session.sessionId}`, { method: "DELETE", cookie }),
              "disabled account": send(`/v1/people/${seat.person.id}`, {
                method: "PATCH",
                cookie: admin,
                json: { disabled: true },
              }),
              membership: send(`/v1/memberships/${seat.id}`, { method: "DELETE", cookie: admin }),
            }[kind];
            yield* answers(end, kind === "disabled account" ? 200 : 204);
          }
          yield* expectClosed(client, 1008, kind === "expiry" ? "expired" : "forbidden");
          const tail = yield* Effect.succeed(rest).pipe(Stream.fromPull, Stream.runCollect);
          assert.deepStrictEqual(tail, []);
          yield* answersProblem(
            send(`/v1/units/${first.id}`, credential),
            kind === "membership" ? 404 : 401,
          );
        }),
      ),
  );

  it.effect("lets only one of two accounts redeem a first-run code", () =>
    TestLifecycle.bare(
      Effect.gen(function* () {
        const { send } = yield* harness;
        const authenticator = yield* Authenticator;
        const token = yield* authenticator.createBootstrapToken;
        const code = Redacted.value(token);
        yield* answersProblem(
          send("/v1/auth/bootstrap", {
            method: "POST",
            json: {
              token: code.slice(0, -2),
              username: "first",
              password: PASSWORD,
              organisationName: "first",
              budget: ADMIN.budget,
            },
          }),
          401,
        );
        const posts = ["first", "second"].map((username) =>
          send("/v1/auth/bootstrap", {
            method: "POST",
            json: {
              token: code,
              username,
              password: PASSWORD,
              organisationName: "first",
              budget: ADMIN.budget,
            },
          }),
        );
        const results = yield* Effect.all(posts, { concurrency: 2 });
        const statuses = Arr.sort(
          results.map(({ status }) => status),
          Order.Number,
        );
        const persons = yield* select`SELECT count(*) FROM person`;
        const organisations = yield* select`SELECT count(*) FROM organisation`;
        assert.deepStrictEqual([statuses, persons, organisations], [[201, 409], [[1]], [[1]]]);
      }),
    ),
  );

  it.effect("lets only one of two accounts redeem an invite", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send, cookie } = yield* asAdmin;
        const invite = yield* send("/v1/invites", {
          method: "POST",
          cookie,
          json: { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
        }).pipe(Effect.flatMap((sent) => as(Access.InviteCreated)(sent.json)));
        const posts = ["first", "second"].map((username) =>
          send("/v1/invites/accept", {
            method: "POST",
            json: { code: invite.code, username, password: PASSWORD },
          }),
        );
        const results = yield* Effect.all(posts, { concurrency: 2 });
        assert.strictEqual(results.filter(({ status }) => status === 201).length, 1);
        assert.strictEqual(results.filter(({ status }) => status >= 400 && status < 500).length, 1);
        const persons = yield* select`SELECT count(*) FROM person`;
        const memberships = yield* select`SELECT count(*) FROM membership WHERE scope <> 'node'`;
        assert.deepStrictEqual([persons, memberships], [[[2]], [[2]]]);
      }),
    ),
  );

  it.effect(
    "keeps a saved secret out of API, History, event, journal, MCP and metadata outputs",
    () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const { send, logged } = yield* harness;
          const cookie = yield* signIn(send);
          const { project, first } = yield* seed(send, cookie, org);
          const unit = `/v1/units/${first.id}`;
          const url = `${unit}/variables`;
          const write = (value: unknown) =>
            send(url, {
              method: "POST",
              cookie,
              json: { edits: [{ op: "set", kind: "secret", key: "AUDIT", value, revision: null }] },
            });
          const sse = yield* send(`/v1/events?scope=unit:${first.id}`, { cookie });
          assert.strictEqual(sse.status, 200);
          const bus = yield* EventBus;
          const subscription = yield* bus.subscribe({});
          const saved = yield* write(marker);
          const invalid = yield* write({ invalid: marker });
          const listed = yield* send(url, { cookie });
          assert.strictEqual(saved.status, 200);
          assert.strictEqual(invalid.status, 400);
          assert.strictEqual(listed.status, 200);
          const reveal = yield* send(`${url}/AUDIT/reveal`, { method: "POST", cookie });
          assert.deepStrictEqual(reveal.json, { value: marker });
          const history = yield* send(`/v1/history?scope=unit:${first.id}`, { cookie });
          assert.strictEqual(history.status, 200);
          assert.include(Formatter.format(history.json), "secret.revealed");
          const events = yield* frames(sse).pipe(Stream.take(3), Stream.runCollect);
          assert.isTrue(events.some((event) => event.includes("history.appended")));
          const direct = yield* Stream.fromQueue(subscription).pipe(
            Stream.take(2),
            Stream.runCollect,
          );
          assert.strictEqual(direct.length, 2);

          yield* TestLifecycle.desire(first.id);
          yield* answers(send(`${unit}/actions/start`, { method: "POST", cookie }), 200);
          yield* TestLifecycle.started(first.id);
          const bodies = yield* (yield* FakeEngineControl).created;
          const withSecret = bodies.find(({ resolved }) =>
            envLines(resolved.process).includes(`AUDIT=${marker}`),
          );
          if (withSecret === undefined)
            return yield* Effect.die("no container received the marker");
          const {
            process: { env: _environment, ...process },
            ...rest
          } = withSecret.resolved;
          const metadata = { ...rest, process };

          yield* (yield* FakeEngineControl).addImage("alpine:3.20");
          const created = yield* send(`/v1/projects/${project.id}/units`, {
            method: "POST",
            cookie,
            json: {
              name: "marker-unit",
              kind: "app",
              process: { image: "alpine:3.20", user: { uid: 1000, gid: 1000 } },
              variables: [{ key: "AUDIT", kind: "secret", value: marker }],
            },
          });
          assert.strictEqual(created.status, 201);
          const change = yield* as(Catalog.UnitChange)(created.json);
          const operationId = yield* Effect.fromNullishOr(change.operationId);
          const buildId = yield* TestBuilds.built(project.id, "succeeded");
          const buildLog = yield* send(`/v1/builds/${buildId}/log`, { cookie });
          assert.strictEqual(buildLog.status, 200);
          const operations = yield* select`SELECT * FROM operation`;
          const steps = yield* select`SELECT * FROM operation_step`;
          assert.isNotEmpty(operations);
          assert.isNotEmpty(steps);
          const rows = yield* select`SELECT * FROM variable`;
          const sealed = yield* select`SELECT * FROM secret_version`;

          const authenticator = yield* Authenticator;
          const http = HttpClient.make((request, url) =>
            send(`${url.pathname}${url.search}`, { cookie }).pipe(
              Effect.provideService(Authenticator, authenticator),
              Effect.map(({ response }) =>
                HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response)),
              ),
            ),
          );
          const api = yield* HttpApiClient.make(Api, { baseUrl: ORIGIN }).pipe(
            Effect.provideService(HttpClient.HttpClient, http),
          );
          const kit = yield* tools.pipe(Effect.provide(McpHandlers.layer(api, ORIGIN)));
          const unitTool = yield* kit.handle("alloco_unit_get", { unitId: first.id });
          const historyTool = yield* kit.handle("alloco_history_list", { unitId: first.id });
          const operationTool = yield* kit.handle("alloco_operation_get", { operationId });
          const mcp = [
            (yield* Stream.runCollect(unitTool)).map(({ encodedResult }) => encodedResult),
            (yield* Stream.runCollect(historyTool)).map(({ encodedResult }) => encodedResult),
            (yield* Stream.runCollect(operationTool)).map(({ encodedResult }) => encodedResult),
          ];
          assert.nestedPropertyVal(mcp[0]?.[0], "unit.id", first.id);
          assert.include(Formatter.format(mcp[1]), "secret.revealed");
          assert.nestedPropertyVal(mcp[2]?.[0], "operation.id", operationId);
          const surfaces = {
            saved: saved.json,
            listed: listed.json,
            problem: invalid.json,
            logged: yield* logged,
            history: history.json,
            events,
            direct,
            created: created.json,
            buildLog: buildLog.json,
            operations,
            steps,
            rows,
            sealed,
            mcp,
            metadata,
            otherCreates: bodies.filter(({ id }) => id !== withSecret.id).map(revealed),
          };
          for (const [surface, value] of Object.entries(surfaces)) {
            assert.notInclude(Formatter.format(value), marker, surface);
          }
        }),
      ),
  );

  it.effect("validates request shape and keeps a secret's escaped value as its literal", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send, cookie, first } = yield* seeded(org);
        const path = `/v1/units/${first.id}/variables`;
        const edit = (value: string, kind: "value" | "secret", additional = {}) =>
          send(path, {
            method: "POST",
            cookie,
            json: {
              edits: [{ op: "set", key: "MODE", kind, value, revision: null, ...additional }],
            },
          });
        yield* answersProblem(
          send(`/v1/units/${first.id.replace("unt_", "vol_")}`, { cookie }),
          400,
        );
        yield* answersProblem(
          send("/v1/auth/login", {
            method: "POST",
            json: { username: "x".repeat(1024), password: PASSWORD },
          }),
          400,
        );
        // `${{` is reserved in a secret too; written escaped, it is kept as the literal.
        yield* answersProblem(edit("${{other.VALUE}}", "value"), 400);
        yield* answersProblem(edit("${{other.VALUE}}", "secret"), 400);
        yield* answers(edit("$${{other.VALUE}}", "secret"), 200);
        const reveal = yield* send(`${path}/MODE/reveal`, { method: "POST", cookie });
        assert.deepStrictEqual(reveal.json, { value: "${{other.VALUE}}" });
        // An unknown field carrying a secret is refused 400 without echoing its value.
        const unknownSecret = "alloco-unknown-field-secret";
        const rejected = yield* send(path, {
          method: "POST",
          cookie,
          json: {
            edits: [{ op: "set", key: "MODE", kind: "value", value: "x", revision: null }],
            extra: unknownSecret,
          },
        });
        assert.strictEqual(rejected.status, 400);
        assert.notInclude(Formatter.format(rejected.json), unknownSecret);
      }),
    ),
  );

  it.effect("conceals foreign start-order references and allows only the shared dependency", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send, cookie: admin, project } = yield* seeded(org);
        const other = yield* elsewhere(send, admin);
        const third = yield* send("/v1/orgs", {
          method: "POST",
          cookie: admin,
          json: { name: "third", budget: ADMIN.budget },
        }).pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));
        yield* inviteBob(send, admin, Access.orgScope(org), Access.OWNER_ROLE_ID);
        const cookie = yield* signIn(send, "bob");
        let count = 0;
        const create = (after: string) =>
          send(`/v1/projects/${project.id}/units`, {
            method: "POST",
            cookie,
            json: { name: `depends-${(count += 1)}`, kind: "app", startsAfter: [after] },
          });
        const shareTo = (receivingOrgId: string) =>
          send("/v1/shares", {
            method: "POST",
            cookie: admin,
            json: { scope: Access.unitScope(other.unit.id), receivingOrgId },
          }).pipe(Effect.flatMap((sent) => as(Access.Share)(sent.json)));
        const foreign = yield* create(other.unit.id);
        const absent = `unt_${"0".repeat(26)}`;
        const missing = yield* create(absent);
        assert.strictEqual(foreign.status, 422);
        assert.strictEqual(missing.status, 422);
        const observed = yield* answerText(foreign.json);
        const expected = yield* answerText(missing.json);
        assert.strictEqual(
          observed.replaceAll(other.unit.id, "<unit>"),
          expected.replaceAll(absent, "<unit>"),
        );
        // Shared only with a third organisation: still refused identically to unshared.
        yield* shareTo(third.id);
        const elsewhereOnly = yield* create(other.unit.id);
        assert.strictEqual(elsewhereOnly.status, 422);
        const elsewhereText = yield* answerText(elsewhereOnly.json);
        assert.strictEqual(elsewhereText, observed);
        const mine = yield* shareTo(org);
        const allowed = yield* create(other.unit.id).pipe(
          Effect.flatMap((sent) => as(Catalog.UnitChange)(sent.json)),
        );
        assert.deepStrictEqual(allowed.unit.startsAfter, [other.unit.id]);
        yield* answersProblem(send(`/v1/units/${other.unit.id}`, { cookie }), 404);
        // Once revoked, refused identically again.
        const revoked = yield* send(`/v1/shares/${mine.id}`, { method: "DELETE", cookie: admin });
        assert.strictEqual(revoked.status, 204);
        const afterRevoking = yield* create(other.unit.id);
        assert.strictEqual(afterRevoking.status, 422);
        const afterRevokingText = yield* answerText(afterRevoking.json);
        assert.strictEqual(afterRevokingText, observed);
      }),
    ),
  );

  it.effect("caps JSON and refuses a deeply nested object where a scalar is required", () =>
    TestLifecycle.world(() =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const deep = `${'{"nested":'.repeat(10_000)}0${"}".repeat(10_000)}`;
        const login = (text: string) =>
          send("/v1/auth/login", {
            method: "POST",
            text,
            headers: { "content-type": "application/json" },
          });
        yield* answersProblem(login(`{"username":${deep},"password":"wrong"}`), 400);
        yield* answersProblem(
          login(`{"username":"${"x".repeat(32 * 1024 * 1024)}","password":"wrong"}`),
          413,
        );
      }),
    ),
  );

  it.effect("returns 503 for authorized operation-backed direct requests during an outage", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send, cookie, project, first } = yield* seeded(org);
        const unit = `/v1/units/${first.id}`;
        const projects = `/v1/projects/${project.id}/units`;
        const operations = yield* select`SELECT count(*) FROM operation`;
        yield* TestLifecycle.engineDown;
        yield* answersProblem(
          send(projects, {
            method: "POST",
            cookie,
            json: { name: "needs-engine", kind: "app", process: { image: "alpine:3.20" } },
          }),
          503,
        );
        yield* answersProblem(
          send(unit, {
            method: "PATCH",
            cookie,
            // Other limits than it holds: the same ones save nothing and start no operation.
            json: {
              revision: first.revision,
              limits: { ...Catalog.DEFAULT_LIMITS, cpuMillis: 500 },
            },
          }),
          503,
        );
        yield* answersProblem(send(unit, { method: "DELETE", cookie }), 503);
        for (const action of ["start", "stop", "restart", "install", "update", "reinstall"]) {
          yield* answersProblem(send(`${unit}/actions/${action}`, { method: "POST", cookie }), 503);
        }
        const after = yield* select`SELECT count(*) FROM operation`;
        assert.deepStrictEqual(after, operations);
        yield* answers(
          send(projects, { method: "POST", cookie, json: { name: "declared", kind: "app" } }),
          201,
        );
        yield* answers(
          send(unit, {
            method: "PATCH",
            cookie,
            json: { name: "saved", revision: first.revision },
          }),
          200,
        );
      }),
    ),
  );

  it.effect("binds a child port to the named unit even across sibling projects", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send, cookie: admin, project, first } = yield* seeded(org);
        const sibling = yield* send(`/v1/orgs/${org}/projects`, {
          method: "POST",
          cookie: admin,
          json: { name: "sibling" },
        }).pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
        const unit = yield* send(`/v1/projects/${sibling.id}/units`, {
          method: "POST",
          cookie: admin,
          json: { name: "sibling-unit", kind: "app" },
        }).pipe(Effect.flatMap((sent) => as(Catalog.UnitChange)(sent.json)));
        const foreign = yield* send(`/v1/units/${unit.unit.id}/ports`, {
          method: "POST",
          cookie: admin,
          json: { containerPort: 8080, protocol: "tcp" },
        }).pipe(Effect.flatMap((sent) => as(Catalog.UnitPort)(sent.json)));
        yield* inviteBob(send, admin, Access.projectScope(project.id), Access.OWNER_ROLE_ID);
        const cookie = yield* signIn(send, "bob");
        const path = `/v1/units/${first.id}/ports/${foreign.id}`;
        yield* answersProblem(
          send(path, { method: "PATCH", cookie, json: { hostPort: null } }),
          404,
        );
        yield* answersProblem(send(path, { method: "DELETE", cookie }), 404);
      }),
    ),
  );

  it.effect("binds a revision in the shared catalog to its recipe", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send, cookie: admin } = yield* asAdmin;
        const recipe = (slug: string) =>
          send("/v1/recipes", {
            method: "POST",
            cookie: admin,
            json: { slug, name: slug, yaml: recipeYaml() },
          }).pipe(Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)));
        const first = yield* recipe("paper");
        const second = yield* recipe("lobby");
        yield* inviteBob(send, admin, Access.orgScope(org));
        const cookie = yield* signIn(send, "bob");
        const revision = second.latestRevision.id;
        yield* answers(send(`/v1/recipes/${second.id}/revisions/${revision}`, { cookie }), 200);
        yield* answersProblem(
          send(`/v1/recipes/${first.id}/revisions/${revision}`, { cookie }),
          404,
        );
      }),
    ),
  );
});
