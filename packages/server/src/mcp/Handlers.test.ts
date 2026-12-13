import { Api } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import type { AiError, Tool } from "effect/ai";
import * as Arr from "effect/Array";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Handlers from "./Handlers.ts";
import { CHECK_BOUNDS, MAX_LOG_LINES, MAX_TEXT_CHARS, type Refused, tools } from "./Tools.ts";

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
  args: {},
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
const UNLIMITED = { cpuMillis: null, memoryMiB: null, diskMiB: null };
const BUILD_SETTINGS = {
  cpuMillis: 2000,
  memoryBytes: 4_294_967_296,
  diskBytes: 21_474_836_480,
  timeoutMinutes: 30,
  revision: 1,
};
const START_SETTINGS = { maxConcurrentStarts: 4, readyTimeoutSeconds: 300, revision: 2 };
const ALERT = "alr_01m83gn9e8ef7bz15dxksj99sv";
const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const VOLUME = "vol_01m83gn9e8ef7bz15dxksj99sv";
const PORT = "prt_01m83gn9e8ef7bz15dxksj99sv";
const DOMAIN = "dom_01m83gn9e8ef7bz15dxksj99sv";
const INTEGRATION = "int_01m83gn9e8ef7bz15dxksj99sv";
const BACKUP = "bak_01m83gn9e8ef7bz15dxksj99sv";
const RUN = "run_01m83gn9e8ef7bz15dxksj99sv";
const RECIPE = "rcp_01m83gn9e8ef7bz15dxksj99sv";
const REVISION = "rcv_01m83gn9e8ef7bz15dxksj99sv";
const MANAGED_FILE = "mfl_01m83gn9e8ef7bz15dxksj99sv";
const OTHER_MANAGED_FILE = "mfl_01m83gn9e8ef7bz15dxksj99sw";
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
const decodeAsked = Schema.decodeUnknownEffect(Schema.Struct({ next: Schema.String }));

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
const over = (
  routes: Readonly<Record<string, Answer>>,
  slow: Readonly<Record<string, Duration.Input>> = {},
) => {
  const sent: Array<Request> = [];
  const http = HttpClient.make(
    Effect.fnUntraced(function* (request, url) {
      const route = `${request.method} ${url.pathname}${url.search}`;
      const text = request.body._tag === "Uint8Array" ? decoder.decode(request.body.body) : "";
      const json = request.headers["content-type"] === "application/json";
      const body = text === "" ? undefined : json ? yield* decodeJson(text) : text;
      sent.push({ route, body });
      const wait = slow[route];
      if (wait !== undefined) yield* Effect.sleep(wait);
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

const decodeWaited = Schema.decodeUnknownEffect(
  Schema.Struct({
    result: Schema.Unknown,
    next: Schema.optionalKey(Schema.String),
    operation: Schema.optionalKey(Schema.Struct({ state: Schema.String })),
  }),
);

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
          waitMs: 0,
        });
        assert.deepStrictEqual(answered, [{ result: { operationId: OPERATION } }]);
      }),
    );
  });

  describe("waiting", () => {
    const READ = `GET /v1/operations/${OPERATION}`;
    const DELETE = `DELETE /v1/units/${UNIT}`;
    const operation = (state: string): Answer => [
      200,
      {
        cursor: "boot1:7",
        operation: {
          id: OPERATION,
          kind: "unit.delete",
          actor: "system",
          state,
          scope: "node",
          error: state === "failed" ? "boom" : null,
          problem: null,
          steps: [],
          outputCursor: null,
          createdAt: AT,
          finishedAt: null,
        },
      },
    ];
    const deleting = Effect.fn("deleting")(function* (
      reads: ReadonlyArray<Answer>,
      waitMs?: number,
    ) {
      let read = 0;
      const routes: Record<string, Answer> = { [DELETE]: [202, { operationId: OPERATION }] };
      Object.defineProperty(routes, READ, {
        get: () => reads[Math.min(read++, reads.length - 1)],
      });
      const node = over(routes);
      const [answered] = yield* node.handle("alloco_unit_delete", {
        unitId: UNIT,
        ...(waitMs === undefined ? {} : { waitMs }),
      });
      const decoded = yield* decodeWaited(answered);
      return { ...decoded, sent: Arr.map(node.sent, (request) => request.route) };
    });

    it.live("answers with the operation once it ended, submitting once", () =>
      Effect.gen(function* () {
        const done = yield* deleting([operation("running"), operation("done")]);
        assert.deepStrictEqual(done.operation, { state: "done" });
        assert.isUndefined(done.next);
        assert.deepStrictEqual(done.sent, [DELETE, READ, READ]);
        const failed = yield* deleting([operation("failed")]);
        assert.deepStrictEqual(failed.operation, { state: "failed" });
        assert.include(failed.next ?? "", "failed");
      }),
    );

    it.live("answers with the running operation when waitMs runs out", () =>
      Effect.gen(function* () {
        const slow = yield* deleting([operation("running")], 300);
        assert.deepStrictEqual(slow.operation, { state: "running" });
        assert.include(slow.next ?? "", "still running");
        assert.strictEqual(slow.sent.filter((route) => route === DELETE).length, 1);
      }),
    );

    it.effect("reads nothing when asked not to wait, and keeps a change it cannot follow", () =>
      Effect.gen(function* () {
        const unasked = yield* deleting([operation("running")], 0);
        assert.deepStrictEqual(unasked.sent, [DELETE]);
        const lost = yield* deleting([[404, {}]]);
        assert.include(lost.next ?? "", "could not be read");
      }),
    );

    it("caps waitMs", () => {
      const decode = Schema.decodeUnknownExit(tools.tools.alloco_unit_delete.parametersSchema);
      assert.isTrue(Exit.isSuccess(decode({ unitId: UNIT, waitMs: 55_000 })));
      assert.isTrue(Exit.isFailure(decode({ unitId: UNIT, waitMs: 55_001 })));
    });
  });

  describe("waiting on a slow node", () => {
    const READ = `GET /v1/operations/${OPERATION}`;
    const DELETE = `DELETE /v1/units/${UNIT}`;

    it.effect("answers within waitMs even when the first read of the operation is slower", () =>
      Effect.gen(function* () {
        const node = over(
          {
            [DELETE]: [202, { operationId: OPERATION }],
            [READ]: [404, {}],
          },
          { [READ]: "30 seconds" },
        );
        const asked = yield* Effect.forkChild(
          node.handle("alloco_unit_delete", { unitId: UNIT, waitMs: 1000 }),
        );
        yield* TestClock.adjust("1 second");
        const [answered] = yield* Fiber.join(asked);
        const decoded = yield* decodeWaited(answered);
        assert.isUndefined(decoded.operation);
        assert.include(decoded.next ?? "", `Operation ${OPERATION} is still running`);
        assert.include(decoded.next ?? "", "alloco_operation_get");
        assert.deepStrictEqual(
          Arr.map(node.sent, (request) => request.route),
          [DELETE, READ],
        );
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
          waitMs: 0,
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
        // A redeploy re-resolves a registry tag and refuses a unit running a build.
        assert.deepStrictEqual(
          Arr.filter(names, (name) => name.includes("deploy") || name.includes("plan")),
          ["alloco_unit_redeploy"],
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
        const ownerLacks = yield* over({ "POST /v1/orgs": [403, forbidden([NODE_WRITE])] })
          .handle("alloco_org_create", { name: "friends", budget: UNLIMITED })
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.deepStrictEqual(ownerLacks.missing, [NODE_WRITE]);
        assert.isUndefined(ownerLacks.extendUrl);
        assert.include(ownerLacks.hint, "node:write on node");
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

    it("says which Node level each node-wide tool needs", () => {
      for (const [name, level] of [
        ["alloco_org_create", "write"],
        ["alloco_org_budget", "write"],
        ["alloco_port_ranges_set", "write"],
        ["alloco_system_builds_get", "read"],
        ["alloco_system_builds_set", "write"],
        ["alloco_node_health", "read"],
        ["alloco_domain_verification_edit", "full"],
        ["alloco_system_domains_get", "full"],
        ["alloco_system_domains_set", "full"],
        ["alloco_system_starts_get", "full"],
        ["alloco_system_starts_set", "full"],
      ] as const) {
        assert.include(tools.tools[name].description, `\`node:${level}\``, name);
      }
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
          username: null,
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
          "organisations[0].revision": 2,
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

    it.effect("lists an organisation's port ranges with the revision a change takes", () =>
      Effect.gen(function* () {
        const range = {
          id: "rng_01m83gn9e8ef7bz15dxksj99sv",
          organisationId: ORG,
          fromPort: 25565,
          toPort: 25570,
        };
        const node = over({
          [`GET /v1/orgs/${ORG}`]: [
            200,
            {
              cursor: "boot1:7",
              organisation: {
                id: ORG,
                name: "friends",
                budget: UNLIMITED,
                recipePolicy: { recipesOnly: false, allowedRecipeIds: null },
                portRanges: [range],
                revision: 5,
                createdAt: AT,
              },
            },
          ],
        });
        const answered = yield* node.handle("alloco_port_ranges_list", { orgId: ORG });
        assert.deepStrictEqual(answered, [{ ranges: [range], revision: 5 }]);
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
          calling("alloco_org_create", { name: "friends", budget: UNLIMITED }),
          calling("alloco_org_budget", {
            orgId: ORG,
            ...UNLIMITED,
            memoryMiB: 2048,
            revision: 2,
          }),
          calling("alloco_port_ranges_set", {
            orgId: ORG,
            ranges: [{ fromPort: 25565, toPort: 25570 }],
            revision: 2,
          }),
          calling("alloco_integrations_edit", {
            orgId: ORG,
            edit: {
              op: "create",
              name: "dns",
              kind: "cloudflare",
              address: "example.com",
              credential: "token",
            },
          }),
          calling("alloco_integrations_edit", {
            orgId: ORG,
            edit: { op: "update", integrationId: INTEGRATION, revision: 1, name: "zone" },
          }),
          calling("alloco_integrations_edit", {
            orgId: ORG,
            edit: { op: "delete", integrationId: INTEGRATION },
          }),
          calling("alloco_system_builds_set", BUILD_SETTINGS),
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
            ["POST /v1/orgs", { name: "friends", budget: UNLIMITED }],
            [`PUT /v1/orgs/${ORG}/budget`, { ...UNLIMITED, memoryMiB: 2048, revision: 2 }],
            [
              `PUT /v1/orgs/${ORG}/port-ranges`,
              { ranges: [{ fromPort: 25565, toPort: 25570 }], revision: 2 },
            ],
            [
              `POST /v1/orgs/${ORG}/integrations`,
              { name: "dns", kind: "cloudflare", address: "example.com", credential: "token" },
            ],
            [`PATCH /v1/orgs/${ORG}/integrations/${INTEGRATION}`, { revision: 1, name: "zone" }],
            [`DELETE /v1/orgs/${ORG}/integrations/${INTEGRATION}`, undefined],
            ["PUT /v1/system/builds", BUILD_SETTINGS],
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

  describe("domains", () => {
    const check = (found: ReadonlyArray<unknown>, error: string | null = null) => ({
      check: "address",
      status: "points_elsewhere",
      name: "play.example.com",
      expected: ["203.0.113.7"],
      found,
      resolver: {
        kind: "authoritative",
        server: "192.0.2.1",
        name: "ns1.example.com",
        zone: "example.com",
        reason: null,
      },
      error,
      omitted: 0,
    });

    const decodeChecks = Schema.Struct({
      lastCheck: Schema.Struct({
        summary: Schema.String,
        checks: Schema.Array(
          Schema.Struct({
            found: Schema.Array(Schema.Struct({ value: Schema.String })),
            error: Schema.NullOr(Schema.String),
            omitted: Schema.Int,
            resolver: Schema.NullOr(Schema.Struct({ name: Schema.NullOr(Schema.String) })),
          }),
        ),
      }),
    });
    const decodeChanged = Schema.decodeUnknownEffect(Schema.Struct({ result: decodeChecks }));
    const decodeDetail = Schema.decodeUnknownEffect(
      Schema.Struct({ domains: Schema.Array(decodeChecks) }),
    );

    const UNIT_WIRE = {
      id: UNIT,
      projectId: PROJECT,
      name: "web",
      kind: "app",
      recipeId: null,
      bridgeIp: "10.80.0.2",
      limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 },
      wantedState: "stopped",
      observedState: null,
      runtime: {
        cause: null,
        runId: null,
        startedAt: null,
        observedAt: null,
        ready: false,
        readyAt: null,
        readinessProbe: null,
      },
      setup: null,
      config: null,
      startsAfter: [],
      revision: 4,
      createdAt: AT,
    };

    const waiting = (checks: ReadonlyArray<unknown>) => ({
      id: DOMAIN,
      unitId: UNIT,
      portId: PORT,
      hostname: "play.example.com",
      kind: "http",
      acmeState: "waiting_for_dns",
      dnsIntegrationId: null,
      originLock: true,
      provisionDns: false,
      proxied: false,
      dns: null,
      routeRevision: 1,
      redirect: null,
      routes: [],
      verification: {
        name: "_alloco-verify.play.example.com",
        value: "token-1",
        verifiedAt: null,
        method: null,
        zone: null,
        by: null,
        zoneRecord: { name: "_alloco-verify.example.com", value: "zone-1" },
      },
      certificate: {
        state: "pending",
        reason: null,
        notAfter: null,
        issuer: null,
        checkedAt: null,
      },
      dnsWarning: null,
      lastCheck: {
        checkedAt: AT,
        summary: "play.example.com still points at 198.51.100.4.",
        checks,
        warnings: [{ code: "origin_lock_unproxied", source: "dns", detail: "Proxy the record." }],
      },
      createdAt: AT,
      updatedAt: AT,
    });

    it.effect("retries with the check it ran, and says what an unverified domain waits for", () =>
      Effect.gen(function* () {
        const stale = { type: "A", value: "198.51.100.4", matches: false };
        const node = over({
          [`POST /v1/units/${UNIT}/domains/${DOMAIN}/retry`]: [200, waiting([check([stale])])],
        });
        const answered = yield* node.handle("alloco_domains_edit", {
          unitId: UNIT,
          edit: { op: "retry", domainId: DOMAIN },
        });
        const { next } = yield* decodeAsked(answered[0]);
        assert.include(next, "play.example.com is not verified");
        assert.include(next, "TXT _alloco-verify.play.example.com = token-1");
        assert.include(next, "_alloco-verify.example.com = zone-1");
        assert.deepStrictEqual(answered, [{ result: waiting([check([stale])]), next }]);
      }),
    );

    it.effect("bounds the records a check reports, on a change and on a unit's read alike", () =>
      Effect.gen(function* () {
        const many = Arr.makeBy(40, (index) => ({
          type: "TXT",
          value: `${index}-${"x".repeat(1000)}`,
          matches: false,
        }));
        const wide = waiting([{ ...check(many, "e".repeat(1000)), omitted: 5 }]);
        const node = over({
          [`POST /v1/units/${UNIT}/domains/${DOMAIN}/retry`]: [200, wide],
          [`GET /v1/units/${UNIT}`]: [200, { cursor: "boot1:7", unit: UNIT_WIRE }],
          [`GET /v1/units/${UNIT}/ports`]: [200, { cursor: "boot1:7", ports: [] }],
          [`GET /v1/units/${UNIT}/domains`]: [200, { cursor: "boot1:7", domains: [wide] }],
        });
        const retried = yield* node.handle("alloco_domains_edit", {
          unitId: UNIT,
          edit: { op: "retry", domainId: DOMAIN },
        });
        const read = yield* node.handle("alloco_unit_get", { unitId: UNIT });
        const changed = yield* decodeChanged(retried[0]);
        const detail = yield* decodeDetail(read[0]);
        assert.lengthOf(detail.domains, 1);
        for (const domain of [changed.result, ...detail.domains]) {
          const [only] = domain.lastCheck.checks;
          assert.strictEqual(only?.found.length, CHECK_BOUNDS.records);
          assert.isAtMost(only?.found[0]?.value.length ?? Infinity, CHECK_BOUNDS.chars + 1);
          assert.isAtMost(only?.error?.length ?? Infinity, CHECK_BOUNDS.chars + 1);
          assert.strictEqual(
            only?.omitted,
            5 + 40 - CHECK_BOUNDS.records,
            "what the node left out, and what this tool did",
          );
        }
      }),
    );

    it.effect("hands on nothing of a DNS record that would steer the terminal it is shown on", () =>
      Effect.gen(function* () {
        const hostile = {
          ...check(
            [{ type: "TXT", value: "ok\u009b2J\u202egnp.exe\u007f", matches: false }],
            "bad\u0085\u200f",
          ),
          resolver: {
            kind: "authoritative",
            server: "198.41.0.4",
            name: "ns\u009d0;owned\u009c.example.com",
            zone: "example.com",
            reason: null,
          },
        };
        const told = {
          ...waiting([hostile]),
          lastCheck: { ...waiting([hostile]).lastCheck, summary: "Wrong value: \u202edeifirev" },
        };
        const node = over({
          [`POST /v1/units/${UNIT}/domains/${DOMAIN}/retry`]: [200, told],
        });
        const answered = yield* node.handle("alloco_domains_edit", {
          unitId: UNIT,
          edit: { op: "retry", domainId: DOMAIN },
        });
        const { result } = yield* decodeChanged(answered[0]);
        const { next } = yield* decodeAsked(answered[0]);
        const [only] = result.lastCheck.checks;
        assert.strictEqual(only?.found[0]?.value, "ok\\u{9b}2J\\u{202e}gnp.exe\\u{7f}");
        assert.strictEqual(only?.error, "bad\\u{85}\\u{200f}");
        assert.strictEqual(only?.resolver?.name, "ns\\u{9d}0;owned\\u{9c}.example.com");
        assert.strictEqual(result.lastCheck.summary, "Wrong value: \\u{202e}deifirev");
        assert.include(next, "Wrong value: \\u{202e}deifirev");
      }),
    );

    it.effect("verifies one claim, and says nothing more of one already verified", () =>
      Effect.gen(function* () {
        const verified = {
          ...waiting([]),
          acmeState: "active",
          verification: {
            ...waiting([]).verification,
            verifiedAt: AT,
            method: "manual",
            by: "token:tok_01m83gn9e8ef7bz15dxksj99sv",
          },
        };
        const node = over({
          [`POST /v1/units/${UNIT}/domains/${DOMAIN}/verify`]: [200, verified],
        });
        const answered = yield* node.handle("alloco_domains_edit", {
          unitId: UNIT,
          edit: { op: "verify", domainId: DOMAIN },
        });
        assert.deepStrictEqual(answered, [{ result: verified }]);
      }),
    );

    it.effect("reads and changes an organisation's verification, and the node's resolvers", () =>
      Effect.gen(function* () {
        const verification = {
          organisationId: ORG,
          approvedDomains: ["*.example.com", "example.com"],
          zoneRecordValue: "zone-1",
          zones: [{ zone: "example.com", verifiedAt: AT }],
          revision: 2,
          updatedAt: AT,
        };
        const settings = {
          dnsResolvers: ["1.1.1.1"],
          revision: 3,
        };
        const node = over({
          [`GET /v1/orgs/${ORG}/domain-verification`]: [200, verification],
          [`PUT /v1/orgs/${ORG}/domain-verification`]: [200, verification],
          [`DELETE /v1/orgs/${ORG}/domain-verification/zones/example.com`]: [204, undefined],
          "GET /v1/node/gateway/domains": [200, settings],
          "PUT /v1/node/gateway/domains": [200, settings],
        });
        const got = yield* node.handle("alloco_domain_verification_get", { orgId: ORG });
        assert.deepStrictEqual(got, [verification]);
        const set = yield* node.handle("alloco_domain_verification_edit", {
          orgId: ORG,
          edit: { op: "set", revision: 2, approvedDomains: ["example.com", "*.example.com"] },
        });
        assert.deepStrictEqual(set, [{ result: verification }]);
        const revoked = yield* node.handle("alloco_domain_verification_edit", {
          orgId: ORG,
          edit: { op: "revoke_zone", zone: "example.com" },
        });
        assert.deepStrictEqual(revoked, [{ result: null }]);
        const policy = yield* node.handle("alloco_system_domains_get", {});
        assert.deepStrictEqual(policy, [settings]);
        const changed = yield* node.handle("alloco_system_domains_set", {
          revision: 3,
          dnsResolvers: ["9.9.9.9"],
        });
        assert.deepStrictEqual(changed, [{ result: settings }]);
        assert.deepStrictEqual(
          node.sent.filter((request) => request.body !== undefined),
          [
            {
              route: `PUT /v1/orgs/${ORG}/domain-verification`,
              body: { revision: 2, approvedDomains: ["example.com", "*.example.com"] },
            },
            {
              route: "PUT /v1/node/gateway/domains",
              body: { revision: 3, dnsResolvers: ["9.9.9.9"] },
            },
          ],
        );
      }),
    );

    it("refuses a zone that is no hostname before sending it", () => {
      const decode = Schema.decodeUnknownExit(
        tools.tools.alloco_domain_verification_edit.parametersSchema,
      );
      const edit = (zone: string) => decode({ orgId: ORG, edit: { op: "revoke_zone", zone } });
      assert.isTrue(Exit.isSuccess(edit("example.com")));
      assert.isTrue(Exit.isFailure(edit("../org")));
    });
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

  describe("alerts, readiness and start settings", () => {
    const alert = (overrides: Readonly<Record<string, unknown>> = {}) => ({
      id: ALERT,
      kind: "crash_loop_halted",
      severity: "critical",
      scope: `unit:${UNIT}`,
      subject: `unit:${UNIT}`,
      summary: "web crashed 5 times and was halted",
      detail: { crashes: 5 },
      occurrences: 1,
      raisedAt: AT,
      lastRaisedAt: AT,
      acknowledgedAt: null,
      acknowledgedBy: null,
      resolvedAt: null,
      ...overrides,
    });
    const listing = (alerts: ReadonlyArray<unknown>, nextBefore: string | null = null) => ({
      cursor: "boot1:7",
      alerts,
      nextBefore,
    });

    it.effect("lists open alerts, a bounded page of them, unless asked for others", () =>
      Effect.gen(function* () {
        const node = over({
          "GET /v1/alerts?state=open&limit=20": [200, listing([alert()])],
          [`GET /v1/alerts?scope=unit%3A${UNIT}&state=resolved&before=${ALERT}&limit=5`]: [
            200,
            listing([]),
          ],
          "GET /v1/alerts?limit=50": [200, listing([])],
        });
        const [open] = yield* node.handle("alloco_alerts_list", {});
        assert.deepNestedInclude(open, { "alerts[0].id": ALERT, nextBefore: null });
        yield* node.handle("alloco_alerts_list", {
          scope: `unit:${UNIT}`,
          state: "resolved",
          before: ALERT,
          limit: 5,
        });
        yield* node.handle("alloco_alerts_list", { state: "all", limit: 50 });
        assert.strictEqual(node.sent.length, 3);
        const decode = Schema.decodeUnknownExit(tools.tools.alloco_alerts_list.parametersSchema);
        assert.isTrue(Exit.isFailure(decode({ limit: 51 })));
        assert.isTrue(Exit.isFailure(decode({ state: "closed" })));
        assert.isTrue(Exit.isFailure(decode({ before: "op_01m83gn9e8ef7bz15dxksj99sv" })));
      }),
    );

    it.effect("acknowledges or resolves one alert", () =>
      Effect.gen(function* () {
        const seen = alert({ acknowledgedAt: AT, acknowledgedBy: "system" });
        const node = over({
          [`POST /v1/alerts/${ALERT}/acknowledge`]: [200, seen],
          [`POST /v1/alerts/${ALERT}/resolve`]: [200, alert({ resolvedAt: AT })],
        });
        const acknowledged = yield* node.handle("alloco_alert_update", {
          alertId: ALERT,
          action: "acknowledge",
        });
        assert.deepStrictEqual(acknowledged, [{ result: seen }]);
        const [resolved] = yield* node.handle("alloco_alert_update", {
          alertId: ALERT,
          action: "resolve",
        });
        assert.deepNestedInclude(resolved, { "result.resolvedAt": AT });
        assert.deepStrictEqual(
          Arr.map(node.sent, ({ route }) => route),
          [`POST /v1/alerts/${ALERT}/acknowledge`, `POST /v1/alerts/${ALERT}/resolve`],
        );
        const missing = yield* over({})
          .handle("alloco_alert_update", { alertId: ALERT, action: "resolve" })
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.strictEqual(missing.status, 404);
        assert.include(tools.tools.alloco_alert_update.description, "Power write");
      }),
    );

    it.effect("counts the open alerts in the overview, and a floor when there are more", () =>
      Effect.gen(function* () {
        const none = { cursor: "boot1:7", operations: [], nextBefore: null };
        const answering = (alerts: Answer) =>
          over({
            "GET /v1/orgs": [200, { cursor: "boot1:7", organisations: [] }],
            "GET /v1/operations?state=needs_attention": [200, none],
            "GET /v1/operations?state=running": [200, none],
            "GET /v1/alerts?state=open&limit=200": alerts,
          });
        const [few] = yield* answering([
          200,
          listing([alert(), alert({ severity: "warning" })]),
        ]).handle("alloco_overview", {});
        assert.deepNestedInclude(few, {
          "openAlerts.count": 2,
          "openAlerts.critical": 1,
          "openAlerts.more": false,
        });
        const [many] = yield* answering([200, listing([alert()], ALERT)]).handle(
          "alloco_overview",
          {},
        );
        assert.deepNestedInclude(many, { "openAlerts.more": true });
        const [hidden] = yield* answering([
          403,
          {
            type: "https://alloco.dev/problems/forbidden",
            title: "Permission denied",
            status: 403,
            missing: [],
          },
        ]).handle("alloco_overview", {});
        assert.deepNestedInclude(hidden, { openAlerts: null });
      }),
    );

    it.effect("reads and replaces the start settings on the revision it read", () =>
      Effect.gen(function* () {
        const saved = { ...START_SETTINGS, revision: 3 };
        const node = over({
          "GET /v1/system/starts": [200, START_SETTINGS],
          "PUT /v1/system/starts": [200, saved],
        });
        const read = yield* node.handle("alloco_system_starts_get", {});
        assert.deepStrictEqual(read, [START_SETTINGS]);
        const changed = yield* node.handle("alloco_system_starts_set", {
          ...START_SETTINGS,
          maxConcurrentStarts: 8,
        });
        assert.deepStrictEqual(changed, [{ result: saved }]);
        assert.deepStrictEqual(node.sent.at(-1)?.body, {
          maxConcurrentStarts: 8,
          readyTimeoutSeconds: 300,
          revision: 2,
        });
        const decode = Schema.decodeUnknownExit(
          tools.tools.alloco_system_starts_set.parametersSchema,
        );
        assert.isTrue(Exit.isFailure(decode({ ...START_SETTINGS, maxConcurrentStarts: 65 })));
        assert.isTrue(Exit.isFailure(decode({ ...START_SETTINGS, readyTimeoutSeconds: 4 })));
      }),
    );

    it.effect("takes a unit's readiness whole, and sends it as given", () =>
      Effect.gen(function* () {
        const readiness = {
          type: "http" as const,
          port: 8080,
          path: "/health",
          timeoutSeconds: 120,
        };
        assert.isTrue(
          Exit.isSuccess(takes.edit({ unitId: UNIT, revision: 3, process: { readiness } })),
        );
        assert.isTrue(
          Exit.isSuccess(takes.edit({ unitId: UNIT, revision: 3, process: { readiness: null } })),
        );
        assert.isFalse(
          Exit.isSuccess(
            takes.edit({ unitId: UNIT, revision: 3, process: { readiness: { type: "tcp" } } }),
          ),
        );
        assert.isFalse(
          Exit.isSuccess(
            takes.unit({
              projectId: PROJECT,
              name: "web",
              kind: "app",
              process: { image: "nginx:1.29", readiness: { type: "http", port: 80, path: "x" } },
            }),
          ),
        );
        const node = over({
          [`PATCH /v1/units/${UNIT}`]: [200, { unit: { id: UNIT }, operationId: null }],
        });
        yield* Effect.flip(
          node.handle("alloco_unit_edit", { unitId: UNIT, revision: 3, process: { readiness } }),
        );
        assert.deepStrictEqual(node.sent[0]?.body, { revision: 3, process: { readiness } });
      }),
    );

    it("tells an agent what readiness is, and that the alerts follow a start", () => {
      for (const name of ["alloco_unit_create", "alloco_unit_edit"] as const) {
        const { description } = tools.tools[name];
        assert.include(description, "process.readiness");
        assert.include(description, "not merely running");
      }
      assert.include(tools.tools.alloco_unit_get.description, "readinessProbe");
      assert.include(tools.tools.alloco_unit_get.description, "Waiting for its turn");
      assert.include(tools.tools.alloco_overview.description, "alloco_alerts_list");
    });
  });

  describe("managed files", () => {
    const managedFile = (
      overrides: Readonly<Record<string, unknown>> = {},
    ): Record<string, unknown> => {
      const content =
        typeof overrides["content"] === "string"
          ? overrides["content"]
          : "rcon.password={{RCON_PASSWORD}}\n";
      const bytes =
        typeof overrides["bytes"] === "number"
          ? overrides["bytes"]
          : new TextEncoder().encode(content).length;
      return {
        id: MANAGED_FILE,
        unitId: UNIT,
        target: "/data/server.properties",
        executable: false,
        templated: true,
        content,
        bytes,
        large: bytes > 1024 * 1024,
        revision: 2,
        createdAt: AT,
        ...overrides,
      };
    };

    const summaryOf = (file: Record<string, unknown>) => {
      const { content: _content, ...summary } = file;
      return summary;
    };

    it.effect("lists managed files without content, and reads one bounded to MAX_TEXT_CHARS", () =>
      Effect.gen(function* () {
        const small = managedFile();
        const hugeContent = "x".repeat(MAX_TEXT_CHARS + 1);
        const huge = managedFile({
          id: OTHER_MANAGED_FILE,
          target: "/data/huge.conf",
          templated: false,
          content: hugeContent,
          bytes: hugeContent.length,
        });
        const node = over({
          [`GET /v1/units/${UNIT}/managed-files`]: [
            200,
            { cursor: "boot1:7", files: [small, huge] },
          ],
        });

        const [listed] = yield* node.handle("alloco_managed_files_list", { unitId: UNIT });
        assert.deepStrictEqual(listed, { files: [summaryOf(small), summaryOf(huge)] });
        const listedText = yield* encodeJson(listed);
        assert.notInclude(listedText, "RCON_PASSWORD");
        assert.notInclude(listedText, "xxxx");

        const [got] = yield* node.handle("alloco_managed_file_get", {
          unitId: UNIT,
          fileId: MANAGED_FILE,
        });
        assert.deepStrictEqual(got, small);

        const tooLarge = yield* node
          .handle("alloco_managed_file_get", { unitId: UNIT, fileId: OTHER_MANAGED_FILE })
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.strictEqual(tooLarge.status, 413);
        assert.include(String(tooLarge.problem["detail"]), String(MAX_TEXT_CHARS));

        const missing = yield* node
          .handle("alloco_managed_file_get", {
            unitId: UNIT,
            fileId: "mfl_01m83gn9e8ef7bz15dxksj99sz",
          })
          .pipe(Effect.flip, Effect.flatMap(refusal));
        assert.strictEqual(missing.status, 404);
        assert.strictEqual(missing.problem["id"], "mfl_01m83gn9e8ef7bz15dxksj99sz");
      }),
    );

    it.effect(
      "creates, updates, and deletes managed files with deliberate revisions and bounded output",
      () =>
        Effect.gen(function* () {
          const created = managedFile({ revision: 1 });
          const hugeContent = "a".repeat(MAX_TEXT_CHARS + 50);
          const updated = managedFile({
            executable: true,
            content: hugeContent,
            bytes: hugeContent.length,
            revision: 2,
          });
          const node = over({
            [`POST /v1/units/${UNIT}/managed-files`]: [201, created],
            [`PATCH /v1/units/${UNIT}/managed-files/${MANAGED_FILE}`]: [200, updated],
            [`DELETE /v1/units/${UNIT}/managed-files/${MANAGED_FILE}?revision=2`]: [204, null],
          });

          const added = yield* node.handle("alloco_managed_files_edit", {
            unitId: UNIT,
            edit: {
              op: "create",
              target: "/data/server.properties",
              content: "rcon.password={{RCON_PASSWORD}}\n",
              templated: true,
            },
          });
          assert.deepStrictEqual(added, [{ result: summaryOf(created) }]);

          const edited = yield* node.handle("alloco_managed_files_edit", {
            unitId: UNIT,
            edit: { op: "update", fileId: MANAGED_FILE, executable: true, revision: 1 },
          });
          assert.deepStrictEqual(edited, [{ result: summaryOf(updated) }]);
          const editedText = yield* encodeJson(edited);
          assert.notInclude(editedText, "aaaa");

          const noop = yield* node
            .handle("alloco_managed_files_edit", {
              unitId: UNIT,
              edit: { op: "update", fileId: MANAGED_FILE, revision: 2 },
            })
            .pipe(Effect.flip, Effect.flatMap(refusal));
          assert.strictEqual(noop.status, 400);
          assert.strictEqual(node.sent.length, 2, "a no-op update sends nothing");

          const removed = yield* node.handle("alloco_managed_files_edit", {
            unitId: UNIT,
            edit: { op: "delete", fileId: MANAGED_FILE, revision: 2 },
          });
          assert.deepStrictEqual(removed, [{ result: null }]);

          assert.deepStrictEqual(
            Arr.map(node.sent, ({ route, body }) => [route, body]),
            [
              [
                `POST /v1/units/${UNIT}/managed-files`,
                {
                  target: "/data/server.properties",
                  content: "rcon.password={{RCON_PASSWORD}}\n",
                  templated: true,
                },
              ],
              [
                `PATCH /v1/units/${UNIT}/managed-files/${MANAGED_FILE}`,
                { executable: true, revision: 1 },
              ],
              [`DELETE /v1/units/${UNIT}/managed-files/${MANAGED_FILE}?revision=2`, undefined],
            ],
          );

          const decodeEdit = Schema.decodeUnknownExit(
            tools.tools.alloco_managed_files_edit.parametersSchema,
          );
          const decodeGet = Schema.decodeUnknownExit(
            tools.tools.alloco_managed_file_get.parametersSchema,
          );
          assert.isTrue(
            Exit.isFailure(
              decodeEdit({
                unitId: UNIT,
                edit: { op: "update", fileId: MANAGED_FILE, content: "x" },
              }),
            ),
          );
          assert.isTrue(
            Exit.isFailure(
              decodeEdit({ unitId: UNIT, edit: { op: "delete", fileId: MANAGED_FILE } }),
            ),
          );
          assert.isTrue(
            Exit.isFailure(
              decodeEdit({
                unitId: UNIT,
                edit: { op: "delete", fileId: MANAGED_FILE, revision: 0 },
              }),
            ),
          );
          assert.isTrue(
            Exit.isFailure(
              decodeEdit({
                unitId: UNIT,
                edit: { op: "create", target: "", content: "x" },
              }),
            ),
          );
          assert.isTrue(Exit.isFailure(decodeGet({ unitId: UNIT, fileId: VOLUME })));
        }),
    );

    it.effect(
      "guides stale revision conflicts to re-read, and preserves target, template, and permission refusals",
      () =>
        Effect.gen(function* () {
          const configWrite = {
            kind: "level",
            category: "config",
            level: "write",
            scope: `unit:${UNIT}`,
          } as const;
          const configExtend = `${ORIGIN}/account/tokens/${TOKEN}?add=config%3Awrite%3A${UNIT}`;
          const node = over({
            [`PATCH /v1/units/${UNIT}/managed-files/${MANAGED_FILE}`]: [
              409,
              {
                type: "https://alloco.dev/problems/conflict",
                title: "Request conflicts with the current state",
                status: 409,
                code: "stale_revision",
                detail:
                  "/data/server.properties: The file changed (revision 3, requested 2). Reload and retry.",
              },
            ],
            [`DELETE /v1/units/${UNIT}/managed-files/${MANAGED_FILE}?revision=2`]: [
              409,
              {
                type: "https://alloco.dev/problems/conflict",
                title: "Request conflicts with the current state",
                status: 409,
                code: "stale_revision",
                detail:
                  "/data/server.properties: The file changed (revision 3, requested 2). Reload and retry.",
              },
            ],
            [`POST /v1/units/${UNIT}/managed-files`]: [
              409,
              {
                type: "https://alloco.dev/problems/conflict",
                title: "Request conflicts with the current state",
                status: 409,
                code: "managed_file_conflict",
                detail: "/data/server.properties: Another managed file has this target.",
              },
            ],
          });

          const staleUpdate = yield* node
            .handle("alloco_managed_files_edit", {
              unitId: UNIT,
              edit: { op: "update", fileId: MANAGED_FILE, content: "next", revision: 2 },
            })
            .pipe(Effect.flip, Effect.flatMap(refusal));
          assert.strictEqual(staleUpdate.status, 409);
          assert.include(staleUpdate.hint, "Read it again");
          assert.include(staleUpdate.hint, "review your change before retrying");

          const staleDelete = yield* node
            .handle("alloco_managed_files_edit", {
              unitId: UNIT,
              edit: { op: "delete", fileId: MANAGED_FILE, revision: 2 },
            })
            .pipe(Effect.flip, Effect.flatMap(refusal));
          assert.strictEqual(staleDelete.status, 409);
          assert.include(staleDelete.hint, "Read it again");

          const clash = yield* node
            .handle("alloco_managed_files_edit", {
              unitId: UNIT,
              edit: { op: "create", target: "/data/server.properties", content: "x" },
            })
            .pipe(Effect.flip, Effect.flatMap(refusal));
          assert.strictEqual(clash.status, 409);
          assert.notInclude(clash.hint, "changed since you read it");
          assert.strictEqual(node.sent.length, 3, "no edit is retried automatically");

          const badTemplate = yield* over({
            [`POST /v1/units/${UNIT}/managed-files`]: [
              422,
              {
                type: "https://alloco.dev/problems/validation",
                title: "Invalid request values",
                status: 422,
                code: "template_error",
                detail: "A {{ is never closed; write {{{{ for a literal {{.",
              },
            ],
          })
            .handle("alloco_managed_files_edit", {
              unitId: UNIT,
              edit: {
                op: "create",
                target: "/data/bad.conf",
                content: "a={{UNCLOSED",
                templated: true,
              },
            })
            .pipe(Effect.flip, Effect.flatMap(refusal));
          assert.strictEqual(badTemplate.status, 422);
          assert.strictEqual(badTemplate.problem["code"], "template_error");

          const denied = yield* over({
            [`POST /v1/units/${UNIT}/managed-files`]: [403, forbidden([configWrite], configExtend)],
          })
            .handle("alloco_managed_files_edit", {
              unitId: UNIT,
              edit: { op: "create", target: "/etc/motd", content: "hi" },
            })
            .pipe(Effect.flip, Effect.flatMap(refusal));
          assert.strictEqual(denied.status, 403);
          assert.deepStrictEqual(denied.missing, [configWrite]);
          assert.strictEqual(denied.extendUrl, configExtend);
          assert.include(denied.hint, "extendUrl");
        }),
    );

    it("distinguishes managed files from live volume files and avoids forbidden wording", () => {
      assert.include(tools.tools.alloco_managed_files_list.description, "alloco_files_list");
      assert.include(tools.tools.alloco_managed_file_get.description, "alloco_files_read");
      assert.include(tools.tools.alloco_managed_file_get.description, "never a rendering");
      assert.include(tools.tools.alloco_managed_files_edit.description, "alloco_files_write");
      assert.include(tools.tools.alloco_managed_files_edit.description, "{{NAME}}");
      assert.include(tools.tools.alloco_files_list.description, "alloco_managed_files_list");
      assert.include(tools.tools.alloco_files_read.description, "alloco_managed_file_get");
      assert.include(tools.tools.alloco_files_write.description, "alloco_managed_files_edit");
      assert.include(tools.tools.alloco_files_edit.description, "alloco_managed_files_edit");
      for (const name of [
        "alloco_managed_files_list",
        "alloco_managed_file_get",
        "alloco_managed_files_edit",
        "alloco_files_list",
        "alloco_files_read",
        "alloco_files_write",
        "alloco_files_edit",
      ] as const) {
        assert.isFalse(/\bapproval/iu.test(tools.tools[name].description ?? ""), name);
      }
    });
  });
});
