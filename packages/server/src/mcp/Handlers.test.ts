import { Api } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import type { AiError, Tool } from "effect/ai";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpClient, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Handlers from "./Handlers.ts";
import { MAX_LOG_LINES, MAX_TEXT_CHARS, type Refused, tools } from "./Tools.ts";

const ORIGIN = "http://127.0.0.1:4180";
const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";
const UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";
const BUILD = "bld_01m83gn9e8ef7bz15dxksj99sv";
const OPERATION = "op_01m83gn9e8ef7bz15dxksj99sv";
const TOKEN = "tok_01m83gn9e8ef7bz15dxksj99sv";
const REPOSITORY = "https://github.com/acme/app";
const SOURCE = { repository: REPOSITORY, ref: "main" };

const BUILT = {
  id: BUILD,
  projectId: PROJECT,
  repository: REPOSITORY,
  ref: "main",
  context: ".",
  dockerfile: "Dockerfile",
  integrationId: null,
  commit: "a".repeat(40),
  imageId: `sha256:${"b".repeat(64)}`,
  imageBytes: 2048,
  imageAvailable: true,
  state: "succeeded",
  error: null,
  operationId: OPERATION,
  actor: "system",
  createdAt: "2026-11-23T10:00:00.000Z",
  finishedAt: "2026-11-23T10:05:00.000Z",
};

const AT = "2026-11-23T10:00:00.000Z";
const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const VOLUME = "vol_01m83gn9e8ef7bz15dxksj99sv";
const PORT = "prt_01m83gn9e8ef7bz15dxksj99sv";
const DOMAIN = "dom_01m83gn9e8ef7bz15dxksj99sv";
const INTEGRATION = "int_01m83gn9e8ef7bz15dxksj99sv";
const BACKUP = "bak_01m83gn9e8ef7bz15dxksj99sv";
const RUN = "run_01m83gn9e8ef7bz15dxksj99sv";
const RECIPE = "rcp_01m83gn9e8ef7bz15dxksj99sv";
const REVISION = "rcv_01m83gn9e8ef7bz15dxksj99sv";
const FILE_HEADERS = { etag: '"v2"', "x-alloco-file-mode": "0644" };

const recipe = (yaml: string) => ({
  id: RECIPE,
  slug: "paper",
  name: "Paper",
  shareGroups: [],
  latestRevision: { id: REVISION, recipeId: RECIPE, number: 3, hash: "h", createdAt: AT, yaml },
  revision: 3,
  createdAt: AT,
});

const variable = (key: string, kind: "value" | "secret", value: string) => ({
  id: "var_01m83gn9e8ef7bz15dxksj99sv",
  key,
  kind,
  value,
  revision: 2,
  createdAt: AT,
});

const line = (seq: number, text: string) => ({ seq, at: AT, stream: "stdout", text });

interface Request {
  readonly route: string;
  readonly body: unknown;
}

type Answer = readonly [status: number, json: unknown];
type Tools = typeof tools.tools;
type UnitCreate = Tool.ParametersEncoded<Tools["alloco_unit_create"]>;

const decoder = new TextDecoder();
const Json = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownEffect(Json);
const encodeJson = Schema.encodeEffect(Json);

/** The problem a tool answered with; failing to call it at all is a defect here. */
const refusal = (failure: Refused | AiError.AiError) =>
  "hint" in failure ? Effect.succeed(failure) : Effect.die(failure);

/** Whether arguments reach each tool's handler: the toolkit decodes them with these schemas first. */
const takes = {
  create: Schema.decodeUnknownExit(tools.tools.alloco_build_create.parametersSchema),
  log: Schema.decodeUnknownExit(tools.tools.alloco_build_log.parametersSchema),
  unit: Schema.decodeUnknownExit(tools.tools.alloco_unit_create.parametersSchema),
  edit: Schema.decodeUnknownExit(tools.tools.alloco_unit_edit.parametersSchema),
  metrics: Schema.decodeUnknownExit(tools.tools.alloco_unit_metrics.parametersSchema),
};

/**
 * The tools over a node answering each `METHOD /path?query` from `routes`, 404 for any other,
 * and every request they sent.
 */
const over = (routes: Readonly<Record<string, Answer>>) => {
  const sent: Array<Request> = [];
  const http = HttpClient.make(
    Effect.fnUntraced(function* (request, url) {
      const route = `${request.method} ${url.pathname}${url.search}`;
      const text = request.body._tag === "Uint8Array" ? decoder.decode(request.body.body) : "";
      const json = request.headers["content-type"] === "application/json";
      const body = text === "" ? undefined : json ? yield* decodeJson(text) : text;
      sent.push({ route, body });
      const [status, answered] = routes[route] ?? [
        404,
        {
          type: "https://alloco.dev/problems/not-found",
          title: "Resource not found",
          status: 404,
          id: route,
        },
      ];
      if (status === 204)
        return HttpClientResponse.fromWeb(request, new Response(null, { status }));
      if (answered instanceof Uint8Array) {
        const headers = { "content-type": "application/octet-stream", ...FILE_HEADERS };
        return HttpClientResponse.fromWeb(request, new Response(answered, { status, headers }));
      }
      const answer = yield* encodeJson(answered);
      return HttpClientResponse.fromWeb(
        request,
        new Response(answer, { status, headers: { "content-type": "application/json" } }),
      );
    }, Effect.orDie),
  );
  const handle = Effect.fn("handle")(function* <N extends keyof Tools>(
    name: N,
    params: Tool.ParametersEncoded<Tools[N]>,
  ) {
    const api = yield* HttpApiClient.make(Api, { baseUrl: ORIGIN }).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
    );
    const kit = yield* tools.pipe(Effect.provide(Handlers.layer(api, ORIGIN)));
    const stream = yield* kit.handle(name, params);
    const results = yield* Stream.runCollect(stream);
    return Arr.map(results, (result) => result.encodedResult);
  });
  return { sent, handle };
};

/** One tool call, kept in a table and run against a node later. */
const calling = <N extends keyof Tools>(name: N, params: Tool.ParametersEncoded<Tools[N]>) => ({
  name,
  run: (node: ReturnType<typeof over>) => node.handle(name, params),
});

const forbidden = (missing: ReadonlyArray<unknown>, extendUrl?: string) => ({
  type: "https://alloco.dev/problems/forbidden",
  title: "Permission denied",
  status: 403,
  missing,
  ...(extendUrl === undefined ? {} : { extendUrl }),
});
const POWER_WRITE = {
  kind: "level",
  category: "power",
  level: "write",
  scope: `unit:${UNIT}`,
} as const;
const NODE_READ = { kind: "level", category: "node", level: "read", scope: "node" } as const;
const NODE_WRITE = { kind: "level", category: "node", level: "write", scope: "node" } as const;
const EXTEND_URL = `${ORIGIN}/account/tokens/${TOKEN}?add=power%3Awrite%3A${UNIT}`;

describe("mcp/Handlers", () => {
  describe("files", () => {
    it.effect("answers an extract with the operation that runs it", () =>
      Effect.gen(function* () {
        const node = over({
          [`POST /v1/units/${UNIT}/files/extract`]: [202, { operationId: OPERATION }],
        });
        const answered = yield* node.handle("alloco_files_edit", {
          unitId: UNIT,
          edit: { op: "extract", archive: "/data/world.zip", into: "/data", replace: false },
        });
        assert.deepStrictEqual(answered, [{ result: { operationId: OPERATION } }]);
      }),
    );
  });

  describe("builds", () => {
    const created = (answer: Answer) =>
      over({
        [`POST /v1/projects/${PROJECT}/builds`]: answer,
      });

    it.effect("starts a build and answers the build it runs", () =>
      Effect.gen(function* () {
        const node = created([202, { operationId: OPERATION, buildId: BUILD }]);
        const answered = yield* node.handle("alloco_build_create", {
          projectId: PROJECT,
          repository: REPOSITORY,
          ref: "v1.2",
          dockerfile: "Dockerfile.prod",
        });
        assert.deepStrictEqual(answered, [{ result: { operationId: OPERATION, buildId: BUILD } }]);
        assert.deepStrictEqual(node.sent[0], {
          route: `POST /v1/projects/${PROJECT}/builds`,
          body: { repository: REPOSITORY, ref: "v1.2", dockerfile: "Dockerfile.prod" },
        });
      }),
    );

    it.effect("refuses a busy node as its problem, and a bad source before sending it", () =>
      Effect.gen(function* () {
        const node = created([
          409,
          {
            type: "https://alloco.dev/problems/conflict",
            title: "Conflicts with the current state.",
            status: 409,
            code: "build_busy",
            detail: "Another build is running on this node. Try again once it finishes.",
          },
        ]);
        const busy = yield* node
          .handle("alloco_build_create", { projectId: PROJECT, ...SOURCE })
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.strictEqual(busy.status, 409);
        assert.deepInclude(busy.problem, { code: "build_busy" });

        assert.isTrue(Exit.isSuccess(takes.create({ projectId: PROJECT, ...SOURCE })));
        const refused = [
          { projectId: PROJECT, repository: "http://github.com/acme/app", ref: "main" },
          { projectId: PROJECT, repository: "https://token@github.com/acme/app", ref: "main" },
          { projectId: PROJECT, ...SOURCE, context: "../up" },
          { projectId: PROJECT, ...SOURCE, dockerfile: "/etc/passwd" },
          { projectId: PROJECT, repository: REPOSITORY },
          SOURCE,
        ];
        assert.deepStrictEqual(
          Arr.map(refused, (params) => Exit.isSuccess(takes.create(params))),
          Arr.map(refused, () => false),
        );
      }),
    );

    it.effect("reads a build and its log on from a seq", () =>
      Effect.gen(function* () {
        const log = {
          entries: [{ seq: 4, text: "Successfully built" }],
          next: 4,
          done: true,
          epoch: "journal",
          reset: false,
        };
        const node = over({
          [`GET /v1/builds/${BUILD}`]: [200, { cursor: "boot1:7", build: BUILT }],
          [`GET /v1/builds/${BUILD}/log?after=3`]: [200, log],
        });
        const read = yield* node.handle("alloco_build_get", { buildId: BUILD });
        assert.deepStrictEqual(read, [BUILT]);
        const page = yield* node.handle("alloco_build_log", { buildId: BUILD, after: 3 });
        assert.deepStrictEqual(page, [log]);
        const hidden = yield* node
          .handle("alloco_build_log", { buildId: BUILD })
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.strictEqual(hidden.status, 404);
        assert.include(hidden.hint, "alloco_overview");
        assert.isFalse(Exit.isSuccess(takes.log({ buildId: BUILD, after: -1 })));
      }),
    );

    it.effect("deploys a build only through a unit naming its buildId", () =>
      Effect.gen(function* () {
        const names = Object.keys(tools.tools);
        assert.includeMembers(names, [
          "alloco_build_create",
          "alloco_build_get",
          "alloco_build_log",
          "alloco_unit_create",
          "alloco_unit_edit",
        ]);
        assert.deepStrictEqual(
          Arr.filter(names, (name) => name.includes("deploy") || name.includes("plan")),
          [],
        );
        const node = over({});
        const process = { buildId: BUILD, user: { uid: 1000, gid: 1000 } };
        const unit: UnitCreate = { projectId: PROJECT, name: "web", kind: "app", process };
        yield* Effect.flip(node.handle("alloco_unit_create", unit));
        assert.deepStrictEqual(node.sent, [
          {
            route: `POST /v1/projects/${PROJECT}/units`,
            body: { name: "web", kind: "app", process },
          },
        ]);
        const both = { ...process, image: "registry.example/app:1" };
        assert.isFalse(Exit.isSuccess(takes.unit({ ...unit, process: both })));
        assert.isTrue(Exit.isSuccess(takes.unit(unit)));
        assert.isTrue(Exit.isSuccess(takes.edit({ unitId: UNIT, revision: 3, process })));
        assert.isFalse(Exit.isSuccess(takes.edit({ unitId: UNIT, revision: 3, process: both })));
        // A value goes out as the agent wrote it: `$${{` stays escaped, `${{` alone is refused.
        const literal = { key: "MOTD", kind: "value", value: "$${{a.B}}" } as const;
        const escaping = over({});
        yield* Effect.flip(
          escaping.handle("alloco_unit_create", { ...unit, variables: [literal] }),
        );
        assert.deepStrictEqual(
          Arr.map(escaping.sent, (request) => request.body),
          [{ name: "web", kind: "app", process, variables: [literal] }],
        );
        const reserved = { ...literal, value: "${{a.B}}" };
        assert.isFalse(Exit.isSuccess(takes.unit({ ...unit, variables: [reserved] })));
        // Every edit names what it read: a rename too.
        assert.isFalse(Exit.isSuccess(takes.edit({ unitId: UNIT, name: "web" })));
      }),
    );

    it.effect("tells an agent whose edit is stale to read again, not to resend it", () =>
      Effect.gen(function* () {
        const node = over({
          [`PATCH /v1/units/${UNIT}`]: [
            409,
            {
              type: "https://alloco.dev/problems/conflict",
              title: "Request conflicts with the current state",
              status: 409,
              code: "stale_revision",
              detail: "The server changed (revision 4, requested 3). Reload and retry.",
            },
          ],
        });
        const stale = yield* node
          .handle("alloco_unit_edit", { unitId: UNIT, revision: 3, name: "web" })
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.strictEqual(stale.status, 409);
        assert.include(stale.hint, "Read it again");
        assert.include(stale.hint, "review your change before retrying");
        assert.strictEqual(node.sent.length, 1, "the tool does not retry");
      }),
    );
  });

  describe("node status", () => {
    const STATUS = {
      cursor: "boot1:7",
      status: {
        engineUp: true,
        gatewayUp: true,
        degraded: false,
        headroom: { cpuMillis: 3200, memoryMiB: 8192, diskMiB: null },
        checkedAt: AT,
        observedAt: AT,
      },
    };

    it.effect("answers the redacted status as the node gave it", () =>
      Effect.gen(function* () {
        const node = over({ "GET /v1/node/status": [200, STATUS] });
        const answered = yield* node.handle("alloco_node_status", {});
        assert.deepStrictEqual(answered, [STATUS]);
        assert.deepStrictEqual(
          Arr.map(node.sent, (request) => request.route),
          ["GET /v1/node/status"],
        );
      }),
    );

    it.effect("tells a caller refused the full report that the status stays readable", () =>
      Effect.gen(function* () {
        const node = over({ "GET /v1/node/health": [403, forbidden([NODE_READ], EXTEND_URL)] });
        const refused = yield* node
          .handle("alloco_node_health", {})
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.strictEqual(refused.status, 403);
        assert.strictEqual(refused.extendUrl, EXTEND_URL);
        assert.include(refused.hint, "alloco_node_status");
      }),
    );

    it.effect("keeps other refusals of the report as they were", () =>
      Effect.gen(function* () {
        const node = over({});
        const refused = yield* node
          .handle("alloco_node_health", {})
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.strictEqual(refused.status, 404);
        assert.notInclude(refused.hint, "alloco_node_status");
      }),
    );
  });

  describe("permissions", () => {
    it.effect("tells an agent what is missing and the link its token's owner opens", () =>
      Effect.gen(function* () {
        const node = over({
          [`POST /v1/units/${UNIT}/actions/restart`]: [403, forbidden([POWER_WRITE], EXTEND_URL)],
        });
        const refused = yield* node
          .handle("alloco_unit_power", { unitId: UNIT, action: "restart" })
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.strictEqual(refused.status, 403);
        assert.deepStrictEqual(refused.missing, [POWER_WRITE]);
        assert.strictEqual(refused.extendUrl, EXTEND_URL);
        assert.include(refused.hint, `power:write on unit:${UNIT}`);
        assert.include(refused.hint, "token's owner");
        assert.include(refused.hint, "Retrying before they have is pointless");
        assert.notProperty(refused.problem, "missing");
        assert.notProperty(refused.problem, "extendUrl");
        assert.strictEqual(node.sent.length, 1, "the tool does not retry");
      }),
    );

    it.effect("says no link can help when there is none to hand on", () =>
      Effect.gen(function* () {
        const ownerLacks = yield* over({ "GET /v1/node/health": [403, forbidden([NODE_READ])] })
          .handle("alloco_node_health", {})
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.deepStrictEqual(ownerLacks.missing, [NODE_READ]);
        assert.isUndefined(ownerLacks.extendUrl);
        assert.include(ownerLacks.hint, "node:read on node");
        assert.include(ownerLacks.hint, "no link can help");
        const personOnly = yield* over({
          [`POST /v1/orgs/${ORG}/projects`]: [403, forbidden([{ kind: "person" }])],
        })
          .handle("alloco_project_create", { orgId: ORG, name: "survival" })
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.include(personOnly.hint, "Only a person signed in");
        assert.include(personOnly.hint, "no link can help");
      }),
    );

    it.effect("answers each check with allow or deny, its missing rights and link", () =>
      Effect.gen(function* () {
        const checks = [
          { action: "power.restart", targets: { unit: UNIT } },
          { action: "org.create", targets: {} },
        ] as const;
        const decisions = [
          { status: "allow", reason: null, missing: [], extendUrl: null },
          {
            status: "deny",
            reason: "The token does not hold Node write on the node.",
            missing: [NODE_WRITE],
            extendUrl: EXTEND_URL,
          },
        ];
        const node = over({ "POST /v1/checks": [200, { cursor: "boot1:7", decisions }] });
        const answered = yield* node.handle("alloco_capabilities_check", { checks });
        assert.deepStrictEqual(answered, [{ cursor: "boot1:7", decisions }]);
        assert.deepStrictEqual(node.sent, [{ route: "POST /v1/checks", body: { checks } }]);
        assert.notInclude(tools.tools.alloco_capabilities_check.description, "`ask`");
      }),
    );

    it("says which Node level the full health report needs", () => {
      assert.include(tools.tools.alloco_node_health.description, "`node:read`");
    });
  });

  describe("token extension links", () => {
    const ME = (tokenId: string | null) => ({
      cursor: "boot1:7",
      person: {
        id: "per_01m83gn9e8ef7bz15dxksj99sv",
        username: "phinner",
        disabled: false,
        createdAt: AT,
      },
      sessionId: tokenId === null ? "ses_01m83gn9e8ef7bz15dxksj99sv" : null,
      tokenId,
      node: {
        console: "none",
        power: "none",
        data: "none",
        config: "none",
        network: "none",
        access: "none",
        node: "none",
      },
    });
    const decodeLink = Schema.decodeUnknownEffect(
      Schema.Struct({ url: Schema.String, next: Schema.String }),
    );

    it.effect("links the calling token by default, with each grant and the reason cleaned", () =>
      Effect.gen(function* () {
        const node = over({ "GET /v1/me": [200, ME(TOKEN)] });
        const [answered] = yield* node.handle("alloco_token_extend_url", {
          add: [`console:write:${UNIT}`, "node:read", `power:read:${UNIT}`, `power:write:${UNIT}`],
          reason: "  Restart\nthe\u202e server  ",
        });
        const { url, next } = yield* decodeLink(answered);
        const link = new URL(url);
        assert.strictEqual(link.origin, ORIGIN);
        assert.strictEqual(link.pathname, `/account/tokens/${TOKEN}`);
        assert.deepStrictEqual(link.searchParams.getAll("add"), [
          `console:write:${UNIT}`,
          "node:read",
          `power:write:${UNIT}`,
        ]);
        assert.strictEqual(link.searchParams.get("reason"), "Restart the server");
        assert.include(next, "token's owner");
        assert.deepStrictEqual(
          Arr.map(node.sent, (request) => request.route),
          ["GET /v1/me"],
        );
      }),
    );

    it.effect("links a named token without asking who calls, and leaves out an empty reason", () =>
      Effect.gen(function* () {
        const node = over({});
        const [answered] = yield* node.handle("alloco_token_extend_url", {
          add: [`data:full:${PROJECT}`],
          reason: " \n ",
          tokenId: TOKEN,
        });
        const { url } = yield* decodeLink(answered);
        assert.strictEqual(url, `${ORIGIN}/account/tokens/${TOKEN}?add=data%3Afull%3A${PROJECT}`);
        assert.deepStrictEqual(node.sent, []);
      }),
    );

    it.effect("refuses a grant it cannot read, naming it, before asking the node", () =>
      Effect.gen(function* () {
        for (const bad of ["console:admin", `node:read:${UNIT}`, "power:write:srv_1", "data"]) {
          const node = over({ "GET /v1/me": [200, ME(TOKEN)] });
          const refused = yield* node
            .handle("alloco_token_extend_url", { add: ["console:read", bad] })
            .pipe(Effect.flip, Effect.flatMap(refusal));
          assert.strictEqual(refused.status, 400, bad);
          assert.include(refused.title, bad);
          assert.deepStrictEqual(node.sent, [], bad);
        }
        const decode = Schema.decodeUnknownExit(
          tools.tools.alloco_token_extend_url.parametersSchema,
        );
        assert.isTrue(Exit.isFailure(decode({ add: [] })));
      }),
    );

    it.effect("asks for a tokenId when it serves on a person's session", () =>
      Effect.gen(function* () {
        const refused = yield* over({ "GET /v1/me": [200, ME(null)] })
          .handle("alloco_token_extend_url", { add: ["console:read"] })
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.strictEqual(refused.status, 400);
        assert.include(refused.title, "person's session");
        const problem = yield* encodeJson(refused.problem);
        assert.include(problem, "tokenId");
      }),
    );
  });

  describe("boundaries", () => {
    it.effect("never returns a secret value, whatever the node answers", () =>
      Effect.gen(function* () {
        const leaked = [variable("MOTD", "value", "hi"), variable("RCON", "secret", "hunter2")];
        const node = over({
          [`GET /v1/units/${UNIT}/variables`]: [200, { cursor: "boot1:7", variables: leaked }],
          [`POST /v1/projects/${PROJECT}/variables`]: [200, leaked],
        });
        const [listed] = yield* node.handle("alloco_variables_list", { unitId: UNIT });
        const [edited] = yield* node.handle("alloco_variables_edit", {
          projectId: PROJECT,
          edits: [{ op: "set", key: "MOTD", kind: "value", value: "hi", revision: 2 }],
        });
        const answered = yield* encodeJson([listed, edited]);
        assert.notInclude(answered, "hunter2");
        assert.include(answered, '"value":"hi"');
        assert.deepStrictEqual(
          Arr.map(node.sent, (request) => request.route),
          [`GET /v1/units/${UNIT}/variables`, `POST /v1/projects/${PROJECT}/variables`],
        );
        for (const scope of [{}, { unitId: UNIT, projectId: PROJECT }]) {
          const unscoped = yield* node
            .handle("alloco_variables_list", scope)
            .pipe(Effect.flip, Effect.flatMap(refusal));
          assert.strictEqual(unscoped.status, 400);
        }
        assert.strictEqual(node.sent.length, 2, "an unscoped call sends nothing");
      }),
    );

    it.effect("tells an agent refused by a recipe policy what it may run instead", () =>
      Effect.gen(function* () {
        const node = over({
          [`POST /v1/projects/${PROJECT}/units`]: [
            403,
            {
              type: "https://alloco.dev/problems/forbidden",
              title: "Permission denied",
              status: 403,
              detail: "This organisation only runs recipes.",
              missing: [],
            },
          ],
          [`PATCH /v1/units/${UNIT}`]: [
            409,
            {
              type: "https://alloco.dev/problems/conflict",
              title: "Request conflicts with the current state",
              status: 409,
              code: "recipe_not_allowed",
              detail:
                "This organisation does not run this recipe. Ask someone holding Node write to allow it.",
            },
          ],
        });
        const custom = yield* node
          .handle("alloco_unit_create", {
            projectId: PROJECT,
            name: "web",
            kind: "app",
            process: { image: "nginx:1" },
          })
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.include(custom.hint, "only runs recipe servers");
        assert.include(custom.hint, "alloco_recipes_list");
        const unallowed = yield* node
          .handle("alloco_unit_edit", { unitId: UNIT, revision: 3, recipeRevisionId: REVISION })
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.include(unallowed.hint, "alloco_recipes_list");
        assert.include(unallowed.hint, "Node write");
      }),
    );

    it.effect("answers an unreadable reply with a short detail, and a huge file not at all", () =>
      Effect.gen(function* () {
        const node = over({
          [`GET /v1/units/${UNIT}/variables`]: [
            200,
            { cursor: "boot1:7", junk: "x".repeat(20_000) },
          ],
          [`GET /v1/units/${UNIT}/files/content?path=%2Fdata%2Fworld.dat`]: [
            200,
            new Uint8Array(MAX_TEXT_CHARS + 1),
          ],
          [`GET /v1/units/${UNIT}/files/content?path=%2Fdata%2Fmotd.txt`]: [
            200,
            new TextEncoder().encode("hello"),
          ],
          [`PUT /v1/units/${UNIT}/files/content?path=%2Fdata%2Fmotd.txt`]: [
            200,
            { version: '"v3"' },
          ],
        });
        const unreadable = yield* node
          .handle("alloco_variables_list", { unitId: UNIT })
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.strictEqual(unreadable.status, 502);
        const detail = yield* encodeJson(unreadable.problem);
        assert.isAtMost(detail.length, 600);

        const huge = yield* node
          .handle("alloco_files_read", { unitId: UNIT, path: "/data/world.dat" })
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.strictEqual(huge.status, 413);
        const [read] = yield* node.handle("alloco_files_read", {
          unitId: UNIT,
          path: "/data/motd.txt",
        });
        assert.deepStrictEqual(read, {
          path: "/data/motd.txt",
          mode: "0644",
          version: '"v2"',
          encoding: "utf8",
          content: "hello",
        });
        const [written] = yield* node.handle("alloco_files_write", {
          unitId: UNIT,
          path: "/data/motd.txt",
          version: '"v2"',
          content: "bye",
        });
        assert.deepStrictEqual(written, {
          result: { path: "/data/motd.txt", bytes: 3, version: '"v3"' },
        });
      }),
    );
  });

  describe("bootstrapping", () => {
    it.effect("lists recipes without their YAML and reads one revision's, cut to size", () =>
      Effect.gen(function* () {
        const long = "a".repeat(MAX_TEXT_CHARS + 10);
        const node = over({
          "GET /v1/recipes": [200, { cursor: "boot1:7", recipes: [recipe("steps: []")] }],
          [`GET /v1/recipes/${RECIPE}`]: [200, { cursor: "boot1:7", recipe: recipe("steps: []") }],
          [`GET /v1/recipes/${RECIPE}/revisions/${REVISION}`]: [
            200,
            { cursor: "boot1:7", revision: { ...recipe(long).latestRevision } },
          ],
        });
        const [listed] = yield* node.handle("alloco_recipes_list", {});
        const summaries = yield* encodeJson(listed);
        assert.notInclude(summaries, "steps");
        assert.nestedPropertyVal(listed, "recipes[0].latestRevision.id", REVISION);
        const [latest] = yield* node.handle("alloco_recipe_get", { recipeId: RECIPE });
        assert.nestedPropertyVal(latest, "revision.yaml", "steps: []");
        assert.nestedPropertyVal(latest, "truncated", false);
        const [older] = yield* node.handle("alloco_recipe_get", {
          recipeId: RECIPE,
          revisionId: REVISION,
        });
        assert.nestedPropertyVal(older, "truncated", true);
        assert.nestedPropertyVal(older, "revision.yaml", long.slice(0, MAX_TEXT_CHARS));
      }),
    );

    it.effect("shows each organisation's recipe policy and Cloudflare zones", () =>
      Effect.gen(function* () {
        const policy = { recipesOnly: true, allowedRecipeIds: [RECIPE] };
        const integration = (id: string, kind: string, address: string) => ({
          id,
          organisationId: ORG,
          name: kind,
          kind,
          address,
          accessKeyId: null,
          hasCredential: true,
          revision: 1,
          createdAt: AT,
          updatedAt: AT,
        });
        const none = { cursor: "boot1:7", operations: [], nextBefore: null };
        const node = over({
          "GET /v1/orgs": [
            200,
            {
              cursor: "boot1:7",
              organisations: [
                {
                  id: ORG,
                  name: "friends",
                  budget: { cpuMillis: null, memoryMiB: null, diskMiB: null },
                  recipePolicy: policy,
                  portRanges: [],
                  revision: 2,
                  createdAt: AT,
                },
              ],
            },
          ],
          [`GET /v1/orgs/${ORG}/projects`]: [200, { cursor: "boot1:7", projects: [] }],
          [`GET /v1/orgs/${ORG}/integrations`]: [
            200,
            {
              cursor: "boot1:7",
              integrations: [
                integration(INTEGRATION, "cloudflare", "example.com"),
                integration("int_01m83gn9e8ef7bz15dxksj99sw", "git", "https://github.com/acme"),
              ],
            },
          ],
          "GET /v1/operations?state=needs_attention": [200, none],
          "GET /v1/operations?state=running": [200, none],
        });
        const [answered] = yield* node.handle("alloco_overview", {});
        assert.deepNestedInclude(answered, {
          "organisations[0].recipePolicy": policy,
          "organisations[0].dnsIntegrations": [
            { id: INTEGRATION, name: "cloudflare", zone: "example.com" },
          ],
        });
      }),
    );

    it.effect("fails when a read errors, and leaves out only what the caller may not read", () =>
      Effect.gen(function* () {
        const orgs = {
          cursor: "boot1:7",
          organisations: [
            {
              id: ORG,
              name: "friends",
              budget: { cpuMillis: null, memoryMiB: null, diskMiB: null },
              recipePolicy: { recipesOnly: false, allowedRecipeIds: null },
              portRanges: [],
              revision: 2,
              createdAt: AT,
            },
          ],
        };
        const none = { cursor: "boot1:7", operations: [], nextBefore: null };
        const answering = (integrations: Answer) =>
          over({
            "GET /v1/orgs": [200, orgs],
            [`GET /v1/orgs/${ORG}/projects`]: [200, { cursor: "boot1:7", projects: [] }],
            [`GET /v1/orgs/${ORG}/integrations`]: integrations,
            "GET /v1/operations?state=needs_attention": [200, none],
            "GET /v1/operations?state=running": [200, none],
          });
        const denied = answering([
          403,
          {
            type: "https://alloco.dev/problems/forbidden",
            title: "Permission denied",
            status: 403,
            missing: [],
          },
        ]);
        const [answered] = yield* denied.handle("alloco_overview", {});
        assert.deepNestedInclude(answered, { "organisations[0].dnsIntegrations": null });
        const broken = answering([
          503,
          {
            type: "https://alloco.dev/problems/unavailable",
            title: "Service unavailable",
            status: 503,
          },
        ]);
        const failed = yield* broken
          .handle("alloco_overview", {})
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.isAtLeast(failed.status, 500);
      }),
    );

    it.effect("sends each edit's op as its own endpoint and body", () =>
      Effect.gen(function* () {
        const node = over({});
        const edits = [
          calling("alloco_project_create", { orgId: ORG, name: "survival" }),
          calling("alloco_volume_edit", {
            edit: { op: "create", projectId: PROJECT, name: "world", capBytes: 1024 },
          }),
          calling("alloco_volume_edit", {
            edit: { op: "cap", volumeId: VOLUME, capBytes: 2048, revision: 4 },
          }),
          calling("alloco_volume_edit", {
            edit: { op: "delete", volumeId: VOLUME, deleteBackups: true },
          }),
          calling("alloco_ports_edit", {
            unitId: UNIT,
            edit: { op: "add", containerPort: 25565, protocol: "tcp" },
          }),
          calling("alloco_ports_edit", {
            unitId: UNIT,
            edit: { op: "update", portId: PORT, hostPort: null },
          }),
          calling("alloco_domains_edit", {
            unitId: UNIT,
            edit: { op: "claim", portId: PORT, hostname: "play.example.com" },
          }),
          calling("alloco_domains_edit", {
            unitId: UNIT,
            edit: { op: "release", domainId: DOMAIN },
          }),
          calling("alloco_domains_edit", {
            unitId: UNIT,
            edit: {
              op: "update",
              domainId: DOMAIN,
              dnsIntegrationId: INTEGRATION,
              provisionDns: true,
              proxied: true,
            },
          }),
          calling("alloco_domains_edit", {
            unitId: UNIT,
            edit: {
              op: "claim",
              portId: PORT,
              hostname: "mc.example.com",
              dnsIntegrationId: INTEGRATION,
            },
          }),
          calling("alloco_files_edit", {
            unitId: UNIT,
            edit: { op: "rename", from: "/data/a", to: "/data/b" },
          }),
          calling("alloco_files_edit", {
            unitId: UNIT,
            edit: {
              op: "compress",
              source: "/data/world",
              archive: "/data/world.tar.gz",
              replace: false,
            },
          }),
          calling("alloco_backup_delete", { backupId: BACKUP }),
          calling("alloco_build_cancel", { buildId: BUILD }),
        ];
        for (const edit of edits) yield* Effect.flip(edit.run(node));
        assert.deepStrictEqual(
          Arr.map(node.sent, ({ route, body }) => [route, body]),
          [
            [`POST /v1/orgs/${ORG}/projects`, { name: "survival" }],
            [`POST /v1/projects/${PROJECT}/volumes`, { name: "world", capBytes: 1024 }],
            [`PATCH /v1/volumes/${VOLUME}/cap`, { capBytes: 2048, revision: 4 }],
            [`DELETE /v1/volumes/${VOLUME}?deleteBackups=true`, undefined],
            [`POST /v1/units/${UNIT}/ports`, { containerPort: 25565, protocol: "tcp" }],
            [`PATCH /v1/units/${UNIT}/ports/${PORT}`, { hostPort: null }],
            [`POST /v1/units/${UNIT}/domains`, { portId: PORT, hostname: "play.example.com" }],
            [`DELETE /v1/units/${UNIT}/domains/${DOMAIN}`, undefined],
            [
              `PATCH /v1/units/${UNIT}/domains/${DOMAIN}`,
              { dnsIntegrationId: INTEGRATION, provisionDns: true, proxied: true },
            ],
            [
              `POST /v1/units/${UNIT}/domains`,
              { portId: PORT, hostname: "mc.example.com", dnsIntegrationId: INTEGRATION },
            ],
            [`POST /v1/units/${UNIT}/files/rename`, { from: "/data/a", to: "/data/b" }],
            [
              `POST /v1/units/${UNIT}/files/compress`,
              { source: "/data/world", archive: "/data/world.tar.gz", replace: false },
            ],
            [`DELETE /v1/backups/${BACKUP}`, undefined],
            [`POST /v1/builds/${BUILD}/cancel`, undefined],
          ],
        );
        const removed = over({ [`DELETE /v1/units/${UNIT}/ports/${PORT}`]: [204, null] });
        const answered = yield* removed.handle("alloco_ports_edit", {
          unitId: UNIT,
          edit: { op: "remove", portId: PORT },
        });
        assert.deepStrictEqual(answered, [{ result: null }]);
        const direct = {
          id: DOMAIN,
          unitId: UNIT,
          portId: PORT,
          hostname: "mc.example.com",
          kind: "direct",
          dnsIntegrationId: INTEGRATION,
          dns: { state: "conflict", detail: "Delete the A record you created, then retry." },
          createdAt: AT,
          updatedAt: AT,
        };
        const named = over({ [`POST /v1/units/${UNIT}/domains`]: [201, direct] });
        const added = yield* named.handle("alloco_domains_edit", {
          unitId: UNIT,
          edit: {
            op: "claim",
            portId: PORT,
            hostname: "mc.example.com",
            dnsIntegrationId: INTEGRATION,
          },
        });
        assert.deepStrictEqual(added, [{ result: direct }]);
      }),
    );
  });

  describe("observability", () => {
    it.effect("bounds run logs, build logs, metrics and builds to one context-sized answer", () =>
      Effect.gen(function* () {
        const wide = "w".repeat(50_000);
        const since = new URLSearchParams({ since: AT }).toString();
        const sample = {
          runId: RUN,
          sampledAt: AT,
          intervalMs: 5000,
          cpuCores: 0.5,
          memoryBytes: 1,
          rxBytesTotal: 1,
          txBytesTotal: 1,
          readBytesTotal: 1,
          writtenBytesTotal: 1,
        };
        const node = over({
          [`GET /v1/units/${UNIT}/runs?limit=5`]: [
            200,
            { cursor: "boot1:7", runs: [], nextBefore: null },
          ],
          [`GET /v1/units/${UNIT}/runs/${RUN}/logs?limit=200`]: [
            200,
            {
              lines: Arr.map([1, 2, 3, 4], (seq) => line(seq, wide)),
              truncated: false,
              available: true,
            },
          ],
          [`GET /v1/builds/${BUILD}/log`]: [
            200,
            {
              entries: Arr.makeBy(MAX_LOG_LINES + 100, (seq) => ({ seq: seq + 1, text: "step" })),
              next: MAX_LOG_LINES + 100,
              done: true,
              epoch: "journal",
              reset: false,
            },
          ],
          [`GET /v1/units/${UNIT}/metrics?${since}`]: [
            200,
            {
              cursor: "boot1:7",
              metrics: { unitId: UNIT, samples: Arr.makeBy(100, () => sample), rollups: [] },
            },
          ],
          [`GET /v1/projects/${PROJECT}/builds`]: [
            200,
            { cursor: "boot1:7", builds: [BUILT, BUILT, BUILT] },
          ],
        });
        yield* node.handle("alloco_unit_runs", { unitId: UNIT, limit: 5 });

        const [logs] = yield* node.handle("alloco_run_logs", { unitId: UNIT, runId: RUN });
        assert.deepNestedInclude(logs, { "lines[0].seq": 3, "lines[1].seq": 4, truncated: true });
        assert.nestedPropertyVal(logs, "lines.length", 2);

        const [built] = yield* node.handle("alloco_build_log", { buildId: BUILD });
        assert.deepInclude(built, { next: MAX_LOG_LINES, done: false });

        const [metrics] = yield* node.handle("alloco_unit_metrics", {
          unitId: UNIT,
          since: AT,
          points: 10,
        });
        assert.deepNestedInclude(metrics, { "omitted.samples": 90, "omitted.rollups": 0 });
        yield* Effect.flip(node.handle("alloco_unit_metrics", { unitId: UNIT }));
        const hourAgo = new URLSearchParams({ since: "1969-12-31T23:00:00.000Z" }).toString();
        assert.include(node.sent.at(-1)?.route, hourAgo, "the window defaults to the last hour");

        const [builds] = yield* node.handle("alloco_builds_list", { projectId: PROJECT, limit: 2 });
        assert.deepInclude(builds, { more: true });
        assert.nestedPropertyVal(builds, "builds.length", 2);
        assert.isFalse(Exit.isSuccess(takes.metrics({ unitId: UNIT, points: 10_000 })));
      }),
    );
  });
});
