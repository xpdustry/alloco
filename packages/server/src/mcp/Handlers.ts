/** MCP tool handlers call `/v1` through the typed HTTP client and never invoke domain services directly. */
import {
  type Api,
  type Catalog,
  Errors,
  type Gateway,
  type Ids,
  Refusals,
  type Runtime,
} from "@alloco/contract";
import type { Tool } from "effect/ai";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { Base64 } from "effect/encoding";
import type { HttpApiClient } from "effect/http-api";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  BUILD_PAGE,
  MAX_LOG_LINES,
  MAX_TEXT_CHARS,
  METRIC_POINTS,
  tools,
  type Refused,
} from "./Tools.ts";

export type V1 = HttpApiClient.ForApi<typeof Api>;
type Tools = typeof tools.tools;
type Params<N extends keyof Tools> = Tool.Parameters<Tools[N]>;

const HINTS: Readonly<Record<number, string>> = {
  400: "Malformed request: check arguments against the tool schema.",
  401: "Credential missing, expired, or revoked: configure a valid token.",
  403: "Missing required permission (see problem.missing), or the approval request was rejected.",
  404: "Resource not found or not visible: verify IDs with alloco_overview.",
  409: "State conflict (see problem.code): re-read current state before retrying.",
  413: "Too large for one tool result.",
  422: "Validation failed (see problem.code and problem.detail): fix the input values.",
  503: "A required node service is unavailable: retry shortly.",
};

const STALE_HINT =
  "This changed since you read it. Read it again and review your change before retrying.";

const RECIPE_HINT =
  "This organisation does not run that recipe: pick one alloco_recipes_list returns for its `organisationId`, or ask the node admin to allow it.";

const RECIPES_ONLY_HINT =
  "This organisation only runs recipe servers: create it from a `recipeRevisionId` alloco_recipes_list returns for its `organisationId`, not from an image, process or build. Only the node admin can change that.";

/** The node's reason for refusing a custom workload in an organisation that only runs recipes. */
const RECIPES_ONLY = "This organisation only runs recipes.";

const hintOf = (status: number, problem: Readonly<Record<string, unknown>>) => {
  if (problem["code"] === "stale_revision") return STALE_HINT;
  if (problem["code"] === "recipe_not_allowed") return RECIPE_HINT;
  if (status === 403 && problem["detail"] === RECIPES_ONLY) return RECIPES_ONLY_HINT;
  return (
    HINTS[status] ??
    (status >= 500 ? "Node error: retry shortly." : "Request rejected by the node.")
  );
};

const refused = (status: number, title: string, problem: Readonly<Record<string, unknown>>) => {
  const answer: Refused = { status, title, hint: hintOf(status, problem), problem };
  return answer;
};

const DETAIL_CHARS = 500;

const refusalOf = Effect.fn("Handlers.refusalOf")(function* (error: unknown) {
  const refusal = yield* Refusals.read(error);
  switch (refusal._tag) {
    case "problem":
      return refused(refusal.status, refusal.title, refusal.problem);
    case "status":
      return refused(refusal.status, `HTTP ${refusal.status}`, {});
    case "unreachable":
    case "unreadable":
      // A decode failure's message quotes the response it could not read, at any length.
      yield* Effect.logWarning("alloco mcp: request failed", refusal.message);
      return refused(502, "Could not reach the node or parse its response.", {
        detail: refusal.message.slice(0, DETAIL_CHARS),
      });
  }
});

const call = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.catch(request, (error) => Effect.flatMap(refusalOf(error), Effect.fail));

const isApproval = Schema.is(Errors.ApprovalPending);

/** `None` when the node refuses the caller this read; any other failure stays one. */
const ifReadable = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.catchIf(
    Effect.asSome(request),
    (error) => Predicate.isTagged(error, "Forbidden") || Predicate.isTagged(error, "NotFound"),
    () => Effect.succeedNone,
  );

interface Approved {
  readonly "x-alloco-approval"?: Ids.RequestId;
}

const change = Effect.fn("Handlers.change")(function* <A, E, R>(
  approval: Ids.RequestId | undefined,
  send: (headers: Approved) => Effect.Effect<A | Errors.ApprovalPending, E, R>,
) {
  const answered = yield* call(
    send(approval === undefined ? {} : { "x-alloco-approval": approval }),
  );
  if (!isApproval(answered)) return { status: "done" as const, result: answered };
  return {
    status: "approval_required" as const,
    requestId: answered.requestId,
    next: `No action was taken. Ask the token owner to approve ${answered.requestId}, then retry this tool with identical arguments and approval "${answered.requestId}".`,
  };
});

/** How a `/v1` call on `endpoint` fails. */
type Failure<Endpoint extends (...args: never) => Effect.Effect<unknown, unknown>> = Effect.Error<
  ReturnType<Endpoint>
>;

/** What one change sends: its answer, or the approval it waits for. */
type Sent<A, Endpoint extends (...args: never) => Effect.Effect<unknown, unknown>> = Effect.Effect<
  A | Errors.ApprovalPending,
  Failure<Endpoint>
>;

/** An empty `204` answers `null`, so `done` always carries a `result`. */
const emptied = <E, R>(
  request: Effect.Effect<Errors.ApprovalPending | void, E, R>,
): Effect.Effect<Errors.ApprovalPending | null, E, R> =>
  Effect.map(request, (answered) => (isApproval(answered) ? answered : null));

const overview = Effect.fn("Handlers.overview")(function* (api: V1) {
  const orgs = yield* api.access.listOrganisations();
  const organisations = yield* Effect.forEach(
    orgs.organisations,
    Effect.fnUntraced(function* (org) {
      const listed = yield* api.catalog.listProjects({ params: { orgId: org.id } });
      const projects = yield* Effect.forEach(
        listed.projects,
        (project) =>
          Effect.map(api.catalog.listUnits({ params: { projectId: project.id } }), (units) => ({
            id: project.id,
            name: project.name,
            units: Arr.map(units.units, (unit) => ({
              id: unit.id,
              name: unit.name,
              kind: unit.kind,
              wantedState: unit.wantedState,
              observedState: unit.observedState,
              cause: unit.runtime.cause,
            })),
          })),
        { concurrency: 4 },
      );
      const integrations = yield* ifReadable(
        api.gateway.listIntegrations({ params: { orgId: org.id } }),
      );
      return {
        id: org.id,
        name: org.name,
        budget: org.budget,
        recipePolicy: org.recipePolicy,
        dnsIntegrations: Option.getOrNull(
          Option.map(integrations, (list) =>
            Arr.filterMap(list.integrations, (integration) =>
              integration.kind === "cloudflare"
                ? Result.succeed({
                    id: integration.id,
                    name: integration.name,
                    zone: integration.address,
                  })
                : Result.failVoid,
            ),
          ),
        ),
        projects,
      };
    }),
    { concurrency: 4 },
  );
  const needsAttention = yield* api.operations.listOperations({
    query: { state: "needs_attention" },
  });
  const running = yield* api.operations.listOperations({ query: { state: "running" } });
  return {
    organisations,
    needsAttention: needsAttention.operations,
    running: running.operations,
  };
});

/** How many of `texts`, from the first, fit in `budget` characters; at least one. */
const fitting = (texts: ReadonlyArray<string>, budget = MAX_TEXT_CHARS) => {
  let used = 0;
  for (const [index, text] of texts.entries()) {
    used += text.length;
    if (used > budget) return Math.max(index, 1);
  }
  return texts.length;
};

const tail = (text: string, budget: number) =>
  text.length <= budget
    ? text
    : `[${text.length - budget} earlier characters cut]\n${text.slice(text.length - budget)}`;

const recipeSummary = (recipe: Catalog.Recipe) => ({
  ...recipe,
  latestRevision: Struct.omit(recipe.latestRevision, ["yaml"]),
});

const recipeDetail = Effect.fn("Handlers.recipeDetail")(function* (
  api: V1,
  recipeId: Ids.RecipeId,
  revisionId: Ids.RecipeRevisionId | undefined,
) {
  const { recipe } = yield* api.catalog.getRecipe({ params: { recipeId } });
  const revision =
    revisionId === undefined
      ? recipe.latestRevision
      : (yield* api.catalog.getRecipeRevision({ params: { recipeId, revisionId } })).revision;
  const truncated = revision.yaml.length > MAX_TEXT_CHARS;
  return {
    recipe: recipeSummary(recipe),
    revision: truncated ? { ...revision, yaml: revision.yaml.slice(0, MAX_TEXT_CHARS) } : revision,
    truncated,
  };
});

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

const textOf = (bytes: Uint8Array) =>
  Result.match(
    Result.try(() => decoder.decode(bytes)),
    {
      onSuccess: (content) => ({ encoding: "utf8" as const, content }),
      onFailure: () => ({ encoding: "base64" as const, content: Base64.encode(bytes) }),
    },
  );

const bytesOf = (content: string, encoding: "utf8" | "base64" | undefined) =>
  encoding === "base64"
    ? Effect.mapError(Effect.fromResult(Base64.decode(content)), () =>
        refused(400, "Invalid base64 in `content`.", {}),
      )
    : Effect.succeed(encoder.encode(content));

const readFile = Effect.fn("Handlers.readFile")(function* (
  api: V1,
  unitId: Ids.UnitId,
  path: string,
) {
  const read = yield* call(api.files.readFile({ params: { unitId }, query: { path } }));
  if (read.body.length > MAX_TEXT_CHARS) {
    return yield* Effect.fail(
      refused(413, "File too large to read through a tool.", {
        detail: `${path} holds ${read.body.length} bytes; at most ${MAX_TEXT_CHARS} are read.`,
      }),
    );
  }
  return {
    path,
    mode: String(read.headers["x-alloco-file-mode"]),
    version: read.headers.etag,
    ...textOf(read.body),
  };
});

const unitDetail = Effect.fn("Handlers.unitDetail")(function* (api: V1, unitId: Ids.UnitId) {
  const { unit } = yield* api.catalog.getUnit({ params: { unitId } });
  const ports = yield* ifReadable(api.catalog.listPorts({ params: { unitId } }));
  const domains = yield* ifReadable(api.gateway.listDomains({ params: { unitId } }));
  return {
    unit,
    ports: Option.getOrNull(Option.map(ports, (list) => list.ports)),
    domains: Option.getOrNull(Option.map(domains, (list) => list.domains)),
  };
});

const metricsOf = Effect.fn("Handlers.metricsOf")(function* (
  api: V1,
  { unitId, since, points = METRIC_POINTS.default }: Params<"alloco_unit_metrics">,
) {
  const now = yield* DateTime.now;
  const from = since ?? DateTime.subtract(now, { hours: 1 });
  const { metrics } = yield* api.runtime.getUnitMetrics({
    params: { unitId },
    query: { since: from },
  });
  return {
    ...metrics,
    samples: Arr.takeRight(metrics.samples, points),
    rollups: Arr.takeRight(metrics.rollups, points),
    omitted: {
      samples: Math.max(metrics.samples.length - points, 0),
      rollups: Math.max(metrics.rollups.length - points, 0),
    },
  };
});

const runLogsOf = Effect.fn("Handlers.runLogsOf")(function* (
  api: V1,
  { unitId, runId, limit = 200 }: Params<"alloco_run_logs">,
) {
  const logs = yield* api.runtime.readRunLogs({ params: { unitId, runId }, query: { limit } });
  const newest = Arr.reverse(logs.lines);
  const kept = fitting(Arr.map(newest, (line) => line.text));
  return kept === logs.lines.length
    ? logs
    : { ...logs, lines: Arr.reverse(Arr.take(newest, kept)), truncated: true };
});

const consoleOf = Effect.fn("Handlers.consoleOf")(function* (
  api: V1,
  { unitId, ...query }: Params<"alloco_console_output">,
) {
  const output = yield* api.console.readConsoleOutput({ params: { unitId }, query });
  return {
    ...output,
    lines: Arr.take(output.lines, fitting(Arr.map(output.lines, (l) => l.text))),
  };
});

const buildLogOf = Effect.fn("Handlers.buildLogOf")(function* (
  api: V1,
  { buildId, ...query }: Params<"alloco_build_log">,
) {
  const log = yield* api.builds.readBuildLog({ params: { buildId }, query });
  const kept = Math.min(fitting(Arr.map(log.entries, (entry) => entry.text)), MAX_LOG_LINES);
  const last = log.entries[kept - 1];
  return kept === log.entries.length || last === undefined
    ? log
    : { ...log, entries: Arr.take(log.entries, kept), next: last.seq, done: false };
});

const operationLogOf = (log: Runtime.OperationLog) => {
  const budget = Math.floor(MAX_TEXT_CHARS / Math.max(log.entries.length, 1));
  return {
    ...log,
    entries: Arr.map(log.entries, (entry) => ({ ...entry, output: tail(entry.output, budget) })),
  };
};

const buildsOf = Effect.fn("Handlers.buildsOf")(function* (
  api: V1,
  { projectId, limit = BUILD_PAGE }: Params<"alloco_builds_list">,
) {
  const { builds } = yield* api.builds.listBuilds({ params: { projectId } });
  return { builds: Arr.take(builds, limit), more: builds.length > limit };
});

/** Secrets never leave through a tool, whatever the node answers. */
const withoutSecrets = (variables: ReadonlyArray<Catalog.Variable>) =>
  Arr.map(variables, (variable) =>
    variable.kind === "secret" ? { ...variable, value: null } : variable,
  );

type Scope =
  | { readonly projectId: Ids.ProjectId; readonly unitId?: undefined }
  | { readonly unitId: Ids.UnitId; readonly projectId?: undefined };

const scopeOf = (scope: {
  readonly projectId?: Ids.ProjectId | undefined;
  readonly unitId?: Ids.UnitId | undefined;
}): Effect.Effect<Scope, Refused> =>
  scope.projectId !== undefined && scope.unitId === undefined
    ? Effect.succeed({ projectId: scope.projectId })
    : scope.unitId !== undefined && scope.projectId === undefined
      ? Effect.succeed({ unitId: scope.unitId })
      : Effect.fail(refused(400, "Pass exactly one of `projectId` or `unitId`.", {}));

const listVariables = (api: V1, scope: Scope) =>
  scope.projectId === undefined
    ? api.catalog.listUnitVariables({ params: { unitId: scope.unitId } })
    : api.catalog.listProjectVariables({ params: { projectId: scope.projectId } });

const editVariables = (api: V1, scope: Scope, headers: Approved, payload: Catalog.VariableEdits) =>
  Effect.map(
    scope.projectId === undefined
      ? api.catalog.editUnitVariables({ params: { unitId: scope.unitId }, headers, payload })
      : api.catalog.editProjectVariables({
          params: { projectId: scope.projectId },
          headers,
          payload,
        }),
    (answered) => (isApproval(answered) ? answered : withoutSecrets(answered)),
  );

const filesEdit = (
  api: V1,
  unitId: Ids.UnitId,
  edit: Params<"alloco_files_edit">["edit"],
  headers: Approved,
): Sent<null, V1["files"]["renameFile"]> => {
  const params = { unitId };
  switch (edit.op) {
    case "mkdir":
      return emptied(
        api.files.makeDirectory({ params, headers, payload: Struct.omit(edit, ["op"]) }),
      );
    case "rename":
      return emptied(api.files.renameFile({ params, headers, payload: Struct.omit(edit, ["op"]) }));
    case "delete":
      return emptied(api.files.deleteFile({ params, headers, payload: Struct.omit(edit, ["op"]) }));
    case "extract":
      return emptied(
        api.files.extractArchive({ params, headers, payload: Struct.omit(edit, ["op"]) }),
      );
    case "compress":
      return emptied(
        api.files.compressArchive({ params, headers, payload: Struct.omit(edit, ["op"]) }),
      );
  }
};

const portsEdit = (
  api: V1,
  unitId: Ids.UnitId,
  edit: Params<"alloco_ports_edit">["edit"],
  headers: Approved,
): Sent<Catalog.UnitPort | null, V1["catalog"]["addPort"]> => {
  switch (edit.op) {
    case "add":
      return api.catalog.addPort({
        params: { unitId },
        headers,
        payload: Struct.omit(edit, ["op"]),
      });
    case "update":
      return api.catalog.updatePort({
        params: { unitId, portId: edit.portId },
        headers,
        payload: Struct.omit(edit, ["op", "portId"]),
      });
    case "remove":
      return emptied(api.catalog.removePort({ params: { unitId, portId: edit.portId }, headers }));
  }
};

const domainsEdit = (
  api: V1,
  unitId: Ids.UnitId,
  edit: Params<"alloco_domains_edit">["edit"],
  headers: Approved,
): Sent<Gateway.Domain | null, V1["gateway"]["claimDomain"]> => {
  switch (edit.op) {
    case "claim":
      return api.gateway.claimDomain({
        params: { unitId },
        headers,
        payload: Struct.omit(edit, ["op"]),
      });
    case "update":
      return api.gateway.updateDomain({
        params: { unitId, domainId: edit.domainId },
        headers,
        payload: Struct.omit(edit, ["op", "domainId"]),
      });
    case "retry":
      return api.gateway.retryDomain({ params: { unitId, domainId: edit.domainId }, headers });
    case "release":
      return emptied(
        api.gateway.releaseDomain({ params: { unitId, domainId: edit.domainId }, headers }),
      );
  }
};

const volumeEdit = (
  api: V1,
  edit: Params<"alloco_volume_edit">["edit"],
  headers: Approved,
): Sent<Runtime.Volume | null, V1["storage"]["deleteVolume"]> => {
  switch (edit.op) {
    case "create":
      return api.storage.createVolume({
        params: { projectId: edit.projectId },
        headers,
        payload: Struct.omit(edit, ["op", "projectId"]),
      });
    case "cap":
      return api.storage.updateVolumeCap({
        params: { volumeId: edit.volumeId },
        headers,
        payload: Struct.omit(edit, ["op", "volumeId"]),
      });
    case "delete":
      return emptied(
        api.storage.deleteVolume({
          params: { volumeId: edit.volumeId },
          headers,
          query: edit.deleteBackups === undefined ? {} : { deleteBackups: edit.deleteBackups },
        }),
      );
  }
};

const powerOf = (api: V1, action: "start" | "stop" | "restart" | "cancel_wait") =>
  ({
    start: api.runtime.startUnit,
    stop: api.runtime.stopUnit,
    restart: api.runtime.restartUnit,
    cancel_wait: api.runtime.cancelUnitWait,
  })[action];

const recipeOf = (api: V1, phase: "install" | "update" | "reinstall") =>
  ({
    install: api.runtime.runInstall,
    update: api.runtime.runUpdate,
    reinstall: api.runtime.runReinstall,
  })[phase];

export const layer = (api: V1) =>
  tools.toLayer({
    alloco_overview: () => call(overview(api)),
    alloco_recipes_list: (query) =>
      call(
        Effect.map(api.catalog.listRecipes({ query }), (list) => ({
          recipes: Arr.map(list.recipes, recipeSummary),
        })),
      ),
    alloco_recipe_get: ({ recipeId, revisionId }) => call(recipeDetail(api, recipeId, revisionId)),
    alloco_project_create: ({ orgId, approval, ...payload }) =>
      change(approval, (headers) =>
        api.catalog.createProject({ params: { orgId }, headers, payload }),
      ),
    alloco_unit_get: ({ unitId }) => call(unitDetail(api, unitId)),
    alloco_unit_power: ({ unitId, action, approval }) =>
      change(approval, (headers) => powerOf(api, action)({ params: { unitId }, headers })),
    alloco_console_send: ({ unitId, command, approval }) =>
      change(approval, (headers) =>
        api.console.sendConsoleCommand({ params: { unitId }, headers, payload: { command } }),
      ),
    alloco_console_output: (params) => call(consoleOf(api, params)),
    alloco_unit_runs: ({ unitId, ...query }) =>
      call(api.runtime.listUnitRuns({ params: { unitId }, query })),
    alloco_run_logs: (params) => call(runLogsOf(api, params)),
    alloco_unit_metrics: (params) => call(metricsOf(api, params)),
    alloco_files_list: ({ unitId, path }) =>
      call(api.files.listFiles({ params: { unitId }, query: { path } })),
    alloco_files_read: ({ unitId, path }) => readFile(api, unitId, path),
    alloco_files_write: ({ unitId, path, version, content, encoding, approval }) =>
      Effect.flatMap(bytesOf(content, encoding), (bytes) =>
        change(approval, (headers) =>
          Effect.map(
            api.files.writeFile({
              params: { unitId },
              ...(version === "new"
                ? { query: { path, createOnly: true }, headers }
                : { query: { path }, headers: { ...headers, "if-match": version } }),
              payload: bytes,
            }),
            (answered) =>
              isApproval(answered)
                ? answered
                : { path, bytes: bytes.length, version: answered.version },
          ),
        ),
      ),
    alloco_files_edit: ({ unitId, edit, approval }) =>
      change(approval, (headers) => filesEdit(api, unitId, edit, headers)),
    alloco_unit_create: ({ projectId, approval, ...payload }) =>
      change(approval, (headers) =>
        api.catalog.createUnit({ params: { projectId }, headers, payload }),
      ),
    alloco_unit_edit: ({ unitId, approval, ...payload }) =>
      change(approval, (headers) =>
        api.catalog.updateUnit({ params: { unitId }, headers, payload }),
      ),
    alloco_unit_delete: ({ unitId, approval }) =>
      change(approval, (headers) => api.catalog.deleteUnit({ params: { unitId }, headers })),
    alloco_unit_recipe: ({ unitId, phase, approval }) =>
      change(approval, (headers) => recipeOf(api, phase)({ params: { unitId }, headers })),
    alloco_variables_list: (scope) =>
      Effect.flatMap(scopeOf(scope), (resolved) =>
        call(
          Effect.map(listVariables(api, resolved), (list) => ({
            variables: withoutSecrets(list.variables),
          })),
        ),
      ),
    alloco_variables_edit: ({ projectId, unitId, approval, edits }) =>
      Effect.flatMap(scopeOf({ projectId, unitId }), (resolved) =>
        change(approval, (headers) => editVariables(api, resolved, headers, { edits })),
      ),
    alloco_ports_edit: ({ unitId, edit, approval }) =>
      change(approval, (headers) => portsEdit(api, unitId, edit, headers)),
    alloco_domains_edit: ({ unitId, edit, approval }) =>
      change(approval, (headers) => domainsEdit(api, unitId, edit, headers)),
    alloco_volumes_list: ({ projectId }) =>
      call(
        Effect.map(api.storage.listVolumes({ params: { projectId } }), (list) => ({
          volumes: list.volumes,
        })),
      ),
    alloco_volume_edit: ({ edit, approval }) =>
      change(approval, (headers) => volumeEdit(api, edit, headers)),
    alloco_operations_list: (query) => call(api.operations.listOperations({ query })),
    alloco_operation_get: ({ operationId, logAfter }) =>
      call(
        Effect.all(
          {
            operation: Effect.map(
              api.operations.getOperation({ params: { operationId } }),
              (snapshot) => snapshot.operation,
            ),
            log: Effect.map(
              api.operations.readOperationLog({
                params: { operationId },
                query: logAfter === undefined ? {} : { after: logAfter },
              }),
              operationLogOf,
            ),
          },
          { concurrency: 2 },
        ),
      ),
    alloco_operation_recover: ({ operationId, decision, approval }) =>
      change(approval, (headers) =>
        api.operations.recoverOperation({
          params: { operationId },
          headers,
          payload: { decision },
        }),
      ),
    alloco_backups_list: ({ projectId }) =>
      call(api.backups.listBackups({ params: { projectId } })),
    alloco_backup_restore: ({ backupId, approval, ...payload }) =>
      change(approval, (headers) =>
        api.backups.restoreBackup({ params: { backupId }, headers, payload }),
      ),
    alloco_backup_create: ({ volumeId, approval }) =>
      change(approval, (headers) => api.backups.backUpVolume({ params: { volumeId }, headers })),
    alloco_backup_delete: ({ backupId, approval }) =>
      change(approval, (headers) =>
        emptied(api.backups.deleteBackup({ params: { backupId }, headers })),
      ),
    alloco_build_create: ({ projectId, approval, ...payload }) =>
      change(approval, (headers) =>
        api.builds.createBuild({ params: { projectId }, headers, payload }),
      ),
    alloco_builds_list: (params) => call(buildsOf(api, params)),
    alloco_build_get: ({ buildId }) =>
      call(Effect.map(api.builds.getBuild({ params: { buildId } }), (snapshot) => snapshot.build)),
    alloco_build_log: (params) => call(buildLogOf(api, params)),
    alloco_build_cancel: ({ buildId, approval }) =>
      change(approval, (headers) => api.builds.cancelBuild({ params: { buildId }, headers })),
    alloco_history_list: (query) => call(api.history.listHistory({ query })),
    alloco_capabilities_check: ({ checks }) => call(api.access.check({ payload: { checks } })),
    alloco_node_health: ({ approval }) =>
      change(approval, (headers) => api.catalog.getNodeHealth({ headers })),
  });
