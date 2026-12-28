import { Access, Api, type MissingRights, TokenExtension } from "@alloco/contract";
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

import * as Handlers from "./McpHandlers.ts";
import {
  BUILD_PAGE,
  CHECK_BOUNDS,
  MAX_LOG_LINES,
  MAX_TEXT_CHARS,
  type Refused,
  tools,
} from "./McpToolkit.ts";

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
  builtIn: false,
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
  caller: MissingRights.Caller = "token",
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
    const kit = yield* tools.pipe(Effect.provide(Handlers.layer(api, ORIGIN, caller)));
    const stream = yield* kit.handle(name, params);
    const results = yield* Stream.runCollect(stream);
    return Arr.map(results, (result) => result.encodedResult);
  });
  const refused = <N extends keyof Tools>(name: N, params: Tool.ParametersEncoded<Tools[N]>) =>
    handle(name, params).pipe(Effect.flip, Effect.flatMap(refusal));
  return { sent, handle, refused };
};

const textOf = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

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
const POWER_CONTROL = {
  kind: "permission",
  permission: "power.control",
  scope: `unit:${UNIT}`,
} as const;
const NODE_READ = { kind: "permission", permission: "node.read", scope: "node" } as const;
const NODE_ORGS = { kind: "permission", permission: "node.orgs", scope: "node" } as const;
const EXTEND_URL = `${ORIGIN}/account/tokens/${TOKEN}?add=power.control%3A${UNIT}`;

/** A running server whose saved variables wait for a restart. */
const PAPER_WAITING = {
  id: UNIT,
  projectId: PROJECT,
  name: "paper",
  kind: "game",
  recipeId: null,
  bridgeIp: "10.80.0.2",
  limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 },
  wantedState: "running",
  observedState: "running",
  runtime: {
    cause: null,
    runId: null,
    startedAt: null,
    observedAt: null,
    ready: true,
    readyAt: null,
    readyLate: false,
    readinessProbe: null,
    deployId: null,
  },
  setup: null,
  startsAfter: [],
  revision: 4,
  createdAt: "2026-12-06T12:00:00.000Z",
  config: {
    process: null,
    pinnedRecipeRevisionId: null,
    mounts: [],
    pendingRestart: true,
    pendingRestartReasons: ["variables"],
    restartNotes: [],
  },
};

describe("mcp/Handlers", () => {
  describe("access", () => {
    it.effect("lists node roles and invites only when explicitly asked for the node", () =>
      Effect.gen(function* () {
        const roles = { cursor: "boot1:7", roles: [] };
        const invites = { cursor: "boot1:8", invites: [] };
        const node = over({
          "GET /v1/node/roles": [200, roles],
          "GET /v1/node/invites": [200, invites],
        });
        const listedRoles = yield* node.handle("alloco_roles_list", { node: true });
        const listedInvites = yield* node.handle("alloco_invites_list", { node: true });
        assert.deepStrictEqual(listedRoles, [roles]);
        assert.deepStrictEqual(listedInvites, [invites]);
        for (const name of ["alloco_roles_list", "alloco_invites_list"] as const) {
          const neither = yield* node.refused(name, {});
          const both = yield* node.refused(name, { node: true, orgId: ORG });
          assert.strictEqual(neither.status, 400);
          assert.strictEqual(both.status, 400);
        }
        assert.strictEqual(node.sent.length, 2);
      }),
    );

    it.effect("resolves a missing members.manage link without retrying the invite", () =>
      Effect.gen(function* () {
        const scope = `unit:${UNIT}` as const;
        const missing = [{ kind: "permission", permission: "members.manage", scope }] as const;
        const link = `/account/tokens/${TOKEN}?add=members.manage%3A${UNIT}`;
        const node = over({ "POST /v1/invites": [403, forbidden(missing, link)] });
        const body = { scope, roleId: Access.VIEWER_ROLE_ID };
        const denied = yield* node.refused("alloco_invite_create", body);
        assert.strictEqual(denied.status, 403);
        assert.deepStrictEqual(denied.missing, missing);
        assert.strictEqual(denied.extendUrl, `${ORIGIN}${link}`);
        assert.deepStrictEqual(node.sent, [{ route: "POST /v1/invites", body }]);
      }),
    );
  });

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
    const operation = (state: string, machine?: unknown): Answer => [
      200,
      {
        cursor: "boot1:7",
        operation: {
          id: OPERATION,
          kind: "unit.delete",
          ...(machine === undefined ? {} : { machine }),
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
    it.effect("keeps the operation history visible when its worker log is forbidden", () =>
      Effect.gen(function* () {
        const machine = {
          phase: "blocked",
          next: "cleanup",
          recovery: ["abandon"],
          truncated: false,
          history: [{ phase: "blocked", event: "Blocked", at: AT }],
        };
        const node = over({
          [READ]: operation("needs_attention", machine),
          [`${READ}/log`]: [403, forbidden([NODE_READ])],
        });
        const [detail] = yield* node.handle("alloco_operation_get", { operationId: OPERATION });
        assert.nestedPropertyVal(detail, "log", null);
        assert.deepNestedPropertyVal(detail, "operation.machine", machine);
      }),
    );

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

    it.live("reads on while the node briefly stops answering, as when it restarts", () =>
      Effect.gen(function* () {
        const back = yield* deleting([operation("running"), [503, {}], operation("done")]);
        assert.deepStrictEqual(back.operation, { state: "done" });
        assert.isUndefined(back.next);
        assert.deepStrictEqual(back.sent, [DELETE, READ, READ, READ]);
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
        const busy = yield* node.refused("alloco_build_create", { projectId: PROJECT, ...SOURCE });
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
        const hidden = yield* node.refused("alloco_build_log", { buildId: BUILD });
        assert.strictEqual(hidden.status, 404);
        assert.include(hidden.hint, "alloco_overview");
        assert.isFalse(Exit.isSuccess(takes.log({ buildId: BUILD, after: -1 })));
      }),
    );

    it.effect("puts a build on a unit through its buildId or a deploy", () =>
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
          ["alloco_unit_deploy"],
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
        const stale = yield* node.refused("alloco_unit_edit", {
          unitId: UNIT,
          revision: 3,
          name: "web",
        });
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

    it.effect("hands the owner a link they can open, though the node sent it relative", () =>
      Effect.gen(function* () {
        const relative = EXTEND_URL.slice(ORIGIN.length);
        const node = over({ "GET /v1/node/health": [403, forbidden([NODE_READ], relative)] });
        const refused = yield* node.refused("alloco_node_health", {});
        assert.strictEqual(refused.extendUrl, EXTEND_URL);
      }),
    );

    it.effect("tells a caller refused the full report that the status stays readable", () =>
      Effect.gen(function* () {
        const node = over({ "GET /v1/node/health": [403, forbidden([NODE_READ], EXTEND_URL)] });
        const refused = yield* node.refused("alloco_node_health", {});
        assert.strictEqual(refused.status, 403);
        assert.strictEqual(refused.extendUrl, EXTEND_URL);
        assert.include(refused.hint, "alloco_node_status");
      }),
    );

    it.effect("keeps other refusals of the report as they were", () =>
      Effect.gen(function* () {
        const node = over({});
        const refused = yield* node.refused("alloco_node_health", {});
        assert.strictEqual(refused.status, 404);
        assert.notInclude(refused.hint, "alloco_node_status");
      }),
    );
  });

  describe("permissions", () => {
    it.effect("tells an agent what is missing and the link its token's owner opens", () =>
      Effect.gen(function* () {
        const node = over({
          [`POST /v1/units/${UNIT}/actions/restart`]: [403, forbidden([POWER_CONTROL], EXTEND_URL)],
        });
        const refused = yield* node.refused("alloco_unit_power", {
          unitId: UNIT,
          action: "restart",
        });
        assert.strictEqual(refused.status, 403);
        assert.deepStrictEqual(refused.missing, [POWER_CONTROL]);
        assert.strictEqual(refused.extendUrl, EXTEND_URL);
        assert.include(
          refused.hint,
          `Missing “Start, stop, restart and resolve alerts” on server ${UNIT}.`,
        );
        assert.include(refused.hint, "token's owner");
        assert.include(refused.hint, "Retry only after they approve it");
        assert.notProperty(refused.problem, "missing");
        assert.notProperty(refused.problem, "extendUrl");
        assert.strictEqual(node.sent.length, 1, "the tool does not retry");
      }),
    );

    it.effect(
      "says an ask too large for one link is to be split, not that the owner lacks it",
      () =>
        Effect.gen(function* () {
          const many = Arr.makeBy(TokenExtension.MAX_ADDITIONS + 1, (index) => ({
            kind: "permission",
            permission: "power.control",
            scope: `unit:unt_${String(index).padStart(26, "0")}`,
          }));
          const refused = yield* over({
            [`POST /v1/units/${UNIT}/actions/restart`]: [403, forbidden(many)],
          }).refused("alloco_unit_power", { unitId: UNIT, action: "restart" });
          assert.isUndefined(refused.extendUrl);
          assert.include(refused.hint, "more than one approval link carries");
          assert.include(refused.hint, "ask for fewer places or permissions in one call");
          assert.notInclude(refused.hint, "No approval link can add these here");
        }),
    );

    it.effect("says no link can help when there is none to hand on", () =>
      Effect.gen(function* () {
        const ownerLacks = yield* over({ "POST /v1/orgs": [403, forbidden([NODE_ORGS])] }).refused(
          "alloco_org_create",
          { name: "friends", budget: UNLIMITED },
        );
        assert.deepStrictEqual(ownerLacks.missing, [NODE_ORGS]);
        assert.isUndefined(ownerLacks.extendUrl);
        assert.include(
          ownerLacks.hint,
          "Missing “Create organisations, set budgets and ports” on the node.",
        );
        assert.include(ownerLacks.hint, "No approval link can add these here.");
        assert.include(ownerLacks.hint, "If the token's owner holds them, the owner can add them");
        assert.include(
          ownerLacks.hint,
          "ask someone who holds “Give and change access to the node” on the node to give them",
        );
        const inside = yield* over({
          [`POST /v1/units/${UNIT}/actions/restart`]: [403, forbidden([POWER_CONTROL])],
        }).refused("alloco_unit_power", { unitId: UNIT, action: "restart" });
        assert.include(
          inside.hint,
          "ask someone who holds “Invite, change and remove members” there to give them",
        );
        const personOnly = yield* over({
          [`POST /v1/orgs/${ORG}/projects`]: [403, forbidden([{ kind: "person" }])],
        }).refused("alloco_project_create", { orgId: ORG, name: "survival" });
        assert.include(personOnly.hint, "sign in");
        assert.include(personOnly.hint, "Tokens cannot perform this action");
        // Served on a person's session, there is no token and no owner to ask.
        const person = yield* over(
          { "POST /v1/orgs": [403, forbidden([NODE_ORGS])] },
          {},
          "person",
        ).refused("alloco_org_create", { name: "survival", budget: UNLIMITED });
        assert.include(person.hint, "to give them to you.");
        assert.notInclude(person.hint, "token");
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
            reason: "The token does not hold node.orgs on the node.",
            missing: [NODE_ORGS],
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

    it("says which node permission each node-wide tool needs", () => {
      for (const [name, permission] of [
        ["alloco_org_create", "node.orgs"],
        ["alloco_org_budget", "node.orgs"],
        ["alloco_port_ranges_set", "node.orgs"],
        ["alloco_system_builds_get", "node.read"],
        ["alloco_system_builds_set", "node.recipes"],
        ["alloco_node_health", "node.read"],
        ["alloco_domain_verification_edit", "node.settings"],
        ["alloco_system_domains_get", "node.settings"],
        ["alloco_system_domains_set", "node.settings"],
        ["alloco_system_starts_get", "node.settings"],
        ["alloco_system_starts_set", "node.settings"],
        ["alloco_system_settings_get", "node.settings"],
        ["alloco_system_settings_set", "node.settings"],
        ["alloco_system_restart", "node.settings"],
      ] as const) {
        assert.include(tools.tools[name].description, `\`${permission}\``, name);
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
      followsOwner: false,
      node: [],
      organisations: [],
      pins: { projects: [], files: [] },
    });
    const decodeLink = Schema.decodeUnknownEffect(
      Schema.Struct({ url: Schema.String, next: Schema.String }),
    );

    it.effect("links the calling token by default, with each grant and the reason cleaned", () =>
      Effect.gen(function* () {
        const node = over({ "GET /v1/me": [200, ME(TOKEN)] });
        const [answered] = yield* node.handle("alloco_token_extend_url", {
          add: [
            `console.send:${UNIT}`,
            "node.read",
            `power.control:${UNIT}`,
            `power.control:${UNIT}`,
          ],
          reason: "  Restart\nthe\u202e server  ",
        });
        const { url, next } = yield* decodeLink(answered);
        const link = new URL(url);
        assert.strictEqual(link.origin, ORIGIN);
        assert.strictEqual(link.pathname, `/account/tokens/${TOKEN}`);
        assert.deepStrictEqual(link.searchParams.getAll("add"), [
          `console.send:${UNIT}`,
          "node.read",
          `power.control:${UNIT}`,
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
          add: [`backups.manage:${PROJECT}`],
          reason: " \n ",
          tokenId: TOKEN,
        });
        const { url } = yield* decodeLink(answered);
        assert.strictEqual(
          url,
          `${ORIGIN}/account/tokens/${TOKEN}?add=backups.manage%3A${PROJECT}`,
        );
        assert.deepStrictEqual(node.sent, []);
      }),
    );

    it.effect("refuses a grant it cannot read, naming it, before asking the node", () =>
      Effect.gen(function* () {
        for (const bad of ["console:write", `node.read:${UNIT}`, "power.control:srv_1", "data"]) {
          const node = over({ "GET /v1/me": [200, ME(TOKEN)] });
          const refused = yield* node.refused("alloco_token_extend_url", {
            add: ["console.read", bad],
          });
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

    it.effect("counts a grant asked twice once against what a link carries, as the CLI does", () =>
      Effect.gen(function* () {
        const node = over({ "GET /v1/me": [200, ME(TOKEN)] });
        const [answered] = yield* node.handle("alloco_token_extend_url", {
          add: Arr.replicate("node.read", TokenExtension.MAX_ADDITIONS + 1),
        });
        const { url } = yield* decodeLink(answered);
        assert.deepStrictEqual(new URL(url).searchParams.getAll("add"), ["node.read"]);
        const refused = yield* over({ "GET /v1/me": [200, ME(TOKEN)] }).refused(
          "alloco_token_extend_url",
          {
            add: Arr.makeBy(
              TokenExtension.MAX_ADDITIONS + 1,
              (index) => `power.control:unt_${String(index).padStart(26, "0")}`,
            ),
          },
        );
        assert.strictEqual(refused.status, 400);
        assert.include(refused.title, `at most ${TokenExtension.MAX_ADDITIONS}`);
      }),
    );

    it.effect("asks for a tokenId when it serves on a person's session", () =>
      Effect.gen(function* () {
        const refused = yield* over({ "GET /v1/me": [200, ME(null)] }).refused(
          "alloco_token_extend_url",
          { add: ["console.read"] },
        );
        assert.strictEqual(refused.status, 400);
        assert.include(refused.title, "person's session");
        const problem = yield* encodeJson(refused.problem);
        assert.include(problem, "tokenId");
      }),
    );
  });

  it.effect("names the servers a saved change waits on, true after a delete too", () =>
    Effect.gen(function* () {
      const node = over({
        [`POST /v1/projects/${PROJECT}/variables`]: [200, []],
        [`GET /v1/projects/${PROJECT}/units`]: [200, { cursor: "boot1:7", units: [PAPER_WAITING] }],
      });
      const [deleted] = yield* node.handle("alloco_variables_edit", {
        projectId: PROJECT,
        edits: [{ op: "remove", key: "MOTD", revision: 2 }],
      });
      assert.deepNestedInclude(deleted, {
        next: `Saved. Restart to apply pending variables: ${UNIT} (paper), with alloco_unit_power, action restart.`,
      });
    }),
  );

  describe("restart: true", () => {
    const RESTART = `POST /v1/units/${UNIT}/actions/restart`;
    const READ = `GET /v1/units/${UNIT}`;
    const ready = {
      ...PAPER_WAITING,
      runtime: { ...PAPER_WAITING.runtime, runId: RUN, ready: true },
      config: { ...PAPER_WAITING.config, pendingRestart: false, pendingRestartReasons: [] },
    };
    const restarted = [
      { unitId: UNIT, name: "paper", restart: "ready", observedState: "running", cause: null },
    ];
    const EDIT = `POST /v1/units/${UNIT}/variables`;
    const edits = [{ op: "remove", key: "MOTD", revision: 2 }] as const;
    /**
     * A node whose server reads as `first` (waiting for a restart) until it restarted, then as
     * `after`; `more` adds or replaces routes, `slow` delays them.
     */
    const node = (
      more: Readonly<Record<string, Answer>>,
      options: {
        readonly first?: unknown;
        readonly after?: Answer;
        readonly slow?: Readonly<Record<string, Duration.Input>>;
      } = {},
    ) => {
      let reads = 0;
      const routes: Record<string, Answer> = {
        [RESTART]: [200, { unitId: UNIT, action: "restart", state: "running", runId: RUN }],
        ...more,
      };
      Object.defineProperty(routes, READ, {
        get: (): Answer =>
          reads++ === 0
            ? [200, { cursor: "boot1:7", unit: options.first ?? PAPER_WAITING }]
            : (options.after ?? [200, { cursor: "boot1:7", unit: ready }]),
      });
      return over(routes, options.slow);
    };
    const routesOf = (sent: ReadonlyArray<Request>) => Arr.map(sent, (request) => request.route);
    const decodeRestarted = Schema.decodeUnknownEffect(
      Schema.Struct({
        next: Schema.optionalKey(Schema.String),
        restarted: Schema.Array(
          Schema.Struct({
            restart: Schema.String,
            observedState: Schema.NullOr(Schema.String),
            extendUrl: Schema.optionalKey(Schema.String),
          }),
        ),
      }),
    );

    it.effect("restarts nothing while the edit's own operation still runs", () =>
      Effect.gen(function* () {
        const staged = node({
          [`PATCH /v1/units/${UNIT}`]: [200, { unit: PAPER_WAITING, operationId: OPERATION }],
        });
        const [unit] = yield* staged.handle("alloco_unit_edit", {
          unitId: UNIT,
          revision: 4,
          name: "paper",
          restart: true,
          waitMs: 0,
        });
        assert.notInclude(routesOf(staged.sent), RESTART);
        const { next } = yield* decodeAsked(unit);
        assert.include(next, OPERATION);
      }),
    );

    it.effect("never reports a restarted server as it was before the restart", () =>
      Effect.gen(function* () {
        const lost = node({ [EDIT]: [200, []] }, { after: [404, {}] });
        const [saved] = yield* lost.handle("alloco_variables_edit", {
          unitId: UNIT,
          edits,
          restart: true,
        });
        const answer = yield* decodeRestarted(saved);
        assert.deepStrictEqual(answer.restarted, [{ restart: "unknown", observedState: null }]);
        assert.include(answer.next, "alloco_unit_get");
      }),
    );

    it.effect("answers within waitMs in all, even while the restart call is slower", () =>
      Effect.gen(function* () {
        const slow = node({ [EDIT]: [200, []] }, { slow: { [RESTART]: "30 seconds" } });
        const asked = yield* Effect.forkChild(
          slow.handle("alloco_variables_edit", {
            unitId: UNIT,
            edits,
            restart: true,
            waitMs: 1000,
          }),
        );
        yield* TestClock.adjust("1 second");
        assert.isDefined(asked.pollUnsafe(), "answered once waitMs passed");
        const [saved] = yield* Fiber.join(asked);
        const answer = yield* decodeRestarted(saved);
        assert.deepStrictEqual(answer.restarted, [{ restart: "unknown", observedState: null }]);
        assert.include(answer.next, "alloco_unit_get");
      }),
    );

    it.effect(
      "says a refused restart leaves the edit saved, and what to retry after approval",
      () =>
        Effect.gen(function* () {
          const refused = node({
            [EDIT]: [200, []],
            [RESTART]: [403, forbidden([POWER_CONTROL], EXTEND_URL)],
          });
          const [saved] = yield* refused.handle("alloco_variables_edit", {
            unitId: UNIT,
            edits,
            restart: true,
          });
          const answer = yield* decodeRestarted(saved);
          assert.deepStrictEqual(answer.restarted, [
            { restart: "refused", observedState: null, extendUrl: EXTEND_URL },
          ]);
          assert.include(answer.next, "saved");
          assert.include(answer.next, "alloco_unit_power");
          assert.notInclude(answer.next, "alloco_variables_edit");
        }),
    );

    it.effect("never calls a restart whose answer was lost refused", () =>
      Effect.gen(function* () {
        const lost = node({ [EDIT]: [200, []], [RESTART]: [504, {}] });
        const [saved] = yield* lost.handle("alloco_variables_edit", {
          unitId: UNIT,
          edits,
          restart: true,
        });
        const answer = yield* decodeRestarted(saved);
        assert.deepStrictEqual(answer.restarted, [{ restart: "unknown", observedState: null }]);

        const build = over({ [`POST /v1/projects/${PROJECT}/builds`]: [504, {}] });
        const failure = yield* build.refused("alloco_build_create", {
          projectId: PROJECT,
          ...SOURCE,
        });
        assert.strictEqual(failure.outcome, "unknown");
        assert.notInclude(failure.hint, "retry");
      }),
    );

    it.effect("leaves a server someone is stopping stopped", () =>
      Effect.gen(function* () {
        const stopping = node(
          { [EDIT]: [200, []] },
          { first: { ...PAPER_WAITING, wantedState: "stopped", observedState: "stopping" } },
        );
        const [saved] = yield* stopping.handle("alloco_variables_edit", {
          unitId: UNIT,
          edits,
          restart: true,
        });
        assert.notInclude(routesOf(stopping.sent), RESTART);
        assert.deepNestedInclude(saved, { restarted: [] });
      }),
    );

    it.effect("restarts the servers a saved edit leaves waiting, answering how they stand", () =>
      Effect.gen(function* () {
        const variables = node({
          [`POST /v1/units/${UNIT}/variables`]: [200, []],
        });
        const [saved] = yield* variables.handle("alloco_variables_edit", {
          unitId: UNIT,
          edits: [{ op: "remove", key: "MOTD", revision: 2 }],
          restart: true,
        });
        assert.deepNestedInclude(saved, { restarted });
        assert.notProperty(saved, "next");
        assert.strictEqual(variables.sent.filter((sent) => sent.route === RESTART).length, 1);

        const edited = node({
          [`PATCH /v1/units/${UNIT}`]: [200, { unit: PAPER_WAITING, operationId: null }],
        });
        const [unit] = yield* edited.handle("alloco_unit_edit", {
          unitId: UNIT,
          revision: 4,
          name: "paper",
          restart: true,
        });
        assert.deepNestedInclude(unit, { restarted });
      }),
    );

    it.effect("restarts nothing unless asked, nor a server that does not wait for it", () =>
      Effect.gen(function* () {
        const unasked = node({ [`POST /v1/units/${UNIT}/variables`]: [200, []] });
        yield* unasked.handle("alloco_variables_edit", {
          unitId: UNIT,
          edits: [{ op: "remove", key: "MOTD", revision: 2 }],
        });
        assert.notInclude(
          Arr.map(unasked.sent, (sent) => sent.route),
          RESTART,
        );
        const settled = over({
          [`POST /v1/units/${UNIT}/variables`]: [200, []],
          [READ]: [200, { cursor: "boot1:7", unit: ready }],
        });
        const [saved] = yield* settled.handle("alloco_variables_edit", {
          unitId: UNIT,
          edits: [{ op: "remove", key: "MOTD", revision: 2 }],
          restart: true,
        });
        assert.deepNestedInclude(saved, { restarted: [] });
        assert.notInclude(
          Arr.map(settled.sent, (sent) => sent.route),
          RESTART,
        );
      }),
    );
  });

  it.effect("takes a list's place as the IDs every other tool takes, never a scope string", () =>
    Effect.gen(function* () {
      const page = { cursor: "boot1:7", operations: [], nextBefore: null };
      const history = { cursor: "boot1:7", entries: [], nextBefore: null };
      const node = over({
        [`GET /v1/operations?scope=project%3A${PROJECT}`]: [200, page],
        "GET /v1/operations?scope=node": [200, page],
        "GET /v1/operations": [200, page],
        [`GET /v1/history?scope=unit%3A${UNIT}`]: [200, history],
        [`GET /v1/history?scope=org%3A${ORG}`]: [200, history],
      });
      yield* node.handle("alloco_operations_list", { projectId: PROJECT });
      yield* node.handle("alloco_operations_list", { node: true });
      yield* node.handle("alloco_operations_list", {});
      yield* node.handle("alloco_history_list", { unitId: UNIT });
      yield* node.handle("alloco_history_list", { orgId: ORG });
      assert.deepStrictEqual(
        node.sent.map((one) => one.route),
        [
          `GET /v1/operations?scope=project%3A${PROJECT}`,
          "GET /v1/operations?scope=node",
          "GET /v1/operations",
          `GET /v1/history?scope=unit%3A${UNIT}`,
          `GET /v1/history?scope=org%3A${ORG}`,
        ],
      );
      const none = yield* node.refused("alloco_history_list", {});
      assert.include(none.title, "exactly one of `orgId`, `projectId`, `unitId` or `node`");
      const two = yield* node.refused("alloco_operations_list", { unitId: UNIT, node: true });
      assert.include(two.title, "at most one of");
      assert.strictEqual(node.sent.length, 5, "a refused place asks the node nothing");
    }),
  );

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
          [
            `GET /v1/units/${UNIT}/variables`,
            `POST /v1/projects/${PROJECT}/variables`,
            `GET /v1/projects/${PROJECT}/units`,
          ],
        );
        for (const scope of [{}, { unitId: UNIT, projectId: PROJECT }]) {
          const unscoped = yield* node.refused("alloco_variables_list", scope);
          assert.strictEqual(unscoped.status, 400);
        }
        assert.strictEqual(node.sent.length, 3, "an unscoped call sends nothing");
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
              detail: "This organisation does not run this recipe. Ask the node admin to allow it.",
            },
          ],
        });
        const custom = yield* node.refused("alloco_unit_create", {
          projectId: PROJECT,
          name: "web",
          kind: "app",
          process: { image: "nginx:1" },
        });
        assert.include(custom.hint, "only runs recipe servers");
        assert.include(custom.hint, "alloco_recipes_list");
        const unallowed = yield* node.refused("alloco_unit_edit", {
          unitId: UNIT,
          revision: 3,
          recipeRevisionId: REVISION,
        });
        assert.include(unallowed.hint, "alloco_recipes_list");
        assert.include(unallowed.hint, "`node.orgs`");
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
        const unreadable = yield* node.refused("alloco_variables_list", { unitId: UNIT });
        assert.strictEqual(unreadable.status, 502);
        const detail = yield* encodeJson(unreadable.problem);
        assert.isAtMost(detail.length, 600);

        const huge = yield* node.refused("alloco_files_read", {
          unitId: UNIT,
          path: "/data/world.dat",
        });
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
        yield* node.handle("alloco_recipes_list", { orgId: ORG }).pipe(Effect.ignore);
        assert.include(
          node.sent.map((one) => one.route),
          `GET /v1/recipes?organisationId=${ORG}`,
          "the organisation is orgId here as in every other tool",
        );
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

    const policy = { recipesOnly: true, allowedRecipeIds: [RECIPE] };
    const org = {
      id: ORG,
      name: "friends",
      budget: UNLIMITED,
      recipePolicy: policy,
      portRanges: [],
      revision: 2,
      createdAt: AT,
    };
    const none = { cursor: "boot1:7", operations: [], nextBefore: null };
    const overview = (integrations: Answer) =>
      over({
        "GET /v1/orgs": [200, { cursor: "boot1:7", organisations: [org] }],
        [`GET /v1/orgs/${ORG}/fleet`]: [
          200,
          { cursor: "boot1:7", canCreateProject: false, projects: [] },
        ],
        [`GET /v1/orgs/${ORG}/integrations`]: integrations,
        "GET /v1/operations?state=needs_attention": [200, none],
        "GET /v1/operations?state=running": [200, none],
      });

    it.effect("shows each organisation's recipe policy and Cloudflare zones", () =>
      Effect.gen(function* () {
        const integration = (id: string, kind: string, address: string) => ({
          id,
          organisationId: ORG,
          name: kind,
          kind,
          address,
          accessKeyId: null,
          username: null,
          hasCredential: true,
          discord: null,
          revision: 1,
          createdAt: AT,
          updatedAt: AT,
        });
        const node = overview([
          200,
          {
            cursor: "boot1:7",
            integrations: [
              integration(INTEGRATION, "cloudflare", "example.com"),
              integration("int_01m83gn9e8ef7bz15dxksj99sw", "git", "https://github.com/acme"),
            ],
          },
        ]);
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
        const denied = overview([403, forbidden([])]);
        const [answered] = yield* denied.handle("alloco_overview", {});
        assert.deepNestedInclude(answered, { "organisations[0].dnsIntegrations": null });
        const broken = overview([
          503,
          {
            type: "https://alloco.dev/problems/unavailable",
            title: "Service unavailable",
            status: 503,
          },
        ]);
        const failed = yield* broken.refused("alloco_overview", {});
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
              organisation: { ...org, portRanges: [range], revision: 5 },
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
        const volumes = "alloco_volume_edit";
        const ports = "alloco_ports_edit";
        const domains = "alloco_domains_edit";
        const files = "alloco_files_edit";
        const integrations = "alloco_integrations_edit";
        const org = `/v1/orgs/${ORG}`;
        const unit = `/v1/units/${UNIT}`;
        const project = { name: "survival" };
        const volume = { name: "world", capBytes: 1024 };
        const cap = { capBytes: 2048, revision: 4 };
        const port = { containerPort: 25565, protocol: "tcp" } as const;
        const claim = { portId: PORT, hostname: "play.example.com" };
        const dns = {
          dnsIntegrationId: INTEGRATION,
          provisionDns: true,
          proxied: true,
          primary: true,
        } as const;
        const rename = { from: "/data/a", to: "/data/b" };
        const compress = {
          sources: ["/data/world"],
          archive: "/data/world.tar.gz",
          replace: false,
        };
        const create = { name: "friends", budget: UNLIMITED };
        const budget = { ...UNLIMITED, memoryMiB: 2048, revision: 2 };
        const ranges = { ranges: [{ fromPort: 25565, toPort: 25570 }], revision: 2 };
        const integration = {
          name: "dns",
          kind: "cloudflare",
          address: "example.com",
          credential: "token",
        } as const;
        const update = { revision: 1, name: "zone" };

        yield* node.refused("alloco_project_create", { orgId: ORG, ...project });
        yield* node.refused(volumes, { edit: { op: "create", projectId: PROJECT, ...volume } });
        const review = { op: "accept-files", volumeId: VOLUME, revision: 4 } as const;
        yield* node.refused(volumes, { edit: review });
        yield* node.refused(volumes, { edit: { op: "cap", volumeId: VOLUME, ...cap } });
        yield* node.refused(volumes, {
          edit: { op: "delete", volumeId: VOLUME, deleteBackups: true },
        });
        yield* node.refused(ports, { unitId: UNIT, edit: { op: "add", ...port } });
        yield* node.refused(ports, {
          unitId: UNIT,
          edit: { op: "update", portId: PORT, hostPort: null },
        });
        yield* node.refused(domains, { unitId: UNIT, edit: { op: "claim", ...claim } });
        yield* node.refused(domains, { unitId: UNIT, edit: { op: "release", domainId: DOMAIN } });
        yield* node.refused(domains, {
          unitId: UNIT,
          edit: { op: "update", domainId: DOMAIN, ...dns },
        });
        yield* node.refused(files, { unitId: UNIT, edit: { op: "rename", ...rename } });
        yield* node.refused(files, { unitId: UNIT, edit: { op: "compress", ...compress } });
        yield* node.refused("alloco_backup_delete", { backupId: BACKUP });
        yield* node.refused("alloco_build_cancel", { buildId: BUILD });
        yield* node.refused("alloco_org_create", create);
        yield* node.refused("alloco_org_budget", { orgId: ORG, ...budget });
        yield* node.refused("alloco_port_ranges_set", { orgId: ORG, ...ranges });
        yield* node.refused(integrations, { orgId: ORG, edit: { op: "create", ...integration } });
        yield* node.refused(integrations, {
          orgId: ORG,
          edit: { op: "update", integrationId: INTEGRATION, ...update },
        });
        yield* node.refused(integrations, {
          orgId: ORG,
          edit: { op: "test", integrationId: INTEGRATION },
        });
        yield* node.refused(integrations, {
          orgId: ORG,
          edit: { op: "delete", integrationId: INTEGRATION },
        });
        yield* node.refused("alloco_system_builds_set", BUILD_SETTINGS);
        assert.deepStrictEqual(
          Arr.map(node.sent, ({ route, body }) => [route, body]),
          [
            [`POST ${org}/projects`, project],
            [`POST /v1/projects/${PROJECT}/volumes`, volume],
            [`GET /v1/volumes/${VOLUME}/accept-files`, undefined],
            [`PATCH /v1/volumes/${VOLUME}/cap`, cap],
            [`DELETE /v1/volumes/${VOLUME}?deleteBackups=true`, undefined],
            [`POST ${unit}/ports`, port],
            [`PATCH ${unit}/ports/${PORT}`, { hostPort: null }],
            [`POST ${unit}/domains`, claim],
            [`DELETE ${unit}/domains/${DOMAIN}`, undefined],
            [`PATCH ${unit}/domains/${DOMAIN}`, dns],
            [`POST ${unit}/files/rename`, rename],
            [`POST ${unit}/files/compress`, compress],
            [`DELETE /v1/backups/${BACKUP}`, undefined],
            [`POST /v1/builds/${BUILD}/cancel`, undefined],
            ["POST /v1/orgs", create],
            [`PUT ${org}/budget`, budget],
            [`PUT ${org}/port-ranges`, ranges],
            [`POST ${org}/integrations`, integration],
            [`PATCH ${org}/integrations/${INTEGRATION}`, update],
            [`POST ${org}/integrations/${INTEGRATION}/test`, undefined],
            [`DELETE ${org}/integrations/${INTEGRATION}`, undefined],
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
          primary: true,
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
        assert.deepStrictEqual(named.sent, [
          {
            route: `POST ${unit}/domains`,
            body: { portId: PORT, hostname: "mc.example.com", dnsIntegrationId: INTEGRATION },
          },
        ]);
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
        readyLate: false,
        readinessProbe: null,
        deployId: null,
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
      primary: true,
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
    it.effect("hands agents process output as plain text unless asked for it raw", () =>
      Effect.gen(function* () {
        const coloured =
          "\u001b[1m\u001b[90m[05:11:34] \u001b[0m\u001b[94m[I]\u001b[0m Server started";
        const node = over({
          [`GET /v1/units/${UNIT}/console/output`]: [
            200,
            { lines: [line(1, coloured)], oldestSeq: 1, latestSeq: 1, truncated: false },
          ],
          [`GET /v1/units/${UNIT}/runs/${RUN}/logs?limit=200`]: [
            200,
            { lines: [line(1, coloured)], truncated: false, available: true },
          ],
          [`GET /v1/builds/${BUILD}/log`]: [
            200,
            {
              entries: [{ seq: 1, text: coloured }],
              next: 1,
              done: true,
              epoch: "e",
              reset: false,
            },
          ],
        });
        const [output] = yield* node.handle("alloco_console_output", { unitId: UNIT });
        const [run] = yield* node.handle("alloco_run_logs", { unitId: UNIT, runId: RUN });
        const [build] = yield* node.handle("alloco_build_log", { buildId: BUILD });
        assert.nestedPropertyVal(output, "lines[0].text", "[05:11:34] [I] Server started");
        assert.nestedPropertyVal(run, "lines[0].text", "[05:11:34] [I] Server started");
        assert.nestedPropertyVal(build, "entries[0].text", "[05:11:34] [I] Server started");
        const [raw] = yield* node.handle("alloco_console_output", { unitId: UNIT, raw: true });
        assert.nestedPropertyVal(raw, "lines[0].text", coloured);
        assert.notInclude(node.sent.at(-1)?.route, "raw", "`raw` stays in the tool");
      }),
    );

    it.effect("reads the latest run that kept output when no run is named", () =>
      Effect.gen(function* () {
        const NEWER = "run_01m83gn9e8ef7bz15dxksj99sw";
        const run = (id: string, hasLogs: boolean) => ({
          id,
          startedAt: AT,
          exitedAt: null,
          exitCode: null,
          cause: null,
          hasLogs,
        });
        const node = over({
          [`GET /v1/units/${UNIT}/runs`]: [
            200,
            { cursor: "boot1:7", runs: [run(NEWER, false), run(RUN, true)], nextBefore: null },
          ],
          [`GET /v1/units/${UNIT}/runs/${RUN}/logs?limit=200`]: [
            200,
            { lines: [line(1, "crashed")], truncated: false, available: true },
          ],
        });
        const [logs] = yield* node.handle("alloco_run_logs", { unitId: UNIT });
        assert.deepNestedInclude(logs, { runId: RUN, "lines[0].text": "crashed" });
        const never = over({
          [`GET /v1/units/${UNIT}/runs`]: [200, { cursor: "boot1:7", runs: [], nextBefore: null }],
        });
        const [none] = yield* never.handle("alloco_run_logs", { unitId: UNIT });
        assert.deepInclude(none, { runId: null, lines: [] });
      }),
    );

    it.effect(
      "stops looking at the first run whose output aged out, and says nothing recent has any",
      () =>
        Effect.gen(function* () {
          const runs = Arr.map(["s1", "s2", "s3"], (suffix) => ({
            id: `run_01m83gn9e8ef7bz15dxksj99${suffix}`,
            startedAt: AT,
            exitedAt: AT,
            exitCode: 1,
            cause: "crash",
            hasLogs: true,
          }));
          const aged: Answer = [200, { lines: [], truncated: false, available: false }];
          const node = over({
            [`GET /v1/units/${UNIT}/runs`]: [200, { cursor: "boot1:7", runs, nextBefore: null }],
            ...Object.fromEntries(
              Arr.map(runs, (run) => [`GET /v1/units/${UNIT}/runs/${run.id}/logs?limit=200`, aged]),
            ),
          });
          const [logs] = yield* node.handle("alloco_run_logs", { unitId: UNIT });
          assert.strictEqual(
            node.sent.filter((sent) => sent.route.endsWith("limit=200")).length,
            1,
          );
          assert.deepNestedInclude(logs, {
            runId: runs[0]?.id,
            lines: [],
            note: "No recent run has retained console output. Showing the newest run with a log marker (empty).",
          });
        }),
    );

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
          [`GET /v1/projects/${PROJECT}/builds?limit=${BUILD_PAGE}`]: [
            200,
            { cursor: "boot1:7", builds: [BUILT], nextBefore: BUILD },
          ],
          [`GET /v1/projects/${PROJECT}/builds?limit=${BUILD_PAGE}&deployable=true`]: [
            200,
            { cursor: "boot1:7", builds: [BUILT], nextBefore: null },
          ],
          [`GET /v1/projects/${PROJECT}/builds?before=${BUILD}&limit=2`]: [
            200,
            { cursor: "boot1:7", builds: [BUILT, BUILT], nextBefore: null },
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

        const [newest] = yield* node.handle("alloco_builds_list", { projectId: PROJECT });
        assert.deepInclude(newest, { nextBefore: BUILD });
        const [usable] = yield* node.handle("alloco_builds_list", {
          projectId: PROJECT,
          deployable: true,
        });
        assert.deepInclude(usable, { nextBefore: null });
        const [any] = yield* node.handle("alloco_builds_list", {
          projectId: PROJECT,
          deployable: false,
        });
        assert.deepInclude(any, { nextBefore: BUILD }, "`false` filters nothing and is not sent");
        const [builds] = yield* node.handle("alloco_builds_list", {
          projectId: PROJECT,
          before: BUILD,
          limit: 2,
        });
        assert.deepInclude(builds, { nextBefore: null });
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

    it.effect("includes organisation notifications only when requested", () =>
      Effect.gen(function* () {
        const inbox = { cursor: "boot1:7", alerts: [], operations: [], unseen: 0 };
        const operation = { id: OPERATION, kind: "restore", scope: `unit:${UNIT}`, createdAt: AT };
        const node = over({
          "GET /v1/notifications": [200, inbox],
          [`GET /v1/notifications?orgId=${ORG}`]: [
            200,
            { ...inbox, operations: [operation], unseen: 1 },
          ],
        });
        const [own] = yield* node.handle("alloco_notifications_get", {});
        const [org] = yield* node.handle("alloco_notifications_get", { orgId: ORG });
        assert.deepNestedInclude(own, { unseen: 0 });
        assert.deepNestedInclude(org, { "operations[0].id": OPERATION, unseen: 1 });
      }),
    );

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
          unitId: UNIT,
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
        const missing = yield* over({}).refused("alloco_alert_update", {
          alertId: ALERT,
          action: "resolve",
        });
        assert.strictEqual(missing.status, 404);
        assert.include(tools.tools.alloco_alert_update.description, "`power.control`");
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
        const [hidden] = yield* answering([403, forbidden([])]).handle("alloco_overview", {});
        assert.deepNestedInclude(hidden, { openAlerts: null });
      }),
    );

    it.effect("changes the node settings, pointing at the restart that applies the rest", () =>
      Effect.gen(function* () {
        const secret = "s3cr3t-collector-token";
        const SETTINGS = {
          logLevel: "info",
          keepSystemBackups: 7,
          systemBackupS3: null,
          nodeName: null,
          hostName: "host-1",
          otlpEndpoint: null,
          hasOtlpHeaders: false,
          gatewayCpuMillis: 2000,
          gatewayMemoryMib: 1024,
          pendingRestart: [],
          restart: { supported: true, unsupportedReason: null },
          host: null,
          revision: 2,
        };
        const saved = {
          ...SETTINGS,
          hasOtlpHeaders: true,
          gatewayMemoryMib: 2048,
          pendingRestart: ["otlpHeaders", "gatewayMemoryMib"],
          revision: 3,
        };
        const node = over({
          "GET /v1/system/settings": [200, SETTINGS],
          "PATCH /v1/system/settings": [200, saved],
          "POST /v1/system/restart": [202, { restartId: "r1", containerId: "c1" }],
        });
        const read = yield* node.handle("alloco_system_settings_get", {});
        assert.deepStrictEqual(read, [SETTINGS]);
        const changed = yield* node.handle("alloco_system_settings_set", {
          revision: 2,
          otlpHeaders: `Authorization=Bearer ${secret}`,
          gatewayMemoryMib: 2048,
        });
        const answer = yield* decodeWaited(changed[0]);
        assert.deepStrictEqual(answer.result, saved);
        assert.include(answer.next, "otlpHeaders, gatewayMemoryMib apply on restart");
        assert.include(answer.next, "alloco_system_restart");
        const changedText = yield* textOf(changed);
        assert.notInclude(changedText, secret);
        assert.deepStrictEqual(node.sent.at(-1)?.body, {
          revision: 2,
          otlpHeaders: `Authorization=Bearer ${secret}`,
          gatewayMemoryMib: 2048,
        });
        const decode = Schema.decodeUnknownExit(
          tools.tools.alloco_system_settings_set.parametersSchema,
        );
        assert.isTrue(Exit.isFailure(decode({ revision: 2, gatewayMemoryMib: 64 })));
        assert.isTrue(Exit.isFailure(decode({ revision: 2, logLevel: "loud" })));
        const restarted = yield* node.handle("alloco_system_restart", {});
        const restart = yield* decodeWaited(restarted[0]);
        assert.deepStrictEqual(restart.result, { restartId: "r1", containerId: "c1" });
        assert.include(restart.next, "alloco_system_settings_get");
      }),
    );

    it.effect("passes a refused node setting on by its field, never its value", () =>
      Effect.gen(function* () {
        const secret = "s3cr3t-collector-token";
        const node = over({
          "PATCH /v1/system/settings": [
            422,
            {
              type: "https://alloco.dev/problems/validation",
              title: "Invalid request values",
              status: 422,
              code: "invalid_node_settings",
              detail: "otlpHeaders pair 1 is not Key=Value.",
              pointer: "/otlpHeaders",
            },
          ],
          "POST /v1/system/restart": [
            409,
            {
              type: "https://alloco.dev/problems/conflict",
              title: "Request conflicts with the current state",
              status: 409,
              code: "update_unsupported",
              detail:
                "This node was not installed with install.sh (no launch.json), so it cannot restart itself.",
            },
          ],
        });
        const refused = yield* node.refused("alloco_system_settings_set", {
          revision: 2,
          otlpHeaders: secret,
        });
        assert.strictEqual(refused.status, 422);
        const refusedText = yield* textOf(refused);
        assert.notInclude(refusedText, secret);
        assert.deepInclude(refused.problem, { pointer: "/otlpHeaders" });
        const unmanaged = yield* node.refused("alloco_system_restart", {});
        assert.strictEqual(unmanaged.status, 409);
        const unmanagedText = yield* textOf(unmanaged.problem);
        assert.include(unmanagedText, "cannot restart itself");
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
        assert.include(
          description,
          "waits for each dependency in its `startsAfter` list to be ready",
        );
      }
      assert.include(tools.tools.alloco_unit_get.description, "readinessProbe");
      assert.include(tools.tools.alloco_unit_get.description, "Waiting for its turn");
      assert.include(tools.tools.alloco_overview.description, "alloco_alerts_list");
    });
  });

  describe("managed files", () => {
    const path = `/v1/units/${UNIT}/managed-files`;
    const create = {
      target: "/data/server.properties",
      content: "rcon.password={{RCON_PASSWORD}}\n",
    };
    const small = {
      id: MANAGED_FILE,
      unitId: UNIT,
      ...create,
      executable: false,
      bytes: new TextEncoder().encode(create.content).length,
      large: false,
      revision: 2,
      createdAt: AT,
    };
    const huge = {
      ...small,
      id: OTHER_MANAGED_FILE,
      target: "/data/huge.conf",
      content: "x".repeat(MAX_TEXT_CHARS + 1),
      bytes: MAX_TEXT_CHARS + 1,
    };
    const summaryOf = ({ content: _content, ...summary }: typeof small) => summary;

    it.effect("lists managed files without content, and reads one bounded to MAX_TEXT_CHARS", () =>
      Effect.gen(function* () {
        const node = over({ [`GET ${path}`]: [200, { cursor: "boot1:7", files: [small, huge] }] });
        const [listed] = yield* node.handle("alloco_managed_files_list", { unitId: UNIT });
        assert.deepStrictEqual(listed, { files: [summaryOf(small), summaryOf(huge)] });

        const [got] = yield* node.handle("alloco_managed_file_get", {
          unitId: UNIT,
          fileId: MANAGED_FILE,
        });
        assert.deepStrictEqual(got, small);
        const tooLarge = yield* node.refused("alloco_managed_file_get", {
          unitId: UNIT,
          fileId: OTHER_MANAGED_FILE,
        });
        assert.strictEqual(tooLarge.status, 413);
        assert.include(String(tooLarge.problem["detail"]), String(MAX_TEXT_CHARS));

        const fileId = "mfl_01m83gn9e8ef7bz15dxksj99sz";
        const missing = yield* node.refused("alloco_managed_file_get", { unitId: UNIT, fileId });
        assert.strictEqual(missing.status, 404);
        assert.strictEqual(missing.problem["id"], fileId);
      }),
    );

    const managed = "alloco_managed_files_edit";
    const file = { fileId: MANAGED_FILE, revision: 2 };
    const post = `POST ${path}`;
    const patch = `PATCH ${path}/${MANAGED_FILE}`;
    const remove = `DELETE ${path}/${MANAGED_FILE}?revision=2`;

    it.effect(
      "creates, updates, and deletes managed files with deliberate revisions and bounded output",
      () =>
        Effect.gen(function* () {
          const created = { ...small, revision: 1 };
          const updated = { ...small, executable: true, content: huge.content, bytes: huge.bytes };
          const node = over({
            [post]: [201, created],
            [patch]: [200, updated],
            [remove]: [204, null],
          });
          const added = yield* node.handle(managed, {
            unitId: UNIT,
            edit: { op: "create", ...create },
          });
          assert.deepStrictEqual(added, [{ result: summaryOf(created) }]);
          const edited = yield* node.handle(managed, {
            unitId: UNIT,
            edit: { op: "update", fileId: MANAGED_FILE, executable: true, revision: 1 },
          });
          assert.deepStrictEqual(edited, [{ result: summaryOf(updated) }]);

          const noop = yield* node.refused(managed, {
            unitId: UNIT,
            edit: { op: "update", ...file },
          });
          assert.strictEqual(noop.status, 400);
          const removed = yield* node.handle(managed, {
            unitId: UNIT,
            edit: { op: "delete", ...file },
          });
          assert.deepStrictEqual(removed, [{ result: null }]);
          // Each change reads its server after, for a restart it may have left to do.
          const reread = { route: `GET /v1/units/${UNIT}`, body: undefined };
          assert.deepStrictEqual(node.sent, [
            { route: post, body: create },
            reread,
            { route: patch, body: { executable: true, revision: 1 } },
            reread,
            { route: remove, body: undefined },
            reread,
          ]);
        }),
    );

    it("rejects missing or invalid revisions, empty targets and invalid file IDs", () => {
      const decode = Schema.decodeUnknownExit(tools.tools[managed].parametersSchema);
      for (const edit of [
        { op: "update", fileId: MANAGED_FILE, content: "x" },
        { op: "delete", fileId: MANAGED_FILE },
        { op: "delete", fileId: MANAGED_FILE, revision: 0 },
        { op: "create", target: "", content: "x" },
      ])
        assert.isTrue(Exit.isFailure(decode({ unitId: UNIT, edit })));
      const get = Schema.decodeUnknownExit(tools.tools.alloco_managed_file_get.parametersSchema);
      assert.isTrue(Exit.isFailure(get({ unitId: UNIT, fileId: VOLUME })));
    });

    it.effect(
      "preserves stale revisions, target conflicts, template errors and permission refusals",
      () =>
        Effect.gen(function* () {
          const conflict = (code: string): Answer => [
            409,
            {
              type: "https://alloco.dev/problems/conflict",
              title: "Request conflicts with the current state",
              status: 409,
              code,
              detail: "The file changed.",
            },
          ];
          const stale = conflict("stale_revision");
          const node = over({
            [patch]: stale,
            [remove]: stale,
            [post]: conflict("managed_file_conflict"),
          });
          for (const edit of [
            { op: "update", ...file, content: "next" },
            { op: "delete", ...file },
          ] as const) {
            const failed = yield* node.refused(managed, { unitId: UNIT, edit });
            assert.strictEqual(failed.status, 409);
            assert.include(failed.hint, "Read it again");
            assert.include(failed.hint, "review your change before retrying");
          }
          const adding = { unitId: UNIT, edit: { op: "create", ...create } } as const;
          const clash = yield* node.refused(managed, adding);
          assert.strictEqual(clash.status, 409);
          assert.notInclude(clash.hint, "changed since you read it");
          assert.strictEqual(node.sent.length, 3, "no edit is retried automatically");

          const badTemplate = yield* over({
            [post]: [
              422,
              {
                type: "https://alloco.dev/problems/validation",
                title: "Invalid request values",
                status: 422,
                code: "template_error",
                detail: "A {{ is never closed; write \\{{ for a literal {{.",
              },
            ],
          }).refused(managed, { unitId: UNIT, edit: { ...adding.edit, content: "a={{UNCLOSED" } });
          assert.strictEqual(badTemplate.status, 422);
          assert.strictEqual(badTemplate.problem["code"], "template_error");
          const settingsWrite = { ...POWER_CONTROL, permission: "settings.write" } as const;
          const settingsExtend = `${ORIGIN}/account/tokens/${TOKEN}?add=settings.write%3A${UNIT}`;
          const denied = yield* over({
            [post]: [403, forbidden([settingsWrite], settingsExtend)],
          }).refused(managed, adding);
          assert.strictEqual(denied.status, 403);
          assert.deepStrictEqual(denied.missing, [settingsWrite]);
          assert.strictEqual(denied.extendUrl, settingsExtend);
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
