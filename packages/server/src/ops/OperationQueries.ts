import { Access, type Events, Ids, OperationSteps, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Authorizer, type Viewer } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound } from "#store/StoreErrors.ts";

import * as Journal from "./Journal.ts";
import * as Lifecycle from "./OperationLifecycle.ts";
import { liveScopeOf, page, readableScopes, readsOperationsOn } from "./ScopedPages.ts";

const isTenantScope = Schema.is(Access.TenantScope);

/**
 * What a worker prints can show what a place holds, so its logs take `config.read` there. Having
 * started the operation is not enough.
 */
const requireLogsOn = Effect.fnUntraced(function* (viewer: Viewer, scope: string) {
  if (!isTenantScope(scope)) return yield* viewer.require("node.operations.read", {});
  const live = yield* liveScopeOf(scope);
  yield* viewer.require("config.read", { scope: live });
});

const readsLogsOn = (viewer: Viewer, scope: string) =>
  requireLogsOn(viewer, scope).pipe(
    Effect.as(true),
    Effect.catchTags({
      Forbidden: () => Effect.succeed(false),
      NotFound: () => Effect.succeed(false),
    }),
  );

const at = (millis: number | null) => (millis === null ? null : DateTime.makeUnsafe(millis));

const outputsOf = (operation: Journal.OperationRecord) =>
  operation.steps.flatMap(({ idx, tag, attempts, checkpoint }): Array<Runtime.OperationOutput> => {
    const { worker, note } = checkpoint;
    if (worker?.phase !== "exited" && worker?.phase !== "timed_out") return [];
    return [
      {
        step: idx,
        tag,
        attempts,
        outcome: worker.phase,
        exitCode: worker.phase === "exited" ? worker.exitCode : null,
        output: note === undefined ? worker.logs : `${note}\n${worker.logs}`,
      },
    ];
  });

const cursorOf = (
  outputs: ReadonlyArray<Runtime.OperationOutput>,
): Runtime.OperationOutputCursor | null => {
  const last = outputs.at(-1);
  return last === undefined ? null : `${last.step}:${last.attempts}`;
};

const decodeProblem = Schema.decodeUnknownOption(Runtime.OperationProblem);

/** The problem a refused step recorded, once the operation failed on it. */
const problemOf = ({ state, steps }: Journal.OperationRecord) => {
  const failed = steps.find((step) => step.state === "failed");
  return state === "failed" ? Option.getOrNull(decodeProblem(failed?.checkpoint.problem)) : null;
};

/** A build's error quotes its repository and its output, which are the source's to show. */
const DEPLOY_ERROR_HIDDEN =
  "The deploy did not finish. You need permission to read the server's settings to see why.";

const describe = Effect.fn("OperationQueries.describe")(function* (
  viewer: Viewer,
  operation: Journal.OperationRecord,
) {
  const { id, kind, actor, state, scope, volumeId, error } = operation;
  const outputs = outputsOf(operation);
  const isDeploy = kind === OperationSteps.DEPLOY_KIND;
  const reads = (outputs.length > 0 || isDeploy) && (yield* readsLogsOn(viewer, scope));
  const hidden = isDeploy && !reads && error !== null;
  const described: Runtime.Operation = {
    id,
    kind,
    actor,
    state,
    scope,
    ...(volumeId !== null && { volumeId }),
    error: hidden ? DEPLOY_ERROR_HIDDEN : error,
    problem: hidden ? null : problemOf(operation),
    steps: Arr.map(operation.steps, (step) => ({
      index: step.idx,
      tag: step.tag,
      state: step.state,
      attempts: step.attempts,
      hasLogs:
        reads && outputs.some((entry) => entry.step === step.idx && entry.output.trim() !== ""),
      startedAt: at(step.startedAt),
      finishedAt: at(step.finishedAt),
    })),
    outputCursor: reads ? cursorOf(outputs) : null,
    createdAt: DateTime.makeUnsafe(operation.createdAt),
    finishedAt: at(operation.finishedAt),
  };
  return described;
});

const Transition = Schema.Struct({
  phase: Runtime.OperationPhase,
  event: Schema.String,
  at: Schema.DateTimeUtcFromMillis,
});

const NEXT = {
  running: "run_steps",
  attention: "recover",
  abandoning: "stop_workers",
  ending: "cleanup",
  blocked: "cleanup",
  done: "none",
  cancelled: "none",
  failed: "none",
} as const satisfies Record<Lifecycle.State["_tag"], Runtime.OperationMachine["next"]>;

const TRANSITIONS_SHOWN = 32;

const machineOf = Effect.fnUntraced(function* (operation: Journal.OperationRecord) {
  const sql = yield* ReadSql;
  const rows = yield* sql`
    SELECT phase, event, at FROM operation_transition
    WHERE operation_id = ${operation.id} ORDER BY seq DESC LIMIT ${TRANSITIONS_SHOWN + 1}
  `.pipe(Rows.all(Transition));
  const phase = operation.phase._tag;
  return {
    phase,
    next: NEXT[phase],
    recovery: Lifecycle.recoveryOf(operation),
    history: Arr.reverse(Arr.take(rows, TRANSITIONS_SHOWN)),
    truncated: rows.length > TRANSITIONS_SHOWN,
  };
});

const isUnitInput = Schema.is(Schema.Struct({ unitId: Ids.UnitId }));

/**
 * Whoever started an operation follows it, even one filed on a project they cannot read: deleting
 * a server, or work on a volume several servers share. Only while they still hold something there,
 * unless it deleted the very server they held it through.
 */
const followsOwn = Effect.fnUntraced(function* (
  viewer: Viewer,
  { actor, scope, kind, steps }: Journal.OperationRecord,
) {
  if (actor !== PrincipalLoader.actorKey(viewer.actor)) return false;
  if (scope === "node") return (yield* viewer.reach(scope)) === "covers";
  if (!isTenantScope(scope)) return false;
  const live = yield* liveScopeOf(scope);
  if ((yield* viewer.reach(live)) !== "none") return true;
  const input = steps[0]?.checkpoint.input;
  if (kind !== "unit.delete" || !isUnitInput(input)) return false;
  const unit = Access.unitScope(input.unitId);
  return (yield* liveScopeOf(unit)) !== unit;
});

const visibleOperation = Effect.fn("OperationQueries.visibleOperation")(function* (
  viewer: Viewer,
  id: Ids.OperationId,
) {
  const found = yield* Journal.readOperation(id);
  if (Option.isSome(found)) {
    const visible =
      (yield* followsOwn(viewer, found.value)) ||
      (yield* readsOperationsOn(viewer, found.value.scope));
    if (visible) return found.value;
  }
  return yield* NotFound.make({ resource: id });
});

interface ListFilter {
  readonly scope?: Runtime.Place | undefined;
  readonly state?: Events.OperationState | undefined;
  readonly before?: Ids.OperationId | undefined;
  readonly limit: number;
}

/** The operations the caller may read at or under a place, newest first. */
export const list = (principal: PrincipalLoader.Principal, filter: ListFilter) =>
  Authorizer.use((authorizer) =>
    authorizer.read(
      principal,
      Effect.fnUntraced(function* (viewer) {
        const sql = yield* ReadSql;
        const { state, before, limit } = filter;
        const { ids, nextBefore } = yield* page({
          from: "operation",
          id: Ids.OperationId,
          scopes: yield* readableScopes(viewer, filter.scope),
          where: state === undefined ? sql`1 = 1` : sql`i.state = ${state}`,
          before,
          limit,
        });
        const items = yield* Effect.forEach(
          ids,
          (id) =>
            Effect.flatMap(Journal.getOperation(id), (operation) => describe(viewer, operation)),
          { concurrency: 1 },
        );
        return { items, nextBefore };
      }),
    ),
  );

export const get = (principal: PrincipalLoader.Principal, id: Ids.OperationId) =>
  Authorizer.use((authorizer) =>
    authorizer.read(
      principal,
      Effect.fnUntraced(function* (viewer) {
        const operation = yield* visibleOperation(viewer, id);
        const described = yield* describe(viewer, operation);
        return { ...described, machine: yield* machineOf(operation) };
      }),
    ),
  );

/** What the steps' workers printed, after the cursor `<step>:<attempt>`. */
export const log = (
  principal: PrincipalLoader.Principal,
  id: Ids.OperationId,
  after: Runtime.OperationOutputCursor | undefined,
) =>
  Authorizer.use((authorizer) =>
    authorizer.read(
      principal,
      Effect.fnUntraced(function* (viewer) {
        const operation = yield* visibleOperation(viewer, id);
        yield* requireLogsOn(viewer, operation.scope);
        const outputs = outputsOf(operation);
        const [step = -1, attempts = -1] = (after ?? "").split(":").filter(Boolean).map(Number);
        const entries = outputs.filter(
          (output) => output.step > step || (output.step === step && output.attempts > attempts),
        );
        return { entries, outputCursor: cursorOf(outputs) };
      }),
    ),
  );
