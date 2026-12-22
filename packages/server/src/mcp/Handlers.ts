/** MCP tool handlers call `/v1` through the typed HTTP client and never invoke domain services directly. */
import * as NodeUtil from "node:util";

import {
  Access,
  type Api,
  type Backups,
  type Catalog,
  Files,
  Gateway,
  Ids,
  Refusals,
  Runtime,
} from "@alloco/contract";
import { MissingRights, Printable, TokenExtension } from "@alloco/contract/pure";
import type { Tool } from "effect/ai";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { Base64 } from "effect/encoding";
import * as Exit from "effect/Exit";
import type { HttpApiClient } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  ACCESS_LOG_PAGE,
  ALERT_PAGE,
  BUILD_PAGE,
  CHECK_BOUNDS,
  EXEC_MS,
  MAX_LOG_LINES,
  MAX_TEXT_CHARS,
  METRIC_POINTS,
  tools,
  type Refused,
  WAIT_MS,
} from "./Tools.ts";

export type V1 = HttpApiClient.ForApi<typeof Api>;
type Tools = typeof tools.tools;
type Params<N extends keyof Tools> = Tool.Parameters<Tools[N]>;

const HINTS: Readonly<Record<number, string>> = {
  400: "Malformed request: check arguments against the tool schema.",
  401: "Credential missing, expired, or revoked: configure a valid token.",
  403: "Refused (see problem.detail).",
  404: "Resource not found or not visible: verify IDs with alloco_overview.",
  409: "State conflict (see problem.code): re-read current state before retrying.",
  413: "Too large for one tool result.",
  422: "Validation failed (see problem.code and problem.detail): fix the input values.",
  503: "A required node service is unavailable: retry shortly.",
};

const STALE_HINT =
  "This changed since you read it. Read it again and review your change before retrying.";

const RECIPE_HINT =
  "This organisation disallows that recipe. Call alloco_recipes_list with its `orgId` to choose another, or ask someone holding `node.orgs` to allow it.";

const REPORT_HINT =
  "alloco_node_status still says whether the engine and gateway are up and how much room the node has.";

const RECIPES_ONLY_HINT =
  "This organisation only runs recipe servers. Call alloco_recipes_list with its `orgId`, then use `latestRevision.id` as `recipeRevisionId`. Changing this policy requires `node.orgs`.";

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

const decodeMissing = Schema.decodeUnknownOption(Schema.Array(Access.MissingRight));

/** What a 403 that names missing rights tells the agent to do about them. */
const missingHint = (
  missing: ReadonlyArray<Access.MissingRight>,
  extendUrl: string | undefined,
  caller: MissingRights.Caller,
) => {
  const next =
    extendUrl === undefined
      ? MissingRights.advice(missing, caller)
      : "Send the token's owner `extendUrl` to review the request. Retry only after they approve it.";
  return `${MissingRights.sentence(missing)} ${next}`;
};

const refused = (
  status: number,
  title: string,
  problem: Readonly<Record<string, unknown>>,
  caller: MissingRights.Caller = "token",
) => {
  const missing = status === 403 ? decodeMissing(problem["missing"]) : Option.none();
  if (Option.isNone(missing) || missing.value.length === 0) {
    const answer: Refused = { status, title, hint: hintOf(status, problem), problem };
    return answer;
  }
  const extendUrl = Predicate.isString(problem["extendUrl"]) ? problem["extendUrl"] : undefined;
  const answer: Refused = {
    status,
    title,
    hint: missingHint(missing.value, extendUrl, caller),
    missing: missing.value,
    ...(extendUrl === undefined ? {} : { extendUrl }),
    problem: Struct.omit(problem, ["missing", "extendUrl"]),
  };
  return answer;
};

const DETAIL_CHARS = 500;

/** The node the tools call, as the client reached it, set by {@link layer}. */
const NodeOrigin = Context.Reference<Effect.Effect<string>>("alloco/mcp/Handlers/NodeOrigin", {
  defaultValue: () => Effect.succeed(""),
});

/** Who the tools call as, set by {@link layer}: a token, or a person's session (`--unsafe-person-session`). */
const Caller = Context.Reference<MissingRights.Caller>("alloco/mcp/Handlers/Caller", {
  defaultValue: () => "token",
});

/**
 * A problem's `extendUrl` as the token's owner can open it: the node leaves it relative until it
 * knows its public address, for the client to resolve against the node it called.
 */
const withAbsoluteLink = Effect.fn("Handlers.withAbsoluteLink")(function* (
  problem: Readonly<Record<string, unknown>>,
) {
  const extendUrl = problem["extendUrl"];
  const origin = yield* yield* NodeOrigin;
  return Predicate.isString(extendUrl) && extendUrl.startsWith("/") && origin !== ""
    ? { ...problem, extendUrl: new URL(extendUrl, origin).href }
    : problem;
});

const refusalOf = Effect.fn("Handlers.refusalOf")(function* (error: unknown) {
  const refusal = yield* Refusals.read(error);
  switch (refusal._tag) {
    case "problem": {
      const problem = yield* withAbsoluteLink(refusal.problem);
      const caller = yield* Caller;
      return refused(refusal.status, refusal.title, problem, caller);
    }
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

/** `None` when the node refuses the caller this read; any other failure stays one. */
const ifReadable = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.catchIf(
    Effect.asSome(request),
    (error) => Predicate.isTagged(error, "Forbidden") || Predicate.isTagged(error, "NotFound"),
    () => Effect.succeedNone,
  );

const change = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.map(call(request), (result) => ({ result }));

const FINISHED: ReadonlySet<string> = new Set(["done", "failed", "cancelled", "needs_attention"]);

/**
 * Return the last successful read on timeout or a later polling failure. If no read succeeded,
 * distinguish a timeout (`None`) from a failed first request so the caller can explain which
 * happened without resubmitting the change.
 */
const operationWithin = Effect.fn("Handlers.operationWithin")(function* (
  api: V1,
  operationId: Ids.OperationId,
  waitMs: number,
) {
  const last = yield* Ref.make(Option.none<Runtime.Operation>());
  const read = api.operations.getOperation({ params: { operationId } }).pipe(
    Effect.map((snapshot) => snapshot.operation),
    Effect.tap((operation) => Ref.set(last, Option.some(operation))),
  );
  const follow = Effect.gen(function* () {
    let delay = 200;
    let operation = yield* read;
    while (!FINISHED.has(operation.state)) {
      yield* Effect.sleep(delay);
      delay = Math.min(delay * 2, 1000);
      operation = yield* read;
    }
  });
  const exit = yield* Effect.exit(Effect.timeoutOption(follow, waitMs));
  const seen = yield* Ref.get(last);
  if (Option.isNone(seen) && Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
  return seen;
});

const isOperationId = Schema.is(Ids.OperationId);

/** The operation a result names: its `operationId`, or its own `id` when it is one. */
const operationNamed = (result: unknown) => {
  if (Predicate.hasProperty(result, "operationId") && isOperationId(result.operationId)) {
    return Option.some(result.operationId);
  }
  return Predicate.hasProperty(result, "id") && isOperationId(result.id)
    ? Option.some(result.id)
    : Option.none();
};

const unread = (operationId: Ids.OperationId) =>
  `The request was accepted, but operation ${operationId} could not be read: check it with alloco_operation_get, and do not send the request again.`;

const stillRunning = (id: Ids.OperationId) =>
  `Operation ${id} is still running: check it with alloco_operation_get; do not send the request again.`;

const NEXT: Readonly<Record<string, (operationId: Ids.OperationId) => string>> = {
  running: stillRunning,
  needs_attention: (id) =>
    `Operation ${id} needs attention: read it with alloco_operation_get, then alloco_operation_recover.`,
  failed: (id) =>
    `Operation ${id} failed: see \`operation.problem\` and \`operation.error\`, and alloco_operation_get for its output.`,
  cancelled: (id) => `Operation ${id} was cancelled: see \`operation.error\`.`,
};

interface Follow<A, E, R> {
  /** What to answer after the wait, for a result that described the state before. */
  readonly reread?: (result: A, operation: Runtime.Operation) => Effect.Effect<A, E, R>;
  /** The change asked the operation to stop, so ending short of `done` needs no advice. */
  readonly stops?: boolean;
}

/** {@link change}, then waits up to `waitMs` for the operation its result names. */
const awaited = Effect.fn("Handlers.awaited")(function* <A, E, R, E2 = never, R2 = never>(
  api: V1,
  waitMs: number | undefined = WAIT_MS.default,
  request: Effect.Effect<A, E, R>,
  follow: Follow<A, E2, R2> = {},
) {
  const answered = yield* change(request);
  if (waitMs === 0) return answered;
  const named = operationNamed(answered.result);
  if (Option.isNone(named)) return answered;
  const waited = yield* Effect.result(operationWithin(api, named.value, waitMs));
  if (Result.isFailure(waited)) return { ...answered, next: unread(named.value) };
  // No read came back in time: the request was accepted, and its operation is the node's to finish.
  if (Option.isNone(waited.success)) return { ...answered, next: stillRunning(named.value) };
  const operation = waited.success.value;
  const result =
    follow.reread === undefined
      ? answered.result
      : yield* follow
          .reread(answered.result, operation)
          .pipe(Effect.orElseSucceed(() => answered.result));
  const advice = follow.stops === true ? undefined : NEXT[operation.state]?.(named.value);
  return { result, operation, ...(advice === undefined ? {} : { next: advice }) };
});

/** How a `/v1` call on `endpoint` fails. */
type Failure<Endpoint extends (...args: never) => Effect.Effect<unknown, unknown>> = Effect.Error<
  ReturnType<Endpoint>
>;

/** What one change sends. */
type Sent<A, Endpoint extends (...args: never) => Effect.Effect<unknown, unknown>> = Effect.Effect<
  A,
  Failure<Endpoint>
>;

/** An empty `204` answers `null`, so a change always carries a `result`. */
const emptied = <E, R>(request: Effect.Effect<void, E, R>): Effect.Effect<null, E, R> =>
  Effect.as(request, null);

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
        revision: org.revision,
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
  const open = yield* ifReadable(
    api.alerts.listAlerts({ query: { state: "open", limit: Runtime.MAX_PAGE_LIMIT } }),
  );
  return {
    organisations,
    needsAttention: needsAttention.operations,
    running: running.operations,
    openAlerts: Option.getOrNull(
      Option.map(open, (list) => ({
        count: list.alerts.length,
        critical: Arr.filter(list.alerts, (alert) => alert.severity === "critical").length,
        more: list.nextBefore !== null,
      })),
    ),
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

/** Strips ANSI/VT escape codes from process output unless the agent asked for it `raw`. */
const plain = (raw: boolean | undefined) =>
  raw === true ? (text: string) => text : NodeUtil.stripVTControlCharacters;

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

/** Refuses what a read or search returned of a file holding a rendered secret, unless asked for. */
const revealing = (
  path: string,
  headers: { readonly [Files.FILE_SECRET_HEADER]?: "rendered" },
  includeSecrets: boolean,
) => {
  if (headers[Files.FILE_SECRET_HEADER] !== "rendered" || includeSecrets) return Effect.void;
  const refusal: Refused = {
    status: 428,
    title: "This file holds a secret alloco rendered into it.",
    hint: `${path} is a managed file holding a secret. Call again with \`includeSecrets: true\` if the task needs it; alloco_managed_file_get reads its template without secrets.`,
    problem: { path },
  };
  return Effect.fail(refusal);
};

const readFile = Effect.fn("Handlers.readFile")(function* (
  api: V1,
  unitId: Ids.UnitId,
  path: string,
  includeSecrets: boolean,
) {
  const read = yield* call(api.files.readFile({ params: { unitId }, query: { path } }));
  yield* revealing(path, read.headers, includeSecrets);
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

const searchFile = Effect.fn("Handlers.searchFile")(function* (
  api: V1,
  unitId: Ids.UnitId,
  path: string,
  options: { readonly query: string; readonly caseSensitive?: boolean; readonly limit?: number },
  includeSecrets: boolean,
) {
  const searched = yield* call(
    api.files.searchFile({ params: { unitId }, query: { path, ...options } }),
  );
  yield* revealing(path, searched.headers, includeSecrets);
  return searched.body;
});

/**
 * What DNS or a provider said, short enough for a tool result and with nothing in it that would
 * steer the terminal a client shows the result on.
 */
const clipped = (heard: string) => {
  const text = Printable.escape(heard);
  return text.length <= CHECK_BOUNDS.chars ? text : `${text.slice(0, CHECK_BOUNDS.chars)}…`;
};

const clippedOrNull = (heard: string | null) => (heard === null ? null : clipped(heard));

const boundedCheck = (check: Gateway.DomainCheck): Gateway.DomainCheck => ({
  ...check,
  expected: Arr.map(Arr.take(check.expected, CHECK_BOUNDS.records), clipped),
  found: Arr.map(Arr.take(check.found, CHECK_BOUNDS.records), (record) => ({
    ...record,
    value: clipped(record.value),
  })),
  omitted: check.omitted + Math.max(0, check.found.length - CHECK_BOUNDS.records),
  resolver:
    check.resolver === null
      ? null
      : {
          ...check.resolver,
          name: clippedOrNull(check.resolver.name),
          reason: clippedOrNull(check.resolver.reason),
        },
  error: clippedOrNull(check.error),
});

/** A domain whose DNS check holds few enough records, and short enough, for one tool result. */
const boundedDomain = (domain: Gateway.Domain): Gateway.Domain =>
  domain.kind === "direct" || domain.lastCheck === null
    ? domain
    : {
        ...domain,
        lastCheck: {
          ...domain.lastCheck,
          summary: Printable.escape(domain.lastCheck.summary),
          checks: Arr.map(domain.lastCheck.checks, boundedCheck),
          warnings: Arr.map(domain.lastCheck.warnings, (warning) => ({
            ...warning,
            detail: Printable.escape(warning.detail),
          })),
        },
      };

/** What an HTTP domain that is not verified yet waits for, and what to do about it. */
const unverifiedAdvice = (domain: Gateway.Domain | null) => {
  if (domain === null || domain.kind === "direct" || domain.verification.verifiedAt !== null) {
    return undefined;
  }
  const { name, value, zoneRecord } = domain.verification;
  const zone =
    zoneRecord === null
      ? ""
      : `, or TXT ${zoneRecord.name} = ${zoneRecord.value} to prove its whole zone`;
  return `${domain.hostname} is not verified: ${domain.lastCheck?.summary ?? "no DNS check yet."} Publish TXT ${name} = ${value}${zone}, then retry; someone holding \`node.settings\` can also verify it.`;
};

const unitDetail = Effect.fn("Handlers.unitDetail")(function* (api: V1, unitId: Ids.UnitId) {
  const { unit } = yield* api.catalog.getUnit({ params: { unitId } });
  const ports = yield* ifReadable(api.catalog.listPorts({ params: { unitId } }));
  const domains = yield* ifReadable(api.gateway.listDomains({ params: { unitId } }));
  return {
    unit,
    ports: Option.getOrNull(Option.map(ports, (list) => list.ports)),
    domains: Option.getOrNull(Option.map(domains, (list) => Arr.map(list.domains, boundedDomain))),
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
  { unitId, runId, limit = 200, raw }: Params<"alloco_run_logs">,
) {
  const read = yield* api.runtime.readRunLogs({ params: { unitId, runId }, query: { limit } });
  const text = plain(raw);
  const logs = {
    ...read,
    lines: Arr.map(read.lines, (line) => ({ ...line, text: text(line.text) })),
  };
  const newest = Arr.reverse(logs.lines);
  const kept = fitting(Arr.map(newest, (line) => line.text));
  return kept === logs.lines.length
    ? logs
    : { ...logs, lines: Arr.reverse(Arr.take(newest, kept)), truncated: true };
});

const accessLogOf = Effect.fn("Handlers.accessLogOf")(function* (
  api: V1,
  { unitId, ...query }: Params<"alloco_access_log">,
) {
  const page = yield* api.gateway.readAccessLog({
    params: { unitId },
    query: { ...query, limit: query.limit ?? ACCESS_LOG_PAGE.default },
  });
  // A page of `ACCESS_LOG_PAGE.max` clipped lines fits the budget whole: `next` stays right.
  const room = Math.floor(MAX_TEXT_CHARS / ACCESS_LOG_PAGE.max);
  return {
    requests: Arr.map(page.requests, (request) => {
      const line = Printable.escape(Gateway.accessLogLine(request));
      return line.length <= room ? line : `${line.slice(0, room - 1)}…`;
    }),
    next: page.next,
  };
});

const consoleOf = Effect.fn("Handlers.consoleOf")(function* (
  api: V1,
  { unitId, raw, ...query }: Params<"alloco_console_output">,
) {
  const output = yield* api.console.readConsoleOutput({ params: { unitId }, query });
  const text = plain(raw);
  const read = Arr.map(output.lines, (line) => ({ ...line, text: text(line.text) }));
  if (query.before === undefined) {
    const kept = fitting(Arr.map(read, (l) => l.text));
    return { ...output, lines: Arr.take(read, kept), more: kept < read.length };
  }
  // Reading back, the lines next to the cursor stay: the next read goes on from the oldest kept.
  const newest = Arr.reverse(read);
  const kept = fitting(Arr.map(newest, (l) => l.text));
  const lines = Arr.reverse(Arr.take(newest, kept));
  return { ...output, lines, oldestSeq: lines[0]?.seq ?? null, more: kept < read.length };
});

const buildLogOf = Effect.fn("Handlers.buildLogOf")(function* (
  api: V1,
  { buildId, raw, ...query }: Params<"alloco_build_log">,
) {
  const read = yield* api.builds.readBuildLog({ params: { buildId }, query });
  const text = plain(raw);
  const log = {
    ...read,
    entries: Arr.map(read.entries, (entry) => ({ ...entry, text: text(entry.text) })),
  };
  const kept = Math.min(fitting(Arr.map(log.entries, (entry) => entry.text)), MAX_LOG_LINES);
  const last = log.entries[kept - 1];
  return kept === log.entries.length || last === undefined
    ? log
    : { ...log, entries: Arr.take(log.entries, kept), next: last.seq, done: false };
});

const operationLogOf = (raw: boolean | undefined) => (log: Runtime.OperationLog) => {
  const budget = Math.floor(MAX_TEXT_CHARS / Math.max(log.entries.length, 1));
  const text = plain(raw);
  return {
    ...log,
    entries: Arr.map(log.entries, (entry) => ({
      ...entry,
      output: tail(text(entry.output), budget),
    })),
  };
};

/** Secrets never leave through a tool, whatever the node answers. */
const withoutSecrets = (variables: ReadonlyArray<Catalog.Variable>) =>
  Arr.map(variables, (variable) =>
    variable.kind === "secret" ? { ...variable, value: null } : variable,
  );

type Scope = { readonly projectId: Ids.ProjectId } | { readonly unitId: Ids.UnitId };

const scopeOf = ({
  projectId,
  unitId,
}: Params<"alloco_variables_list">): Effect.Effect<Scope, Refused> => {
  if (projectId !== undefined && unitId === undefined) return Effect.succeed({ projectId });
  if (unitId !== undefined && projectId === undefined) return Effect.succeed({ unitId });
  return Effect.fail(refused(400, "Pass exactly one of `projectId` or `unitId`.", {}));
};

const accessHome = ({
  orgId,
  node,
}: Params<"alloco_roles_list">): Effect.Effect<Ids.OrgId | typeof Access.NODE_SCOPE, Refused> => {
  if (orgId !== undefined && node === undefined) return Effect.succeed(orgId);
  if (node !== undefined && orgId === undefined) return Effect.succeed(Access.NODE_SCOPE);
  return Effect.fail(refused(400, "Pass exactly one of `orgId` or `node: true`.", {}));
};

/** Where a list looks, as `alloco_history_list` and the other lists take it. */
interface PlaceGiven {
  readonly orgId: Ids.OrgId | undefined;
  readonly projectId: Ids.ProjectId | undefined;
  readonly unitId: Ids.UnitId | undefined;
  readonly node: true | undefined;
}

/** The place one of a list's IDs names, or `node`; none when none was given. */
const placeOf = (
  { orgId, projectId, unitId, node }: PlaceGiven,
  required: boolean,
): Effect.Effect<{ readonly scope?: Runtime.Place }, Refused> => {
  const given: ReadonlyArray<Runtime.Place> = [
    ...(orgId === undefined ? [] : [`org:${orgId}` as const]),
    ...(projectId === undefined ? [] : [`project:${projectId}` as const]),
    ...(unitId === undefined ? [] : [`unit:${unitId}` as const]),
    ...(node === undefined ? [] : ["node" as const]),
  ];
  const [scope, ...more] = given;
  if (more.length > 0 || (required && scope === undefined)) {
    const how = required ? "exactly one" : "at most one";
    return Effect.fail(
      refused(400, `Pass ${how} of \`orgId\`, \`projectId\`, \`unitId\` or \`node\`.`, {}),
    );
  }
  return Effect.succeed(scope === undefined ? {} : { scope });
};

/**
 * Adds a `next` naming the running servers a change saved for the next start left to restart; a
 * server that is not running starts with it anyway. Says nothing when the servers are unreadable.
 */
const restartNext = (api: V1, place: Scope, reason: Catalog.PendingRestartReason) =>
  Effect.fnUntraced(function* <A>(answer: { readonly result: A }) {
    const read =
      "unitId" in place
        ? Effect.map(api.catalog.getUnit({ params: place }), ({ unit }) => [unit])
        : Effect.map(api.catalog.listUnits({ params: place }), ({ units }) => units);
    const units = yield* Effect.orElseSucceed(ifReadable(read), () => Option.none());
    const waiting = Arr.filter(
      Option.getOrElse(units, () => []),
      (unit) => unit.config?.pendingRestartReasons.includes(reason) === true,
    );
    if (waiting.length === 0) return answer;
    const named = Arr.join(
      Arr.map(waiting, (unit) => `${unit.id} (${unit.name})`),
      ", ",
    );
    return {
      ...answer,
      next: `Saved. Restart to apply pending ${reason}: ${named}, with alloco_unit_power, action restart.`,
    };
  });

const listVariables = (api: V1, params: Scope) =>
  "projectId" in params
    ? api.catalog.listProjectVariables({ params })
    : api.catalog.listUnitVariables({ params });

const editVariables = (api: V1, params: Scope, payload: Catalog.VariableEdits) =>
  Effect.map(
    "projectId" in params
      ? api.catalog.editProjectVariables({ params, payload })
      : api.catalog.editUnitVariables({ params, payload }),
    withoutSecrets,
  );

const managedFileSummary = (file: Runtime.ManagedFile) => Struct.omit(file, ["content"]);

const managedFileGet = Effect.fn("Handlers.managedFileGet")(function* (
  api: V1,
  unitId: Ids.UnitId,
  fileId: Ids.ManagedFileId,
) {
  const list = yield* call(api.storage.listManagedFiles({ params: { unitId } }));
  const file = Arr.findFirst(list.files, (one) => one.id === fileId);
  if (Option.isNone(file)) {
    return yield* Effect.fail(refused(404, "Resource not found", { id: fileId }));
  }
  if (file.value.bytes > MAX_TEXT_CHARS || file.value.content.length > MAX_TEXT_CHARS) {
    return yield* Effect.fail(
      refused(413, "Managed file too large to read through a tool.", {
        detail: `${file.value.target} (${file.value.id}) holds ${file.value.bytes} bytes; at most ${MAX_TEXT_CHARS} are read through a tool. Use the CLI or panel to read larger managed files.`,
      }),
    );
  }
  return file.value;
});

const managedFilesEdit = (
  api: V1,
  unitId: Ids.UnitId,
  edit: Params<"alloco_managed_files_edit">["edit"],
): Effect.Effect<{ readonly result: ReturnType<typeof managedFileSummary> | null }, Refused> => {
  switch (edit.op) {
    case "create":
      return change(
        Effect.map(
          api.storage.createManagedFile({
            params: { unitId },
            payload: Struct.omit(edit, ["op"]),
          }),
          managedFileSummary,
        ),
      );
    case "update":
      if (edit.content === undefined && edit.executable === undefined) {
        return Effect.fail(refused(400, "Pass `content` or `executable`.", {}));
      }
      return change(
        Effect.map(
          api.storage.updateManagedFile({
            params: { unitId, fileId: edit.fileId },
            payload: Struct.omit(edit, ["op", "fileId"]),
          }),
          managedFileSummary,
        ),
      );
    case "delete":
      return change(
        emptied(
          api.storage.deleteManagedFile({
            params: { unitId, fileId: edit.fileId },
            query: { revision: edit.revision },
          }),
        ),
      );
  }
};

const filesEdit = (
  api: V1,
  unitId: Ids.UnitId,
  edit: Params<"alloco_files_edit">["edit"],
): Sent<Backups.OperationAccepted | null, V1["files"]["renameFile"]> => {
  const params = { unitId };
  switch (edit.op) {
    case "mkdir":
      return emptied(api.files.makeDirectory({ params, payload: Struct.omit(edit, ["op"]) }));
    case "rename":
      return api.files.renameFile({ params, payload: Struct.omit(edit, ["op"]) });
    case "delete":
      return api.files.deleteFile({ params, payload: Struct.omit(edit, ["op"]) });
    case "extract":
      return api.files.extractArchive({ params, payload: Struct.omit(edit, ["op"]) });
    case "compress":
      return api.files.compressArchive({ params, payload: Struct.omit(edit, ["op"]) });
  }
};

const portsEdit = (
  api: V1,
  unitId: Ids.UnitId,
  edit: Params<"alloco_ports_edit">["edit"],
): Sent<Catalog.UnitPort | null, V1["catalog"]["addPort"]> => {
  switch (edit.op) {
    case "add":
      return api.catalog.addPort({
        params: { unitId },
        payload: Struct.omit(edit, ["op"]),
      });
    case "update":
      return api.catalog.updatePort({
        params: { unitId, portId: edit.portId },
        payload: Struct.omit(edit, ["op", "portId"]),
      });
    case "remove":
      return emptied(api.catalog.removePort({ params: { unitId, portId: edit.portId } }));
  }
};

const domainsEdit = (
  api: V1,
  unitId: Ids.UnitId,
  edit: Params<"alloco_domains_edit">["edit"],
): Sent<Gateway.Domain | null, V1["gateway"]["claimDomain"]> => {
  switch (edit.op) {
    case "claim":
      return api.gateway.claimDomain({
        params: { unitId },
        payload: Struct.omit(edit, ["op"]),
      });
    case "update":
      return api.gateway.updateDomain({
        params: { unitId, domainId: edit.domainId },
        payload: Struct.omit(edit, ["op", "domainId"]),
      });
    case "retry":
      return api.gateway.retryDomain({ params: { unitId, domainId: edit.domainId } });
    case "verify":
      return api.gateway.verifyDomain({ params: { unitId, domainId: edit.domainId } });
    case "release":
      return emptied(api.gateway.releaseDomain({ params: { unitId, domainId: edit.domainId } }));
  }
};

/** {@link change} of a domain: its answer bounded, and `next` saying what it still waits for. */
const domainChange = (request: ReturnType<typeof domainsEdit>) =>
  Effect.map(change(request), ({ result: answered }) => {
    const result = answered === null ? null : boundedDomain(answered);
    const next = unverifiedAdvice(result);
    return { result, ...(next === undefined ? {} : { next }) };
  });

const domainVerificationEdit = (
  api: V1,
  orgId: Ids.OrgId,
  edit: Params<"alloco_domain_verification_edit">["edit"],
): Sent<Gateway.OrgDomainVerification | null, V1["gateway"]["setOrgDomainVerification"]> => {
  switch (edit.op) {
    case "set":
      return api.gateway.setOrgDomainVerification({
        params: { orgId },
        payload: Struct.omit(edit, ["op"]),
      });
    case "revoke_zone":
      return emptied(api.gateway.revokeProvenZone({ params: { orgId, zone: edit.zone } }));
  }
};

const integrationsEdit = (
  api: V1,
  orgId: Ids.OrgId,
  edit: Params<"alloco_integrations_edit">["edit"],
): Sent<Gateway.Integration | null, V1["gateway"]["updateIntegration"]> => {
  switch (edit.op) {
    case "create":
      return api.gateway.createIntegration({
        params: { orgId },
        payload: Struct.omit(edit, ["op"]),
      });
    case "update":
      return api.gateway.updateIntegration({
        params: { orgId, integrationId: edit.integrationId },
        payload: Struct.omit(edit, ["op", "integrationId"]),
      });
    case "test":
      return api.gateway.testIntegration({
        params: { orgId, integrationId: edit.integrationId },
      });
    case "delete":
      return emptied(
        api.gateway.deleteIntegration({
          params: { orgId, integrationId: edit.integrationId },
        }),
      );
  }
};

const volumeEdit = (
  api: V1,
  edit: Params<"alloco_volume_edit">["edit"],
): Sent<Runtime.Volume | null, V1["storage"]["deleteVolume"]> => {
  switch (edit.op) {
    case "create":
      return api.storage.createVolume({
        params: { projectId: edit.projectId },
        payload: Struct.omit(edit, ["op", "projectId"]),
      });
    case "cap":
      return api.storage.updateVolumeCap({
        params: { volumeId: edit.volumeId },
        payload: Struct.omit(edit, ["op", "volumeId"]),
      });
    case "delete":
      return emptied(
        api.storage.deleteVolume({
          params: { volumeId: edit.volumeId },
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

/** A unit change answers with the server as it was; after the wait, as it is. */
const unitAfter = (api: V1) => (answered: Catalog.UnitChange) =>
  Effect.map(api.catalog.getUnit({ params: { unitId: answered.unit.id } }), ({ unit }) => ({
    ...answered,
    unit,
  }));

const additionsOf = (texts: ReadonlyArray<string>) =>
  Effect.forEach(
    texts,
    (text) => {
      const addition = TokenExtension.parseAddition(text);
      return addition === undefined
        ? Effect.fail(
            refused(400, `Invalid grant \`${Printable.escape(text)}\`.`, {
              detail:
                TokenExtension.misplaced(text) ??
                "Each grant is `<permission>[:<id>]`: a permission ID as `missing` names it, such as `power.control`, and an org_, prj_ or unt_ ID, or none for the whole node. A permission is asked where it does something: `node.*`, `people.*` and `node.access` only on the whole node, `servers.create` on a project or above.",
            }),
          )
        : Effect.succeed(addition);
    },
    { concurrency: 1 },
  );

/** The calling credential's own token, unless the agent named one. */
const tokenOf = (api: V1, tokenId: Ids.TokenId | undefined) =>
  tokenId === undefined
    ? Effect.flatMap(call(api.auth.me()), (me) =>
        me.tokenId === null
          ? Effect.fail(
              refused(400, "This MCP server runs on a person's session, not a token.", {
                detail: "Pass the `tokenId` of the token to extend.",
              }),
            )
          : Effect.succeed(me.tokenId),
      )
    : Effect.succeed(tokenId);

const extendUrl = Effect.fn("Handlers.extendUrl")(function* (
  api: V1,
  origin: Effect.Effect<string>,
  { add, reason, tokenId }: Params<"alloco_token_extend_url">,
) {
  const additions = yield* additionsOf(add);
  const token = yield* tokenOf(api, tokenId);
  const reached = yield* origin;
  const url = TokenExtension.build(
    { tokenId: token, add: additions, reason: reason ?? null },
    reached,
  );
  if (url === undefined) {
    return yield* Effect.fail(
      refused(
        400,
        TokenExtension.fitsOneLink(additions)
          ? "These grants make no valid link."
          : `Ask for at most ${TokenExtension.MAX_ADDITIONS} permissions at once.`,
        {},
      ),
    );
  }
  return {
    url,
    next: "Ask the token's owner to review the permissions at this link. Retry after approval.",
  };
});

const handlers = (api: V1, origin: Effect.Effect<string>) =>
  tools.toLayer({
    alloco_overview: () => call(overview(api)),
    alloco_recipes_list: ({ orgId }) =>
      call(
        Effect.map(
          api.catalog.listRecipes({ query: orgId === undefined ? {} : { organisationId: orgId } }),
          (list) => ({ recipes: Arr.map(list.recipes, recipeSummary) }),
        ),
      ),
    alloco_recipe_get: ({ recipeId, revisionId }) => call(recipeDetail(api, recipeId, revisionId)),
    alloco_project_create: ({ orgId, ...payload }) =>
      change(api.catalog.createProject({ params: { orgId }, payload })),
    alloco_org_create: (payload) => change(api.access.createOrganisation({ payload })),
    alloco_org_budget: ({ orgId, ...payload }) =>
      change(api.access.setBudget({ params: { orgId }, payload })),
    alloco_port_ranges_list: ({ orgId }) =>
      call(
        Effect.map(api.access.getOrganisation({ params: { orgId } }), ({ organisation }) => ({
          ranges: organisation.portRanges,
          revision: organisation.revision,
        })),
      ),
    alloco_port_ranges_set: ({ orgId, ...payload }) =>
      change(api.access.setPortRanges({ params: { orgId }, payload })),
    alloco_unit_get: ({ unitId }) => call(unitDetail(api, unitId)),
    alloco_unit_power: ({ unitId, action }) => change(powerOf(api, action)({ params: { unitId } })),
    alloco_console_send: ({ unitId, command }) =>
      change(api.console.sendConsoleCommand({ params: { unitId }, payload: { command } })),
    alloco_console_output: (params) => call(consoleOf(api, params)),
    alloco_unit_exec: ({ unitId, timeoutMs, maxOutputBytes, raw, ...payload }) =>
      change(
        Effect.map(
          api.console.execInUnit({
            params: { unitId },
            payload: {
              ...payload,
              timeoutMs: timeoutMs ?? EXEC_MS.default,
              maxOutputBytes: maxOutputBytes ?? MAX_TEXT_CHARS / 2,
            },
          }),
          (result) => ({
            ...result,
            stdout: plain(raw)(result.stdout),
            stderr: plain(raw)(result.stderr),
          }),
        ),
      ),
    alloco_unit_runs: ({ unitId, ...query }) =>
      call(api.runtime.listUnitRuns({ params: { unitId }, query })),
    alloco_run_logs: (params) => call(runLogsOf(api, params)),
    alloco_access_log: (params) => call(accessLogOf(api, params)),
    alloco_unit_metrics: (params) => call(metricsOf(api, params)),
    alloco_files_list: ({ unitId, path }) =>
      call(api.files.listFiles({ params: { unitId }, query: { path } })),
    alloco_files_read: ({ unitId, path, includeSecrets }) =>
      readFile(api, unitId, path, includeSecrets === true),
    alloco_files_search: ({ unitId, path, query, caseSensitive, limit, includeSecrets }) =>
      searchFile(
        api,
        unitId,
        path,
        {
          query,
          ...(caseSensitive === undefined ? {} : { caseSensitive }),
          ...(limit === undefined ? {} : { limit }),
        },
        includeSecrets === true,
      ),
    alloco_files_write: ({ unitId, path, version, content, encoding }) =>
      Effect.flatMap(bytesOf(content, encoding), (bytes) =>
        change(
          Effect.map(
            api.files.writeFile({
              params: { unitId },
              ...(version === "new"
                ? { query: { path, createOnly: true }, headers: {} }
                : { query: { path }, headers: { "if-match": version } }),
              payload: bytes,
            }),
            (written) => ({ path, bytes: bytes.length, version: written.version }),
          ),
        ),
      ),
    alloco_files_edit: ({ unitId, edit, waitMs }) =>
      awaited(api, waitMs, filesEdit(api, unitId, edit)),
    alloco_managed_files_list: ({ unitId }) =>
      call(
        Effect.map(api.storage.listManagedFiles({ params: { unitId } }), (list) => ({
          files: Arr.map(list.files, managedFileSummary),
        })),
      ),
    alloco_managed_file_get: ({ unitId, fileId }) => managedFileGet(api, unitId, fileId),
    alloco_managed_files_edit: ({ unitId, edit }) =>
      Effect.flatMap(managedFilesEdit(api, unitId, edit), restartNext(api, { unitId }, "files")),
    alloco_unit_create: ({ projectId, waitMs, ...payload }) =>
      awaited(api, waitMs, api.catalog.createUnit({ params: { projectId }, payload }), {
        reread: unitAfter(api),
      }),
    alloco_unit_edit: ({ unitId, waitMs, ...payload }) =>
      awaited(api, waitMs, api.catalog.updateUnit({ params: { unitId }, payload }), {
        reread: unitAfter(api),
      }),
    alloco_unit_delete: ({ unitId, waitMs }) =>
      awaited(api, waitMs, api.catalog.deleteUnit({ params: { unitId } })),
    alloco_unit_recipe: ({ unitId, phase, waitMs }) =>
      awaited(api, waitMs, recipeOf(api, phase)({ params: { unitId } })),
    alloco_unit_redeploy: ({ unitId, waitMs, ...payload }) =>
      awaited(api, waitMs, api.runtime.redeployUnit({ params: { unitId }, payload })),
    alloco_variables_list: (scope) =>
      Effect.flatMap(scopeOf(scope), (resolved) =>
        call(
          Effect.map(listVariables(api, resolved), (list) => ({
            variables: withoutSecrets(list.variables),
          })),
        ),
      ),
    alloco_variables_edit: ({ edits, ...scope }) =>
      Effect.flatMap(scopeOf(scope), (resolved) =>
        Effect.flatMap(
          change(editVariables(api, resolved, { edits })),
          restartNext(api, resolved, "variables"),
        ),
      ),
    alloco_ports_edit: ({ unitId, edit }) =>
      Effect.flatMap(change(portsEdit(api, unitId, edit)), restartNext(api, { unitId }, "ports")),
    alloco_domains_edit: ({ unitId, edit }) => domainChange(domainsEdit(api, unitId, edit)),
    alloco_domain_verification_get: ({ orgId }) =>
      call(api.gateway.getOrgDomainVerification({ params: { orgId } })),
    alloco_domain_verification_edit: ({ orgId, edit }) =>
      change(domainVerificationEdit(api, orgId, edit)),
    alloco_integrations_list: ({ orgId }) =>
      call(
        Effect.map(api.gateway.listIntegrations({ params: { orgId } }), (list) => ({
          integrations: list.integrations,
        })),
      ),
    alloco_integrations_edit: ({ orgId, edit }) => change(integrationsEdit(api, orgId, edit)),
    alloco_volumes_list: ({ projectId }) =>
      call(
        Effect.map(api.storage.listVolumes({ params: { projectId } }), (list) => ({
          volumes: list.volumes,
        })),
      ),
    alloco_volume_edit: ({ edit }) => change(volumeEdit(api, edit)),
    alloco_operations_list: ({ orgId, projectId, unitId, node, ...query }) =>
      Effect.flatMap(placeOf({ orgId, projectId, unitId, node }, false), (place) =>
        call(api.operations.listOperations({ query: { ...query, ...place } })),
      ),
    alloco_operation_get: ({ operationId, logAfter, raw }) =>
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
              operationLogOf(raw),
            ),
          },
          { concurrency: 2 },
        ),
      ),
    alloco_operation_recover: ({ operationId, decision, waitMs }) =>
      awaited(
        api,
        waitMs,
        api.operations.recoverOperation({ params: { operationId }, payload: { decision } }),
        {
          reread: (_recovered, operation) => Effect.succeed(operation),
          stops: decision === "abandon",
        },
      ),
    alloco_operation_cancel: ({ operationId, waitMs }) =>
      awaited(api, waitMs, api.operations.cancelOperation({ params: { operationId } }), {
        reread: (_asked, operation) => Effect.succeed(operation),
        stops: true,
      }),
    alloco_backups_list: ({ projectId }) =>
      call(api.backups.listBackups({ params: { projectId } })),
    alloco_backup_restore: ({ backupId, waitMs, ...payload }) =>
      awaited(api, waitMs, api.backups.restoreBackup({ params: { backupId }, payload })),
    alloco_backup_create: ({ volumeId, waitMs }) =>
      awaited(api, waitMs, api.backups.backUpVolume({ params: { volumeId }, query: {} })),
    alloco_backup_delete: ({ backupId }) =>
      change(emptied(api.backups.deleteBackup({ params: { backupId } }))),
    alloco_build_create: ({ projectId, waitMs, ...payload }) =>
      awaited(api, waitMs, api.builds.createBuild({ params: { projectId }, payload })),
    alloco_builds_list: ({ projectId, limit, deployable, ...query }) =>
      call(
        api.builds.listBuilds({
          params: { projectId },
          query: {
            ...(deployable === true ? { deployable } : {}),
            ...query,
            limit: limit ?? BUILD_PAGE,
          },
        }),
      ),
    alloco_build_get: ({ buildId }) =>
      call(Effect.map(api.builds.getBuild({ params: { buildId } }), (snapshot) => snapshot.build)),
    alloco_build_log: (params) => call(buildLogOf(api, params)),
    alloco_build_cancel: ({ buildId, waitMs }) =>
      awaited(api, waitMs, api.builds.cancelBuild({ params: { buildId } }), {
        reread: () =>
          Effect.map(api.builds.getBuild({ params: { buildId } }), (read) => read.build),
        stops: true,
      }),
    alloco_history_list: ({ orgId, projectId, unitId, node, ...query }) =>
      Effect.flatMap(placeOf({ orgId, projectId, unitId, node }, true), (place) =>
        Option.match(Option.fromUndefinedOr(place.scope), {
          onNone: () => Effect.die("placeOf requires a place"),
          onSome: (scope) => call(api.history.listHistory({ query: { ...query, scope } })),
        }),
      ),
    alloco_people_list: () => call(api.system.listPeople()),
    alloco_members_list: (query) => call(api.access.listMemberships({ query })),
    alloco_member_grant: (payload) => change(api.access.grantMembership({ payload })),
    alloco_member_update: ({ membershipId, ...payload }) =>
      change(api.access.updateMembership({ params: { membershipId }, payload })),
    alloco_member_remove: (params) => change(emptied(api.access.removeMembership({ params }))),
    alloco_invites_list: (place) =>
      Effect.flatMap(accessHome(place), (home) =>
        call(
          home === Access.NODE_SCOPE
            ? api.access.listNodeInvites()
            : api.access.listInvites({ params: { orgId: home } }),
        ),
      ),
    alloco_invite_create: (payload) =>
      Effect.map(call(api.access.createInvite({ payload })), (result) => ({
        result,
        next: "The invite code is shown only once. Share it privately with the intended recipient.",
      })),
    alloco_invite_withdraw: (params) => change(emptied(api.access.withdrawInvite({ params }))),
    alloco_roles_list: (place) =>
      Effect.flatMap(accessHome(place), (home) =>
        call(
          home === Access.NODE_SCOPE
            ? api.access.listNodeRoles()
            : api.access.listRoles({ params: { orgId: home } }),
        ),
      ),
    alloco_role_create: ({ orgId, ...payload }) =>
      change(api.access.createRole({ params: { orgId }, payload })),
    alloco_role_duplicate: ({ orgId, roleId, ...payload }) =>
      change(api.access.duplicateRole({ params: { orgId, roleId }, payload })),
    alloco_role_update: ({ orgId, roleId, ...payload }) =>
      change(api.access.updateRole({ params: { orgId, roleId }, payload })),
    alloco_role_delete: (params) => change(emptied(api.access.deleteRole({ params }))),
    alloco_shares_list: (params) => call(api.access.listShares({ params })),
    alloco_share_create: (payload) => change(api.access.createShare({ payload })),
    alloco_share_revoke: (params) => change(emptied(api.access.revokeShare({ params }))),
    alloco_capabilities_check: ({ checks }) => call(api.access.check({ payload: { checks } })),
    alloco_token_extend_url: (params) => extendUrl(api, origin, params),
    alloco_node_status: () => call(api.health.nodeStatus()),
    alloco_node_health: () =>
      call(api.catalog.getNodeHealth()).pipe(
        Effect.mapError((failure) =>
          failure.status === 403 ? { ...failure, hint: `${failure.hint} ${REPORT_HINT}` } : failure,
        ),
      ),
    alloco_system_builds_get: () => call(api.system.getBuildSettings()),
    alloco_system_builds_set: (payload) => change(api.system.updateBuildSettings({ payload })),
    alloco_system_domains_get: () => call(api.gateway.getDomainSettings()),
    alloco_system_domains_set: (payload) => change(api.gateway.updateDomainSettings({ payload })),
    alloco_alerts_list: ({ state, limit, orgId, projectId, unitId, node, ...query }) =>
      Effect.flatMap(placeOf({ orgId, projectId, unitId, node }, false), (place) =>
        call(
          api.alerts.listAlerts({
            query: {
              ...query,
              ...place,
              ...(state === "all" ? {} : { state: state ?? "open" }),
              limit: limit ?? ALERT_PAGE.default,
            },
          }),
        ),
      ),
    alloco_alert_update: ({ alertId, action }) =>
      change(
        action === "acknowledge"
          ? api.alerts.acknowledgeAlert({ params: { alertId } })
          : api.alerts.resolveAlert({ params: { alertId } }),
      ),
    alloco_system_settings_get: () => call(api.system.getNodeSettings()),
    alloco_system_settings_set: (payload) =>
      Effect.map(change(api.system.updateNodeSettings({ payload })), (answer) =>
        answer.result.pendingRestart.length === 0
          ? answer
          : {
              ...answer,
              next: answer.result.restart.supported
                ? `Saved. ${answer.result.pendingRestart.join(", ")} apply on restart: call alloco_system_restart when a short outage is fine.`
                : `Saved. ${answer.result.pendingRestart.join(", ")} apply once the node container restarts on the host: ${answer.result.restart.unsupportedReason ?? ""}`.trim(),
            },
      ),
    alloco_system_restart: () =>
      Effect.map(change(api.system.restartSystem()), (answer) => ({
        ...answer,
        next: "The node is restarting and will not answer for up to a minute. Then call alloco_system_settings_get: an empty pendingRestart means the settings apply. If it rolled back, the node runs as before and pendingRestart still lists them.",
      })),
    alloco_system_starts_get: () => call(api.system.getStartSettings()),
    alloco_system_starts_set: (payload) => change(api.system.updateStartSettings({ payload })),
  });

/** The tools over `api`, a client of the node at `origin`, or the one each request reached. */
export const layer = (
  api: V1,
  origin: string | Effect.Effect<string>,
  caller: MissingRights.Caller = "token",
) => {
  const reached = Predicate.isString(origin) ? Effect.succeed(origin) : origin;
  return Layer.provide(
    handlers(api, reached),
    Layer.mergeAll(Layer.succeed(NodeOrigin)(reached), Layer.succeed(Caller)(caller)),
  );
};
