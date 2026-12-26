import { Api, type Ids, type Principal, type Runtime } from "@alloco/contract";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";
import * as Option from "effect/Option";

import { BudgetUsage } from "#ops/BudgetUsage.ts";
import type { RecipePhase } from "#recipes/RecipeSteps.ts";
import { MetricsLoop } from "#system/MetricsLoop.ts";
import { printable } from "#system/NodeHealth.ts";
import { NodeProbe } from "#system/NodeProbe.ts";
import { type LogRange, RunHistory } from "#units/RunHistory.ts";
import { UnitChanges } from "#units/UnitChanges.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";

import { lineOf } from "./ConsoleHandlers.ts";
import * as EngineGate from "./EngineGate.ts";
import { asCaller, call, snapshot } from "./HandlerContext.ts";
import { DEFAULT_PAGE_LIMIT } from "./OperationsHandlers.ts";
import { type Known, concealed, problems } from "./ProblemMap.ts";
import { extractResourceReferences } from "./RequestResourceReferences.ts";

const RUN_LOG_LIMIT = 1000;

const UNAVAILABLE: Runtime.RunLogs = { lines: [], truncated: false, available: false };
interface UnitParams {
  readonly unitId: Ids.UnitId;
}

export const layer = HttpApiBuilder.group(
  Api,
  "runtime",
  Effect.fn("Runtime.handlers")(function* (handlers) {
    const reconciler = yield* UnitReconciler;
    const engine = yield* EngineGate.make;
    const metrics = yield* MetricsLoop;
    const probe = yield* NodeProbe;
    const runs = yield* RunHistory;
    const usage = yield* BudgetUsage;
    const broker = yield* ConsoleBroker;
    const changes = yield* UnitChanges;

    // Treat unreadable console rings as unavailable logs rather than failing the request.
    const runLogs = (unitId: Ids.UnitId, range: LogRange | null, limit: number) =>
      range === null
        ? Effect.succeed(UNAVAILABLE)
        : broker.readRange(unitId, range, limit).pipe(
            Effect.map((tail): Runtime.RunLogs => ({
              lines: Arr.map(tail.lines, lineOf),
              truncated: tail.truncated,
              available: tail.available,
            })),
            Effect.catchTags({ ConsoleRingError: () => Effect.succeed(UNAVAILABLE) }),
          );

    const resultOf = (
      unitId: Ids.UnitId,
      action: Runtime.PowerAction,
      runId?: Ids.RunId | null,
    ): Effect.Effect<Runtime.PowerActionResult> =>
      Effect.map(reconciler.view(unitId), (view) => ({
        unitId,
        action,
        state: Option.match(view, {
          onNone: () => null,
          onSome: (unit) => unit.state,
        }),
        ...(runId === undefined ? {} : { runId }),
      }));

    const powered =
      <E extends Known>(
        action: "start" | "stop" | "restart",
        run: (
          principal: Principal,
          unitId: Ids.UnitId,
        ) => Effect.Effect<Ids.RunId | null | undefined, E>,
      ) =>
      ({ params }: { readonly params: UnitParams }) =>
        asCaller((principal) =>
          engine
            .gated(
              principal,
              [{ action: `power.${action}`, targets: { unit: params.unitId } }],
              Effect.flatMap(run(principal, params.unitId), (runId) =>
                resultOf(params.unitId, action, runId),
              ),
              [],
              action === "stop",
            )
            .pipe(concealed(params.unitId)),
        );

    const recipeRun =
      (phase: RecipePhase) =>
      ({ params }: { readonly params: UnitParams }) =>
        asCaller((principal) =>
          engine
            .gated(
              principal,
              [{ action: "power.update", targets: { unit: params.unitId } }],
              Effect.map(changes.runRecipe(principal, params.unitId, phase), (operationId) => ({
                operationId,
              })),
            )
            .pipe(concealed(params.unitId)),
        );

    return handlers
      .handle("startUnit", powered("start", reconciler.start))
      .handle(
        "stopUnit",
        powered("stop", (principal, unitId) =>
          Effect.as(reconciler.stop(principal, unitId), undefined),
        ),
      )
      .handle("restartUnit", powered("restart", reconciler.restart))
      .handle("getUnitSource", ({ params }) =>
        snapshot("source", changes.source, params.unitId).pipe(concealed(params.unitId)),
      )
      .handle("deployUnit", ({ params, payload }) =>
        asCaller((principal) =>
          engine
            .gated(
              principal,
              [{ action: "power.update", targets: { unit: params.unitId } }],
              changes.deploy(principal, params.unitId, payload),
              extractResourceReferences("runtime.deployUnit", { body: payload }),
            )
            .pipe(concealed(params.unitId)),
        ),
      )
      .handle("runInstall", recipeRun("install"))
      .handle("runUpdate", recipeRun("update"))
      .handle("runReinstall", recipeRun("reinstall"))
      .handle("cancelUnitWait", ({ params }) =>
        asCaller((principal) =>
          engine
            .gated(
              principal,
              [{ action: "power.start", targets: { unit: params.unitId } }],
              Effect.flatMap(reconciler.cancelWait(principal, params.unitId), () =>
                resultOf(params.unitId, "cancel_wait"),
              ),
            )
            .pipe(concealed(params.unitId)),
        ),
      )
      .handle("getUnitMetrics", ({ params, query }) =>
        call(metrics.readMetrics, params.unitId, {
          sinceMs: query.since === undefined ? undefined : DateTime.toEpochMillis(query.since),
        }).pipe(
          Effect.map(({ cursor, value }) => ({
            cursor,
            metrics: {
              unitId: params.unitId,
              samples: Arr.map(value.samples, (sample) => ({
                ...sample,
                sampledAt: DateTime.makeUnsafe(sample.sampledAt),
              })),
              rollups: Arr.map(value.rollups, (rollup) => ({
                ...rollup,
                bucket: DateTime.makeUnsafe(rollup.bucket),
              })),
            },
          })),
          concealed(params.unitId),
        ),
      )
      .handle("listUnitRuns", ({ params, query }) =>
        call(runs.list, params.unitId, {
          before: query.before,
          limit: query.limit ?? DEFAULT_PAGE_LIMIT,
        }).pipe(
          Effect.map(({ cursor, value }) => ({ cursor, ...value })),
          concealed(params.unitId),
        ),
      )
      .handle("readRunLogs", ({ params, query }) =>
        call(runs.logRange, params.unitId, params.runId).pipe(
          Effect.flatMap(({ value }) =>
            runLogs(params.unitId, value, query.limit ?? RUN_LOG_LIMIT),
          ),
          concealed(params.unitId),
        ),
      )
      .handle("getOrganisationUsage", ({ params }) =>
        snapshot("usage", usage.read, params.orgId).pipe(concealed(params.orgId)),
      )
      .handle("recheckNodeHealth", () =>
        // Bypasses EngineGate so a caller with `node.settings` can recheck health even while the engine is offline.
        asCaller((principal) => problems(probe.recheck(principal))).pipe(
          Effect.map(({ checks }) => ({ checks: checks.map(printable) })),
        ),
      );
  }),
);
