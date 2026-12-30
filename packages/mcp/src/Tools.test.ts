import { type MissingRights, Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Formatter from "effect/Formatter";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { MAX_ANSWER } from "./Endpoints.ts";
import * as McpServer from "./McpServer.ts";
import { Refused } from "./Refused.ts";
import { tools } from "./Tools.ts";

const id = (prefix: Ids.Prefix) => `${prefix}_01m83gn9e8ef7bz15dxksj99sv`;
const UNIT = id("unt");
const ORG = id("org");
const OPERATION = id("op");
const TOKEN = id("tok");

const Json = Schema.fromJsonString(Schema.Unknown);
const readJson = Schema.decodeEffect(Json);
const writeJson = Schema.encodeEffect(Json);
const decoder = new TextDecoder();
const isRefusal = Schema.is(Refused);

type Answer = readonly [status: number, body: unknown, headers?: Readonly<Record<string, string>>];

/** The tools over a node that answers each `METHOD /path?query` from `routes`, and what they sent. */
const over = (
  routes: Readonly<Record<string, Answer | "lost">>,
  caller: MissingRights.Caller = "token",
) => {
  const sent: Array<readonly [route: string, body?: unknown]> = [];
  const http = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const route = `${request.method} ${url.pathname.slice("/api".length)}${url.search}`;
      const text = request.body._tag === "Uint8Array" ? decoder.decode(request.body.body) : "";
      sent.push(text === "" ? [route] : [route, yield* Effect.orDie(readJson(text))]);
      const answer = routes[route] ?? [404, { title: "Resource not found", status: 404 }];
      if (answer === "lost") {
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, cause: "cut" }),
        });
      }
      const [status, body, headers = {}] = answer;
      const written = body === null ? null : yield* Effect.orDie(writeJson(body));
      return HttpClientResponse.fromWeb(
        request,
        new Response(written, {
          status,
          headers: { "content-type": "application/json", ...headers },
        }),
      );
    }),
  ).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl("http://node")));
  const handle = Effect.fnUntraced(
    function* (name: string, args: Schema.Json) {
      const kit = yield* tools;
      const stream = yield* kit.handle(name, args, undefined, { onExcessProperty: "error" });
      const results = yield* Stream.runCollect(stream);
      return results[0]?.encodedResult;
    },
    Effect.provide(McpServer.layer(http, Effect.succeed("http://node:4180"), caller)),
  );
  const refused = (name: string, args: Schema.Json) =>
    handle(name, args).pipe(
      Effect.matchEffect({
        onSuccess: (answer) => Effect.die(answer),
        onFailure: (failure) =>
          isRefusal(failure) ? Effect.succeed(failure) : Effect.die(failure),
      }),
    );
  return { sent, handle, refused };
};

const operation = (state: string) => ({
  cursor: "a:1",
  operation: {
    id: OPERATION,
    kind: "unit.delete",
    scope: `unit:${UNIT}`,
    actor: "system",
    state,
    steps: [],
    outputCursor: null,
    problem: null,
    error: null,
    createdAt: "2026-11-23T10:00:00.000Z",
    finishedAt: null,
  },
});

describe("mcp/Tools", () => {
  it.effect("refuses a second target instead of choosing one", () =>
    Effect.gen(function* () {
      const node = over({});
      const both = { unitId: UNIT, projectId: id("prj") };
      const refusal = yield* node.refused("alloco_variables_list", both);
      assert.strictEqual(refusal.title, "Pass unitId, or projectId.");
      assert.lengthOf(node.sent, 0);
    }),
  );

  it.effect.each<readonly [string, Schema.Json, readonly [route: string, body?: unknown]]>([
    ["alloco_org_get", { orgId: ORG }, [`GET /orgs/${ORG}`]],
    ["alloco_roles_list", { orgId: ORG }, [`GET /orgs/${ORG}/roles`]],
    ["alloco_roles_list", {}, ["GET /node/roles"]],
    [
      "alloco_console_output",
      { unitId: UNIT, before: 9, limit: 5 },
      [`GET /units/${UNIT}/console/output?before=9&limit=5`],
    ],
    ["alloco_alerts_list", { limit: 3 }, ["GET /alerts?state=open&limit=3"]],
    ["alloco_unit_power", { unitId: UNIT, action: "stop" }, [`POST /units/${UNIT}/actions/stop`]],
    [
      "alloco_ports_edit",
      { unitId: UNIT, edit: { op: "update", portId: id("prt"), hostPort: null } },
      [`PATCH /units/${UNIT}/ports/${id("prt")}`, { hostPort: null }],
    ],
    [
      "alloco_ports_edit",
      { unitId: UNIT, edit: { op: "remove", portId: id("prt") } },
      [`DELETE /units/${UNIT}/ports/${id("prt")}`],
    ],
    [
      "alloco_volume_edit",
      { edit: { op: "delete", volumeId: id("vol"), deleteBackups: true } },
      [`DELETE /volumes/${id("vol")}?deleteBackups=true`],
    ],
    [
      "alloco_variables_edit",
      { projectId: id("prj"), edits: [{ op: "remove", key: "A", revision: 1 }] },
      [
        `POST /projects/${id("prj")}/variables`,
        { edits: [{ op: "remove", key: "A", revision: 1 }] },
      ],
    ],
    [
      "alloco_unit_exec",
      { unitId: UNIT, cmd: ["ls"], timeoutMs: 5000 },
      [`POST /units/${UNIT}/exec`, { cmd: ["ls"], timeoutMs: 5000, maxOutputBytes: 65_536 }],
    ],
    ["alloco_unit_deploy", { unitId: UNIT, waitMs: 0 }, [`POST /units/${UNIT}/actions/deploy`, {}]],
  ])("%s sends %j where its endpoint takes it", ([name, args, expected]) =>
    Effect.gen(function* () {
      const { sent, handle } = over({ [expected[0]]: [200, {}] });
      yield* handle(name, args);
      assert.deepStrictEqual(sent, [expected]);
    }),
  );

  it.effect("refuses arguments its endpoint does not take, without repeating them", () =>
    Effect.gen(function* () {
      const { sent, handle } = over({});
      for (const args of [
        { unitId: UNIT, command: "say hi", secret: "hunter2" },
        { unitId: "nope", command: "say hi" },
        { unitId: UNIT },
      ]) {
        const exit = yield* Effect.exit(handle("alloco_console_send", args));
        assert.isTrue(Exit.isFailure(exit));
        assert.notInclude(Formatter.format(exit), "hunter2");
      }
      assert.deepStrictEqual(sent, []);
    }),
  );

  describe("waiting", () => {
    const deleted = `DELETE /units/${UNIT}`;
    const read = `GET /operations/${OPERATION}`;
    const accepted: Answer = [202, { operationId: OPERATION }];

    it.effect.each([
      ["done", undefined],
      ["failed", "failed: see"],
      ["needs_attention", "alloco operation recover"],
    ] as const)("answers with the operation once it is %s", ([state, next]) =>
      Effect.gen(function* () {
        const { sent, handle } = over({ [deleted]: accepted, [read]: [200, operation(state)] });
        const answer = yield* handle("alloco_unit_delete", { unitId: UNIT });
        assert.nestedPropertyVal(answer, "operation.state", state);
        const text = yield* writeJson(answer);
        assert.isTrue(next === undefined ? !text.includes('"next"') : text.includes(next));
        assert.strictEqual(sent.length, 2);
      }),
    );

    it.effect("names the operation to follow when waitMs runs out, and sends the change once", () =>
      Effect.gen(function* () {
        const { sent, handle } = over({ [deleted]: accepted, [read]: [200, operation("running")] });
        const waiting = yield* Effect.forkChild(
          handle("alloco_unit_delete", { unitId: UNIT, waitMs: 5000 }),
        );
        yield* TestClock.adjust("5 seconds");
        const answer = yield* Fiber.join(waiting);
        assert.nestedPropertyVal(answer, "result.operationId", OPERATION);
        assert.nestedPropertyVal(answer, "operation.state", "running");
        assert.nestedInclude(answer, { "operation.id": OPERATION });
        assert.strictEqual(sent.filter(([route]) => route === deleted).length, 1);
      }),
    );
  });

  describe("refusals", () => {
    const route = `POST /units/${UNIT}/actions/start`;
    const start = { unitId: UNIT, action: "start" };
    const missing = [{ kind: "permission", permission: "power.control", scope: `unit:${UNIT}` }];
    const problem = { title: "Permission denied", status: 403, detail: "No.", missing };

    it.effect("name what is missing, and hand on a link the owner can open", () =>
      Effect.gen(function* () {
        const extendUrl = `/account/tokens/${TOKEN}?add=power.control`;
        const refusal = yield* over({ [route]: [403, { ...problem, extendUrl }] }).refused(
          "alloco_unit_power",
          start,
        );
        assert.deepStrictEqual<unknown>(refusal.missing, missing);
        assert.strictEqual(refusal.extendUrl, `http://node:4180${extendUrl}`);
        assert.include(refusal.hint, "Send the token's owner `extendUrl`");
      }),
    );

    it.effect("say who can help when no link would", () =>
      Effect.gen(function* () {
        const node = { [route]: [403, problem] as const };
        const [token, person] = yield* Effect.all(
          [
            over(node).refused("alloco_unit_power", start),
            over(node, "person").refused("alloco_unit_power", start),
          ],
          { concurrency: 1 },
        );
        assert.notProperty(token, "extendUrl");
        assert.notStrictEqual(token.hint, person.hint);
      }),
    );

    it.effect("tell a stale edit to read again, and a lost answer not to send again", () =>
      Effect.gen(function* () {
        const stale = [409, { title: "Conflict", status: 409, code: "stale_revision" }] as const;
        const node = over({ [route]: "lost", [`POST /units/${UNIT}/actions/stop`]: stale });
        const lost = yield* node.refused("alloco_unit_power", start);
        assert.deepInclude(lost, { status: 504, outcome: "unknown" });
        const refusal = yield* node.refused("alloco_unit_power", { ...start, action: "stop" });
        assert.include(refusal.hint, "Read it again");
      }),
    );
  });

  describe("answers", () => {
    it.effect("carry process output as plain text", () =>
      Effect.gen(function* () {
        const page = { lines: [{ seq: 1, text: "\u001B[31mred\u001B[0m" }] };
        const { handle } = over({ [`GET /units/${UNIT}/console/output`]: [200, page] });
        const answer = yield* handle("alloco_console_output", { unitId: UNIT });
        assert.deepStrictEqual(answer, { lines: [{ seq: 1, text: "red" }] });
      }),
    );

    it.effect("ask for less rather than cut a list that is too large", () =>
      Effect.gen(function* () {
        const entries = Array.from({ length: 20 }, () => "x".repeat(MAX_ANSWER / 10));
        const { refused } = over({ "GET /history?limit=20&scope=node": [200, { entries }] });
        const refusal = yield* refused("alloco_history_list", { scope: "node" });
        assert.strictEqual(refusal.status, 413);
        assert.include(refusal.hint, "limit");
      }),
    );

    it.effect("leave the YAML of recipes to the tool that reads one", () =>
      Effect.gen(function* () {
        const recipe = { id: id("rcp"), latestRevision: { id: id("rcv"), yaml: "a: 1" } };
        const { handle } = over({
          "GET /recipes": [200, { recipes: [recipe] }],
          [`GET /recipes/${recipe.id}`]: [200, { recipe }],
        });
        const listed = yield* handle("alloco_recipes_list", {});
        assert.deepStrictEqual(listed, {
          recipes: [{ ...recipe, latestRevision: { id: id("rcv") } }],
        });
        const read = yield* handle("alloco_recipe_get", { recipeId: recipe.id });
        assert.deepStrictEqual(read, { recipe });
      }),
    );

    it.effect(
      "name what the caller may not read of a server, but fail when the server is gone",
      () =>
        Effect.gen(function* () {
          const unit = { id: UNIT };
          const { handle } = over({
            [`GET /units/${UNIT}`]: [200, { unit }],
            [`GET /units/${UNIT}/ports`]: [200, { ports: [] }],
            [`GET /units/${UNIT}/domains`]: [403, { title: "Permission denied", status: 403 }],
          });
          const answer = yield* handle("alloco_unit_get", { unitId: UNIT });
          assert.deepStrictEqual(answer, { unit, ports: [], unreadable: ["gateway.listDomains"] });
          const gone = yield* over({}).refused("alloco_unit_get", { unitId: UNIT });
          assert.strictEqual(gone.status, 404);
        }),
    );
  });

  it.effect(
    "links the calling token to the grants it asks for, and refuses one it cannot read",
    () =>
      Effect.gen(function* () {
        const { sent, handle, refused } = over({});
        const answer = yield* handle("alloco_token_extend_url", {
          add: [`power.control:${UNIT}`, "node.read"],
          reason: "restart\nit",
          tokenId: TOKEN,
        });
        assert.deepStrictEqual(answer, {
          url: `http://node:4180/account/tokens/${TOKEN}?add=power.control%3A${UNIT}&add=node.read&reason=restart+it`,
        });
        const refusal = yield* refused("alloco_token_extend_url", {
          add: ["power:all"],
          tokenId: TOKEN,
        });
        assert.strictEqual(refusal.status, 400);
        assert.deepStrictEqual(sent, []);
      }),
  );
});
