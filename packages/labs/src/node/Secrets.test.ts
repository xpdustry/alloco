import { Access, Api, Catalog } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import * as McpHandlers from "@alloco/mcp/McpHandlers.ts";
import { tools } from "@alloco/mcp/McpToolkit.ts";
import { envLines } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Authenticator } from "@alloco/server/access/Authenticator.ts";
import { NOWHERE, select } from "@alloco/server/access/TestAccess.ts";
import {
  answers,
  as,
  Created,
  harness,
  jsonText,
  ORIGIN,
  seed,
  seeded,
  signIn,
  watch,
} from "@alloco/server/api/TestHttp.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { CommitCoordinator } from "@alloco/server/store/Commit.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { WriteSql } from "@alloco/server/store/WriteSql.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse, HttpServerResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

/** A value no output may echo: only its explicit reveal and the container's environment hold it. */
const MARKER = "alloco-marker-secret-4f1c0a9e";

/** A version sealed under some other node's key, as a restore from elsewhere would hold. */
const FOREIGN = `scv_${NOWHERE}`;

/** The image the lifecycle world's engine holds. */
const IMAGE = "registry.example/paper@sha256:abc";

layer(TestStore.platform, { buildPerTest: true })("api secrets", (it) => {
  it.effect(
    "keeps a saved secret out of every output but its reveal and the container's environment",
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
          const live = yield* watch(sse);
          const bus = yield* EventBus;
          const subscription = yield* bus.subscribe({});
          const saved = yield* write(MARKER);
          const invalid = yield* write({ invalid: MARKER });
          const listed = yield* send(url, { cookie });
          assert.strictEqual(saved.status, 200);
          assert.strictEqual(invalid.status, 400);
          assert.strictEqual(listed.status, 200);
          const reveal = yield* send(`${url}/AUDIT/reveal`, { method: "POST", cookie });
          assert.deepStrictEqual(reveal.json, { value: MARKER });

          yield* TestLifecycle.desire(first.id);
          yield* answers(send(`${unit}/actions/start`, { method: "POST", cookie }), 200);
          yield* TestLifecycle.started(first.id);
          const bodies = yield* (yield* FakeEngineControl).created;
          const withSecret = bodies.find(({ resolved }) =>
            envLines(resolved.process).includes(`AUDIT=${MARKER}`),
          );
          if (withSecret === undefined)
            return yield* Effect.die("no container received the MARKER");
          const metadata = bodies.map(({ resolved }) => {
            const { env: _intended, ...process } = resolved.process;
            // Every other container's env as its process sees it: Redacted would print the same whatever it held.
            if (resolved !== withSecret.resolved) {
              return { ...resolved, process: { ...process, env: envLines(resolved.process) } };
            }
            return { ...resolved, process };
          });

          // A create carrying the secret, its operation journaled, and one refused to a reading agent.
          const create = (who: { readonly cookie: string } | { readonly bearer: string }) =>
            send(`/v1/projects/${project.id}/units`, {
              method: "POST",
              ...who,
              json: {
                name: `audited-${"cookie" in who ? "admin" : "agent"}`,
                kind: "app",
                process: { image: IMAGE, user: { uid: 1000, gid: 1000 } },
                variables: [{ key: "AUDIT", kind: "secret", value: MARKER }],
                start: true,
              },
            });
          const made = yield* create({ cookie });
          assert.strictEqual(made.status, 201);
          const change = yield* as(Catalog.UnitChange)(made.json);
          const operationId = yield* Effect.fromNullishOr(change.operationId);
          yield* (yield* OperationRunner).awaitOperation(operationId);
          const agent = yield* send("/v1/me/tokens", {
            method: "POST",
            cookie,
            json: {
              expiresAt: null,
              name: "agent",
              grants: [{ scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID }],
            },
          }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
          const asked = yield* create({ bearer: agent.secret });
          assert.strictEqual(asked.status, 403);
          const history = yield* send(`/v1/history?scope=unit:${first.id}`, { cookie });
          assert.strictEqual(history.status, 200);
          const historyText = yield* jsonText(history.json);
          assert.include(historyText, "secret.revealed");
          const events: Array<string> = [];
          const direct = yield* Queue.clear(subscription);
          const onUnit = direct.flatMap((signal) =>
            signal._tag === "event" && signal.event.scope === `unit:${first.id}`
              ? [signal.event.id]
              : [],
          );
          const last = `id: ${onUnit.at(-1) ?? "none"}\n`;
          while (!events.some((frame) => frame.startsWith(last))) {
            const frame = yield* live.next;
            events.push(frame);
          }
          assert.isTrue(events.some((frame) => frame.includes("history.appended")));
          assert.isNotEmpty(direct);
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
          const results = <E, R>(tool: Stream.Stream<{ readonly encodedResult: unknown }, E, R>) =>
            Stream.runCollect(tool).pipe(Effect.map(Arr.map((one) => one.encodedResult)));
          const unitTool = yield* kit.handle("alloco_unit_get", { unitId: first.id });
          const historyTool = yield* kit.handle("alloco_history_list", { unitId: first.id });
          const operationTool = yield* kit.handle("alloco_operation_get", { operationId });
          const mcp = {
            unit: yield* results(unitTool),
            history: yield* results(historyTool),
            operation: yield* results(operationTool),
          };
          assert.nestedPropertyVal(mcp.unit[0], "unit.id", first.id);
          const surfaces = {
            saved: saved.json,
            listed: listed.json,
            problem: invalid.json,
            logged: yield* logged,
            history: history.json,
            events,
            direct,
            made: made.json,
            asked: asked.json,
            operations,
            steps,
            rows,
            sealed,
            mcp,
            metadata,
          };
          for (const [surface, value] of Object.entries(surfaces)) {
            const text = yield* jsonText(value);
            assert.notInclude(text, MARKER, surface);
          }
        }),
      ),
  );

  it.effect("refuses to start a server whose secret cannot be unsealed, naming the variable", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send, cookie, first } = yield* seeded(org);
        const unit = `/v1/units/${first.id}`;
        yield* answers(
          send(`${unit}/variables`, {
            method: "POST",
            cookie,
            json: {
              edits: [
                { op: "set", kind: "secret", key: "RCON_PASSWORD", value: MARKER, revision: null },
              ],
            },
          }),
          200,
        );
        const commits = yield* CommitCoordinator;
        yield* commits.commit(
          WriteSql.use((sql) =>
            Effect.as(
              Effect.andThen(
                sql`
                  INSERT INTO secret_version (id, scope, key_name, envelope, digest, created_at)
                  SELECT ${FOREIGN}, scope, key_name, ${new Uint8Array(64)}, digest, created_at
                  FROM secret_version
                `,
                sql`UPDATE variable SET secret_version_id = ${FOREIGN} WHERE key = 'RCON_PASSWORD'`,
              ),
              { result: undefined },
            ),
          ),
        );
        yield* TestLifecycle.desire(first.id);
        yield* answers(send(`${unit}/actions/start`, { method: "POST", cookie }), 200);
        const ended = yield* TestLifecycle.unitIs(
          first.id,
          (view) => !view.starting && view.run === null && view.cause !== null,
        );
        assert.strictEqual(ended.state, "stopped", "the start fails, saying why");
        const after = yield* send(unit, { cookie }).pipe(
          Effect.flatMap((sent) => as(Catalog.UnitSnapshot)(sent.json)),
        );
        assert.strictEqual(after.unit.observedState, "stopped");
        assert.include(after.unit.runtime.cause ?? "", "RCON_PASSWORD");
        assert.include(after.unit.runtime.cause ?? "", "cannot be unsealed");
      }),
    ),
  );
});
