import { Access, Events, Ids, OperationSteps, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { type SqlError, type Statement } from "effect/sql";

import type { Forbidden } from "#access/AccessErrors.ts";
import { Authorizer, type ReadFailure, type Seen, type Viewer } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";

import * as Journal from "./Journal.ts";
import * as Lifecycle from "./OperationLifecycle.ts";

interface ListFilter {
  readonly scope?: Runtime.Place | undefined;
  readonly state?: Events.OperationState | undefined;
  readonly before?: Ids.OperationId | undefined;
  readonly limit: number;
}

export interface Page<A, Id> {
  readonly items: ReadonlyArray<A>;
  readonly nextBefore: Id | null;
}

type OneFailure = ReadFailure<Forbidden | NotFound>;

interface Shape {
  /** Lists operations visible to the caller under `filter.scope` (or across the node if omitted), newest first. */
  readonly list: (
    principal: PrincipalLoader.Principal,
    filter: ListFilter,
  ) => Effect.Effect<Seen<Page<Runtime.Operation, Ids.OperationId>>, ReadFailure>;
  /** Returns one operation if the caller started it or can read its scope; otherwise fails with `NotFound`. */
  readonly get: (
    principal: PrincipalLoader.Principal,
    operation: Ids.OperationId,
  ) => Effect.Effect<Seen<Runtime.Operation>, OneFailure>;
  /**
   * Returns worker step output after cursor `after` (`<step>:<attempt>`) to whoever reads the logs
   * of the operation's scope: having started it is not enough.
   */
  readonly log: (
    principal: PrincipalLoader.Principal,
    operation: Ids.OperationId,
    after: Runtime.OperationOutputCursor | undefined,
  ) => Effect.Effect<Seen<Omit<Runtime.OperationLog, "cursor">>, OneFailure>;
}

export class OperationQueries extends Context.Service<OperationQueries, Shape>()(
  "alloco/ops/OperationQueries",
) {}

const isTenantScope = Schema.is(Access.TenantScope);

const ProjectRow = Schema.Struct({ project_id: Ids.ProjectId });
const OrgRow = Schema.Struct({ organisation_id: Ids.OrgId });

/** The project of a deleted unit: what stands in for it wherever its own rights are weighed. */
export const deletedUnitProject = (unit: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`SELECT project_id FROM unit WHERE id = ${unit} AND deleted_at IS NOT NULL`.pipe(
      Rows.oneOption(ProjectRow),
    ),
  );

const deletedProjectOrg = (project: Ids.ProjectId) =>
  ReadSql.use((sql) =>
    sql`SELECT organisation_id FROM project WHERE id = ${project} AND deleted_at IS NOT NULL`.pipe(
      Rows.oneOption(OrgRow),
    ),
  );

/**
 * The live place a scope's operations are weighed on: a deleted server's project, a deleted
 * project's organisation, and the place itself while it stands.
 */
const liveScopeOf = (
  scope: Access.TenantScope,
): Effect.Effect<Access.TenantScope, SqlError.SqlError, ReadSql> => {
  const place = Access.parseScope(scope);
  if (place.kind === "unit") {
    return Effect.flatMap(deletedUnitProject(place.id), (deleted) =>
      Option.isSome(deleted)
        ? liveScopeOf(Access.projectScope(deleted.value.project_id))
        : Effect.succeed(scope),
    );
  }
  if (place.kind !== "project") return Effect.succeed(scope);
  return Effect.map(deletedProjectOrg(place.id), (deleted) =>
    Option.isSome(deleted) ? Access.orgScope(deleted.value.organisation_id) : scope,
  );
};

/**
 * Checks whether `viewer` may read operations on `scope`: `node.operations.read` for `"node"`,
 * `power.read` for live units, and `config.read` for projects and organisations. A deleted unit's
 * or project's are weighed on the live place above it.
 */
export const readsOperationsOn = (
  viewer: Viewer,
  scope: string,
): Effect.Effect<boolean, SqlError.SqlError, ReadSql> => {
  if (!isTenantScope(scope)) {
    return scope === "node"
      ? allows(viewer.decide({ action: "node.operations.read", targets: {} }))
      : Effect.succeed(false);
  }
  return Effect.flatMap(liveScopeOf(scope), (live) => {
    const place = Access.parseScope(live);
    return allows(
      place.kind === "unit"
        ? viewer.decide({ action: "power.read", targets: { unit: place.id } })
        : viewer.decide({ action: "config.read", targets: { scope: live } }),
    );
  });
};

/**
 * Fails unless `viewer` reads the worker logs of operations on `scope`, which print what the place
 * holds: reading the node's operations for the node's, and `config.read` on a tenant's place, which
 * brings reading its operations with it. Having started an operation opens none of them. A deleted
 * place's are weighed on the live one above it, as its operations are.
 */
const requireLogsOn = (viewer: Viewer, scope: string) =>
  isTenantScope(scope)
    ? Effect.flatMap(liveScopeOf(scope), (live) => viewer.require("config.read", { scope: live }))
    : viewer.require("node.operations.read", {});

const readsLogsOn = (viewer: Viewer, scope: string) =>
  requireLogsOn(viewer, scope).pipe(
    Effect.as(true),
    Effect.catchTags({
      Forbidden: () => Effect.succeed(false),
      NotFound: () => Effect.succeed(false),
    }),
  );

const allows = <E>(decision: Effect.Effect<Access.CapabilityDecision, E>) =>
  Effect.map(decision, (decided) => decided.status === "allow");

const ScopeRow = Schema.Struct({ scope: Schema.String });
const encodeScopes = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const IdRow = Schema.Struct({ id: Ids.OperationId });
const CursorRow = Schema.Struct({ at: Schema.Int, tie: Schema.Union([Schema.Int, Schema.String]) });

/** Enumerates all scopes (including deleted projects and units) under `place` so queries stay bounded by catalog size. */
export const scopesWithin = Effect.fn("OperationQueries.scopesWithin")(function* (
  place: Runtime.Place | undefined,
): Effect.fn.Return<ReadonlyArray<string>, SqlError.SqlError, ReadSql> {
  const sql = yield* ReadSql;
  if (place === undefined) {
    const rows = yield* sql`
      SELECT 'org:' || id AS scope FROM organisation
      UNION ALL SELECT 'project:' || id FROM project
      UNION ALL SELECT 'unit:' || id FROM unit
    `.pipe(Rows.all(ScopeRow));
    return ["node", ...Arr.map(rows, (row) => row.scope)];
  }
  const parsed = Access.parseScope(place);
  switch (parsed.kind) {
    case "node":
    case "unit":
      return [place];
    case "project": {
      const rows = yield* sql`
        SELECT 'unit:' || id AS scope FROM unit WHERE project_id = ${parsed.id}
      `.pipe(Rows.all(ScopeRow));
      return [place, ...Arr.map(rows, (row) => row.scope)];
    }
    case "org": {
      const rows = yield* sql`
        SELECT 'project:' || id AS scope FROM project WHERE organisation_id = ${parsed.id}
        UNION ALL
        SELECT 'unit:' || u.id AS scope FROM unit u JOIN project p ON p.id = u.project_id
        WHERE p.organisation_id = ${parsed.id}
      `.pipe(Rows.all(ScopeRow));
      return [place, ...Arr.map(rows, (row) => row.scope)];
    }
  }
});

/**
 * Paginates rows across scopes visible to `viewer` under `place`, passing allowed scopes as JSON
 * so `load` reads at most `limit` rows per scope via index.
 */
export const scopedPage = Effect.fn("OperationQueries.scopedPage")(function* <
  Row extends { readonly id: unknown },
  E,
  R,
>(
  viewer: Viewer,
  place: Runtime.Place | undefined,
  load: (allowedJson: string, limit: number) => Effect.Effect<ReadonlyArray<Row>, E, R>,
  limit: number,
  /** Further scopes the caller already found `viewer` may read, paged with the rest. */
  also: ReadonlyArray<string> = [],
): Effect.fn.Return<Page<Row, Row["id"]>, E | SqlError.SqlError, R | ReadSql> {
  const allowed: Array<string> = [];
  for (const scope of yield* scopesWithin(place)) {
    if (yield* readsOperationsOn(viewer, scope)) allowed.push(scope);
  }
  return yield* pageOver([...allowed, ...also], load, limit);
});

/** Paginates rows across `allowed` scopes, as `scopedPage` does once it found them. */
export const pageOver = Effect.fn("OperationQueries.pageOver")(function* <
  Row extends { readonly id: unknown },
  E,
  R,
>(
  allowed: ReadonlyArray<string>,
  load: (allowedJson: string, limit: number) => Effect.Effect<ReadonlyArray<Row>, E, R>,
  limit: number,
): Effect.fn.Return<Page<Row, Row["id"]>, E, R> {
  if (allowed.length === 0) return { items: [], nextBefore: null };
  const allowedJson = yield* Effect.orDie(encodeScopes(allowed));
  const rows = yield* load(allowedJson, limit + 1);
  const hasMore = rows.length > limit;
  const items = hasMore ? Arr.take(rows, limit) : rows;
  const last = Arr.last(items);
  return {
    items,
    nextBefore: hasMore && Option.isSome(last) ? last.value.id : null,
  };
});

export interface Filed {
  readonly table: "operation" | "history_entry" | "alert";
  readonly scope: "scope" | "place";
  readonly at: "created_at" | "at" | "raised_at";
  /** Orders rows of the same millisecond: `seq` keeps the order they were written in. */
  readonly tie: "id" | "seq";
}

const OPERATIONS: Filed = { table: "operation", scope: "scope", at: "created_at", tie: "id" };

/**
 * Builds a correlated subquery selecting the newest `limit` row IDs per allowed scope past
 * `before` via the `(scope, at, tie)` index. Returns `None` if `before` is unreadable or purged.
 */
export const newestPerScope = Effect.fn("OperationQueries.newestPerScope")(function* (
  of: Filed,
  allowedJson: string,
  before: string | undefined,
  where: Statement.Fragment,
  limit: number,
  visible?: Statement.Fragment,
) {
  const sql = yield* ReadSql;
  const table = sql.literal(of.table);
  const scope = sql.literal(of.scope);
  const at = sql.literal(of.at);
  const tie = sql.literal(of.tie);
  const cursor =
    before === undefined
      ? undefined
      : yield* sql`
          SELECT ${at} AS at, ${tie} AS tie FROM ${table} i
          WHERE id = ${before} AND ${scope} IN (SELECT value FROM json_each(${allowedJson}))
            AND ${visible ?? sql`1 = 1`}
        `.pipe(Rows.oneOption(CursorRow));
  if (cursor !== undefined && Option.isNone(cursor)) return Option.none<Statement.Fragment>();
  return Option.some(sql`
    SELECT i.id FROM ${table} i
    WHERE ${sql.and([
      sql`i.${scope} = s.value`,
      where,
      visible ?? sql`1 = 1`,
      cursor === undefined
        ? sql`1 = 1`
        : sql`(i.${at}, i.${tie}) < (${cursor.value.at}, ${cursor.value.tie})`,
    ])}
    ORDER BY i.${at} DESC, i.${tie} DESC LIMIT ${limit}
  `);
});

const listPage = (filter: ListFilter) => (allowedJson: string, limit: number) =>
  ReadSql.use((sql) =>
    Effect.gen(function* () {
      const state = filter.state === undefined ? sql`1 = 1` : sql`i.state = ${filter.state}`;
      const ids = yield* newestPerScope(OPERATIONS, allowedJson, filter.before, state, limit);
      if (Option.isNone(ids)) return [];
      return yield* sql`
        SELECT o.id FROM json_each(${allowedJson}) AS s
        JOIN operation o ON o.id IN (${ids.value})
        ORDER BY o.created_at DESC, o.id DESC LIMIT ${limit}
      `.pipe(Rows.all(IdRow));
    }),
  );

const at = (millis: number | null) => (millis === null ? null : DateTime.makeUnsafe(millis));

const outputsOf = (operation: Journal.OperationRecord): ReadonlyArray<Runtime.OperationOutput> =>
  Arr.flatMap(operation.steps, (step) => {
    const worker = step.checkpoint.worker;
    if (worker?.phase !== "exited" && worker?.phase !== "timed_out") return [];
    return [
      {
        step: step.idx,
        tag: step.tag,
        attempts: step.attempts,
        outcome: worker.phase,
        exitCode: worker.phase === "exited" ? worker.exitCode : null,
        output: Arr.join(
          Arr.filter([step.checkpoint.note, worker.logs], Predicate.isNotUndefined),
          "\n",
        ),
      },
    ];
  });

const outputCursorOf = (
  outputs: ReadonlyArray<Runtime.OperationOutput>,
): Runtime.OperationOutputCursor | null =>
  Option.getOrNull(Option.map(Arr.last(outputs), (output) => `${output.step}:${output.attempts}`));

const parseOutputCursor = (cursor: Runtime.OperationOutputCursor) => {
  const [step, attempts] = cursor.split(":");
  return { step: Number(step), attempts: Number(attempts) };
};

const decodeProblem = Schema.decodeUnknownOption(Runtime.OperationProblem);

/** The problem a refused step recorded, once the operation failed on it. */
const problemOf = (operation: Journal.OperationRecord): Runtime.OperationProblem | null =>
  operation.state === "failed"
    ? Option.getOrNull(
        Option.flatMap(
          Arr.findFirst(operation.steps, (step) => step.state === "failed"),
          (step) => decodeProblem(step.checkpoint.problem),
        ),
      )
    : null;

/** A build's error quotes its repository and its output, which are the source's to show. */
const DEPLOY_ERROR_HIDDEN =
  "The deploy did not finish. You need permission to read the server's settings to see why.";

const describe = Effect.fn("OperationQueries.describe")(function* (
  viewer: Viewer,
  operation: Journal.OperationRecord,
): Effect.fn.Return<Runtime.Operation, SqlError.SqlError, ReadSql> {
  const outputs = outputsOf(operation);
  const logged = new Set<number>();
  for (const entry of outputs) {
    if (entry.output.trim() !== "") logged.add(entry.step);
  }
  // The cursor says how far the log runs, so it is offered only to who may read the log.
  const isDeploy = operation.kind === OperationSteps.DEPLOY_KIND;
  const reads = (outputs.length > 0 || isDeploy) && (yield* readsLogsOn(viewer, operation.scope));
  const hidden = isDeploy && !reads && operation.error !== null;
  return {
    id: operation.id,
    kind: operation.kind,
    actor: operation.actor,
    state: operation.state,
    scope: operation.scope,
    ...(operation.volumeId !== null && { volumeId: operation.volumeId }),
    error: hidden ? DEPLOY_ERROR_HIDDEN : operation.error,
    problem: hidden ? null : problemOf(operation),
    steps: Arr.map(operation.steps, (step) => ({
      index: step.idx,
      tag: step.tag,
      state: step.state,
      attempts: step.attempts,
      hasLogs: reads && logged.has(step.idx),
      startedAt: at(step.startedAt),
      finishedAt: at(step.finishedAt),
    })),
    outputCursor: reads ? outputCursorOf(outputs) : null,
    createdAt: DateTime.makeUnsafe(operation.createdAt),
    finishedAt: at(operation.finishedAt),
  };
});

const Transition = Schema.Struct({
  phase: Runtime.OperationPhase,
  event: Schema.String,
  at: Schema.Int,
});

const nextObligation = {
  running: "run_steps",
  attention: "recover",
  abandoning: "stop_workers",
  ending: "cleanup",
  blocked: "cleanup",
  done: "none",
  cancelled: "none",
  failed: "none",
} as const satisfies Record<Lifecycle.State["_tag"], Runtime.OperationMachine["next"]>;

const machineOf = Effect.fnUntraced(function* (operation: Journal.OperationRecord) {
  const sql = yield* ReadSql;
  const limit = 32;
  const rows = yield* sql`
    SELECT phase, event, at FROM operation_transition
    WHERE operation_id = ${operation.id} ORDER BY seq DESC LIMIT ${limit + 1}
  `.pipe(Rows.all(Transition));
  const phase = operation.phase._tag;
  return {
    phase,
    next: nextObligation[phase],
    recovery: Lifecycle.recoveryOf(operation),
    history: Arr.map(Arr.reverse(Arr.take(rows, limit)), (row) => ({
      ...row,
      at: DateTime.makeUnsafe(row.at),
    })),
    truncated: rows.length > limit,
  };
});

const readOperation = (operationId: Ids.OperationId) =>
  Effect.flatMap(Journal.readOperation(operationId), (found) =>
    Effect.fromOption(found).pipe(Effect.mapError(() => NotFound.make({ resource: operationId }))),
  );

/**
 * Whether `viewer` holds something at, above or inside `scope`, a deleted place weighed as
 * `liveScopeOf` says. Anything held is inside the node, so the node takes a grant on it.
 */
const stillHolds = (viewer: Viewer, scope: string) => {
  if (!isTenantScope(scope)) {
    return scope === Access.NODE_SCOPE
      ? Effect.map(viewer.reach(scope), (reach) => reach === "covers")
      : Effect.succeed(false);
  }
  return Effect.flatMap(liveScopeOf(scope), (live) =>
    Effect.map(viewer.reach(live), (reach) => reach !== "none"),
  );
};

const isUnitInput = Schema.is(Schema.Struct({ unitId: Ids.UnitId }));

/**
 * Whether `operation` deleted the server it names: the grant its starter held it through went
 * with it, and they still read how the delete went.
 */
const deletedItsServer = (operation: Journal.OperationRecord) => {
  const input = operation.steps[0]?.checkpoint.input;
  return operation.kind === "unit.delete" && isUnitInput(input)
    ? Effect.map(deletedUnitProject(input.unitId), Option.isSome)
    : Effect.succeed(false);
};

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;

  const visibleOperation = Effect.fn("OperationQueries.visibleOperation")(function* (
    viewer: Viewer,
    id: Ids.OperationId,
  ) {
    const operation = yield* readOperation(id);
    // Whoever started an operation follows how it goes, and no more: deleting a server, or the
    // work on a volume several servers share, is filed on the project, which someone holding only
    // those servers cannot read. Only while they still hold something there: a member removed, or
    // a token narrowed away, has nothing left to follow.
    const own =
      operation.actor === PrincipalLoader.actorKey(viewer.actor) &&
      ((yield* stillHolds(viewer, operation.scope)) || (yield* deletedItsServer(operation)));
    if (!own && !(yield* readsOperationsOn(viewer, operation.scope))) {
      return yield* NotFound.make({ resource: id });
    }
    return operation;
  });

  const list: Shape["list"] = (principal, filter) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const page = yield* scopedPage(viewer, filter.scope, listPage(filter), filter.limit);
        const items = yield* Effect.forEach(
          page.items,
          (row) =>
            Effect.flatMap(readOperation(row.id), (operation) => describe(viewer, operation)),
          { concurrency: 1 },
        );
        return { items, nextBefore: page.nextBefore };
      }).pipe(Effect.catchTags({ NotFound: Effect.die })),
    );

  const get: Shape["get"] = (principal, id) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const operation = yield* visibleOperation(viewer, id);
        return { ...(yield* describe(viewer, operation)), machine: yield* machineOf(operation) };
      }),
    );

  const log: Shape["log"] = (principal, id, after) =>
    authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const operation = yield* visibleOperation(viewer, id);
        yield* requireLogsOn(viewer, operation.scope);
        const outputs = outputsOf(operation);
        const since = after === undefined ? undefined : parseOutputCursor(after);
        return {
          entries: Arr.filter(
            outputs,
            (output) =>
              since === undefined ||
              output.step > since.step ||
              (output.step === since.step && output.attempts > since.attempts),
          ),
          outputCursor: outputCursorOf(outputs),
        };
      }),
    );

  return OperationQueries.of({ list, get, log });
});

export const layer = Layer.effect(OperationQueries, make);
