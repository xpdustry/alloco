import * as NodeUtil from "node:util";

import { Access, type Api, type Catalog, Ids, Refusals, Runtime } from "@alloco/contract";
import { MissingRights } from "@alloco/contract/pure";
import { Tool } from "effect/ai";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { HttpApiClient } from "effect/http-api";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

/** Most characters of text (logs, file contents, recipe YAML) one tool result carries. */
export const MAX_TEXT_CHARS = 131_072;
/** Requests one access log read returns, by default and at most: whole, clipped lines fit `MAX_TEXT_CHARS`. */
export const ACCESS_LOG_PAGE = { default: 50, max: 100 } as const;
/** Most console lines one read returns. */
export const MAX_LOG_LINES = 500;
/** Points per metric series returned by default, and at most. */
export const METRIC_POINTS = { default: 60, max: 360 } as const;
/** Builds returned by default. */
export const BUILD_PAGE = 20;
/** Alerts one read returns by default, and at most. */
export const ALERT_PAGE = { default: 20, max: 50 } as const;
/** Most records one domain check reports, and most characters of each one's value or error. */
export const CHECK_BOUNDS = { records: 16, chars: 300 } as const;
/**
 * How long a tool waits for the operation it started, by default and at most. MCP clients commonly
 * give up on a call after a minute.
 */
const WAIT_MS = { default: 10_000, max: 55_000 } as const;
/** How long a command may run, by default and at most, within the minute MCP clients wait. */
export const EXEC_MS = { default: 30_000, max: WAIT_MS.max } as const;

export const changed = <S extends Schema.Top>(result: S) =>
  Schema.Struct({ result, next: Schema.optionalKey(Schema.String) });

const WaitMs = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: WAIT_MS.max })).annotate({
  description: `How long to wait in milliseconds (default ${WAIT_MS.default}, max ${WAIT_MS.max}, 0 to return immediately). Timing out does not cancel the operation.`,
});

/** Parameters of a change that runs as an operation. */
export const awaitable = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.Struct({ ...fields, waitMs: Schema.optionalKey(WaitMs) });

export const started = <S extends Schema.Top>(result: S) =>
  Schema.Struct({
    ...changed(result).fields,
    operation: Schema.optionalKey(Runtime.Operation),
  });

export const WAITS = "Waits up to `waitMs`. Returns the last observed `operation` if available.";

const Refused = Schema.Struct({
  status: Schema.Int,
  title: Schema.String,
  hint: Schema.String,
  missing: Schema.optionalKey(Schema.Array(Access.MissingRight)),
  extendUrl: Schema.optionalKey(Schema.String),
  problem: Schema.Record(Schema.String, Schema.Unknown),
});
export type Refused = typeof Refused.Type;

export const READS = Context.make(Tool.Readonly, true).pipe(
  Context.add(Tool.Destructive, false),
  Context.add(Tool.Idempotent, true),
  Context.add(Tool.OpenWorld, false),
);

export const writes = (options: { readonly destructive: boolean; readonly idempotent: boolean }) =>
  Context.make(Tool.Destructive, options.destructive).pipe(
    Context.add(Tool.Idempotent, options.idempotent),
    Context.add(Tool.OpenWorld, false),
  );

export const CREATES = writes({ destructive: false, idempotent: false });
export const CHANGES = writes({ destructive: true, idempotent: false });
export const REMOVES = writes({ destructive: true, idempotent: true });

export const limitUpTo = (maximum: number, what: string) =>
  Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum })).annotate({
      description: `Max ${what} to return (1-${maximum}).`,
    }),
  );

export const OrgId = Ids.OrgId.annotate({ description: "Organisation ID (like org_k7m4t9)." });
export const UnitId = Ids.UnitId.annotate({ description: "Unit ID (like unt_k7m4t9)." });
export const ProjectId = Ids.ProjectId.annotate({ description: "Project ID (like prj_k7m4t9)." });
export const OperationId = Ids.OperationId.annotate({
  description: "Operation ID (like op_k7m4t9).",
});
export const VolumeId = Ids.VolumeId.annotate({ description: "Volume ID (like vol_k7m4t9)." });
export const BuildId = Ids.BuildId.annotate({ description: "Build ID (like bld_k7m4t9)." });
export const BackupId = Ids.BackupId.annotate({ description: "Backup ID (like bak_k7m4t9)." });
export const RecipeId = Ids.RecipeId.annotate({ description: "Recipe ID (like rcp_k7m4t9)." });
export const RunId = Ids.RunId.annotate({ description: "Run ID (run_...) from alloco_unit_runs." });
export const PortId = Ids.PortId.annotate({
  description: "Port ID (prt_...) from alloco_unit_get.",
});
export const DomainId = Ids.DomainClaimId.annotate({
  description: "Domain ID (dom_...) from alloco_unit_get.",
});
export const ManagedFileId = Ids.ManagedFileId.annotate({
  description: "Managed file ID (mfl_...) from alloco_managed_files_list.",
});

export const UnitParams = { unitId: UnitId };

/** Process output reaches agents as plain text: colours and cursor moves only cost tokens. */
export const RawParams = {
  raw: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Keep ANSI escape codes (colours, cursor moves) in the output. By default they are stripped.",
    }),
  ),
};

/** Where a list looks, as the other tools name it: one of these IDs, or `node`. */
export const PlaceParams = {
  orgId: Schema.optionalKey(
    OrgId.annotate({
      description: "Include this organisation, its projects and their servers (e.g. org_k7m4t9).",
    }),
  ),
  projectId: Schema.optionalKey(
    ProjectId.annotate({ description: "Include this project and its servers (e.g. prj_k7m4t9)." }),
  ),
  unitId: Schema.optionalKey(UnitId),
  node: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description: "Only node-level entries. Without `node.read` the list is empty.",
    }),
  ),
};
export const AT_MOST_ONE_PLACE =
  "Pass at most one of `orgId`, `projectId`, `unitId` or `node: true`";

/** What a node-wide tool needs: a permission on `node`, held by a token and its owner alike. */
export const needsNode = (permission: Access.Permission) =>
  `Needs \`${permission}\` on the node, held by both the token and its owner.`;

export const op = <const O extends string, F extends Schema.Struct.Fields>(name: O, fields: F) =>
  Schema.Struct({ op: Schema.Literal(name), ...fields });

/**
 * What a tool says of an argument it does not take, beside where it was: the arguments it does.
 * Never the value, which may be a secret sent under the wrong name.
 */
const unknownArgument = (name: string, known: ReadonlyArray<string>) =>
  known.length === 0
    ? `Unknown argument: ${name} takes none`
    : `Unknown argument: ${name} takes ${known.join(", ")}`;

/**
 * A tool that refuses any argument it does not take, nested ones included: a misspelled filter
 * would otherwise be dropped and answer as if it was not sent. Its input schema says so with
 * `additionalProperties: false` (Effect's strict mode).
 */
export const tool = <
  Name extends string,
  S extends Schema.Top,
  P extends Schema.Struct<Schema.Struct.Fields>,
>(
  name: Name,
  annotations: Context.Context<never>,
  options: { readonly description: string; readonly parameters: P; readonly success: S },
) =>
  Tool.make(name, {
    ...options,
    parameters: options.parameters.annotate({
      messageUnexpectedKey: unknownArgument(name, Object.keys(options.parameters.fields)),
    }),
    failure: Refused,
  })
    .annotateMerge(annotations)
    .annotate(Tool.Strict, true);

/** A tool that takes no argument, and refuses any: Effect's own `EmptyParams`, saying so in words. */
export const bare = <Name extends string, S extends Schema.Top>(
  name: Name,
  annotations: Context.Context<never>,
  options: { readonly description: string; readonly success: S },
) =>
  Tool.make(name, {
    ...options,
    parameters: Schema.Record(
      Schema.String,
      Schema.Never.annotate({ message: unknownArgument(name, []) }),
    ),
    failure: Refused,
  })
    .annotateMerge(annotations)
    .annotate(Tool.Strict, true);

export type V1 = HttpApiClient.ForApi<typeof Api>;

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

export const refused = (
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
export const NodeOrigin = Context.Reference<Effect.Effect<string>>(
  "alloco/mcp/Handlers/NodeOrigin",
  {
    defaultValue: () => Effect.succeed(""),
  },
);

/** Who the tools call as, set by {@link layer}: a token, or a person's session (`--unsafe-person-session`). */
export const Caller = Context.Reference<MissingRights.Caller>("alloco/mcp/Handlers/Caller", {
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

export const call = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.catch(request, (error) => Effect.flatMap(refusalOf(error), Effect.fail));

/** `None` when the node refuses the caller this read; any other failure stays one. */
export const ifReadable = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.catchIf(
    Effect.asSome(request),
    (error) => Predicate.isTagged(error, "Forbidden") || Predicate.isTagged(error, "NotFound"),
    () => Effect.succeedNone,
  );

export const change = <A, E, R>(request: Effect.Effect<A, E, R>) =>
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
export const awaited = Effect.fn("Handlers.awaited")(function* <A, E, R, E2 = never, R2 = never>(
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
export type Sent<
  A,
  Endpoint extends (...args: never) => Effect.Effect<unknown, unknown>,
> = Effect.Effect<A, Failure<Endpoint>>;

/** An empty `204` answers `null`, so a change always carries a `result`. */
export const emptied = <E, R>(request: Effect.Effect<void, E, R>): Effect.Effect<null, E, R> =>
  Effect.as(request, null);

/** How many of `texts`, from the first, fit in `budget` characters; at least one. */
export const fitting = (texts: ReadonlyArray<string>, budget = MAX_TEXT_CHARS) => {
  let used = 0;
  for (const [index, text] of texts.entries()) {
    used += text.length;
    if (used > budget) return Math.max(index, 1);
  }
  return texts.length;
};

/** Strips ANSI/VT escape codes from process output unless the agent asked for it `raw`. */
export const plain = (raw: boolean | undefined) =>
  raw === true ? (text: string) => text : NodeUtil.stripVTControlCharacters;

export const tail = (text: string, budget: number) =>
  text.length <= budget
    ? text
    : `[${text.length - budget} earlier characters cut]\n${text.slice(text.length - budget)}`;

export type Scope = { readonly projectId: Ids.ProjectId } | { readonly unitId: Ids.UnitId };

/** Where a list looks, as `alloco_history_list` and the other lists take it. */
interface PlaceGiven {
  readonly orgId: Ids.OrgId | undefined;
  readonly projectId: Ids.ProjectId | undefined;
  readonly unitId: Ids.UnitId | undefined;
  readonly node: true | undefined;
}

/** The place one of a list's IDs names, or `node`; none when none was given. */
export const placeOf = (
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
export const restartNext = (api: V1, place: Scope, reason: Catalog.PendingRestartReason) =>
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
