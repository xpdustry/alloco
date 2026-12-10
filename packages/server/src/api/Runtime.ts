import { Api, type Ids, type Principal, type Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";
import * as Option from "effect/Option";

import { ConsoleBroker } from "#console/ConsoleBroker.ts";
import { MetricsLoop } from "#lifecycle/MetricsLoop.ts";
import { NodeProbe } from "#lifecycle/NodeProbe.ts";
import type { RecipePhase } from "#lifecycle/RecipeSteps.ts";
import { type LogRange, RunHistory } from "#lifecycle/RunHistory.ts";
import { UnitChanges } from "#lifecycle/UnitChanges.ts";
import { UnitReconciler } from "#lifecycle/UnitReconciler.ts";
import { BudgetUsage } from "#ops/BudgetUsage.ts";

import { asCaller } from "./Callers.ts";
import { lineOf } from "./Console.ts";
import * as EngineGate from "./EngineGate.ts";
import { DEFAULT_PAGE_LIMIT } from "./Operations.ts";
import { type Known, concealed, problems, problemsOnEngine } from "./ProblemMap.ts";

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
      .handle("redeployUnit", ({ params, payload }) =>
        asCaller((principal) =>
          engine
            .gated(
              principal,
              [{ action: "power.redeploy", targets: { unit: params.unitId } }],
              changes.redeploy(principal, params.unitId, payload),
            )
            .pipe(concealed(params.unitId)),
        ),
      )
      .handle("runInstall", recipeRun("install"))
      .handle("runUpdate", recipeRun("update"))
      .handle("runReinstall", recipeRun("reinstall"))
      .handle("cancelUnitWait", ({ params }) =>
        asCaller((principal) =>
          problems(
            Effect.flatMap(reconciler.cancelWait(principal, params.unitId), () =>
              resultOf(params.unitId, "cancel_wait"),
            ),
          ).pipe(concealed(params.unitId)),
        ),
      )
      .handle("getUnitMetrics", ({ params, query }) =>
        asCaller((principal) =>
          problems(
            metrics.readMetrics(principal, params.unitId, {
              sinceMs: query.since === undefined ? undefined : DateTime.toEpochMillis(query.since),
            }),
          ).pipe(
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
        ),
      )
      .handle("listUnitRuns", ({ params, query }) =>
        asCaller((principal) =>
          problems(
            runs.list(principal, params.unitId, {
              before: query.before,
              limit: query.limit ?? DEFAULT_PAGE_LIMIT,
            }),
          ).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, ...value })),
            concealed(params.unitId),
          ),
        ),
      )
      .handle("readRunLogs", ({ params, query }) =>
        asCaller((principal) =>
          problems(runs.logRange(principal, params.unitId, params.runId)).pipe(
            Effect.flatMap(({ value }) =>
              runLogs(params.unitId, value, query.limit ?? RUN_LOG_LIMIT),
            ),
            concealed(params.unitId),
          ),
        ),
      )
      .handle("getOrganisationUsage", ({ params }) =>
        asCaller((principal) =>
          problems(usage.read(principal, params.orgId)).pipe(
            Effect.map(({ cursor, value }) => ({ cursor, usage: value })),
            concealed(params.orgId),
          ),
        ),
      )
      .handle("recheckNodeHealth", () =>
        // Bypasses EngineGate so a caller with Node full can recheck health even when the engine is rootless.
        asCaller((principal) => problemsOnEngine(probe.recheck(principal))),
      );
  }),
);
