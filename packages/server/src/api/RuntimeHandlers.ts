import { Api, type Ids, type Runtime } from "@alloco/contract";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";
import * as Option from "effect/Option";

import type { Principal } from "#access/PrincipalLoader.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import type { RecipePhase } from "#recipes/RecipeSteps.ts";
import { MetricsLoop } from "#system/MetricsLoop.ts";
import { printable } from "#system/NodeHealth.ts";
import { NodeProbe } from "#system/NodeProbe.ts";
import * as RunHistory from "#units/RunHistory.ts";
import { UnitChanges } from "#units/UnitChanges.ts";
import { UnitReconciler } from "#units/UnitReconciler.ts";

import { lineOf } from "./ConsoleHandlers.ts";
import {
  accepted,
  as,
  by,
  DEFAULT_PAGE_LIMIT,
  engineGate,
  flat,
  type Request,
} from "./HandlerContext.ts";

const RUN_LOG_LIMIT = 1000;
const NO_LOGS: Runtime.RunLogs = { lines: [], truncated: false, available: false };

interface OnUnit extends Request {
  readonly params: { readonly unitId: Ids.UnitId };
}

export const layer = HttpApiBuilder.group(
  Api,
  "runtime",
  Effect.fn("Runtime.handlers")(function* (handlers) {
    const reconciler = yield* UnitReconciler;
    const engine = yield* engineGate;
    const metrics = yield* MetricsLoop;
    const probe = yield* NodeProbe;
    const broker = yield* ConsoleBroker;
    const changes = yield* UnitChanges;

    const stateOf = (unit: Ids.UnitId) =>
      Effect.map(
        reconciler.view(unit),
        Option.match({ onNone: () => null, onSome: ({ state }) => state }),
      );
    const mayStart = (who: Principal, unit: Ids.UnitId) =>
      engine.admits(who, [{ action: "power.start", targets: { unit } }]);
    const mayUpdate = (who: Principal, unit: Ids.UnitId) =>
      engine.admits(who, [{ action: "power.update", targets: { unit } }]);
    const recipeRun = (phase: RecipePhase) =>
      by((who, { params: { unitId } }: OnUnit) =>
        Effect.andThen(mayUpdate(who, unitId), accepted(changes.runRecipe(who, unitId, phase))),
      );

    return handlers.handleAll({
      startUnit: by((who, { params: { unitId } }) =>
        Effect.gen(function* () {
          yield* mayStart(who, unitId);
          const runId = yield* reconciler.start(who, unitId);
          return { unitId, action: "start" as const, state: yield* stateOf(unitId), runId };
        }),
      ),
      stopUnit: by((who, { params: { unitId } }) =>
        Effect.gen(function* () {
          yield* engine.admits(who, [{ action: "power.stop", targets: { unit: unitId } }], {
            whileRecovering: true,
          });
          yield* reconciler.stop(who, unitId);
          return { unitId, action: "stop" as const, state: yield* stateOf(unitId) };
        }),
      ),
      restartUnit: by((who, { params: { unitId } }) =>
        Effect.gen(function* () {
          yield* engine.admits(who, [{ action: "power.restart", targets: { unit: unitId } }]);
          const runId = yield* reconciler.restart(who, unitId);
          return { unitId, action: "restart" as const, state: yield* stateOf(unitId), runId };
        }),
      ),
      cancelUnitWait: by((who, { params: { unitId } }) =>
        Effect.gen(function* () {
          yield* mayStart(who, unitId);
          yield* reconciler.cancelWait(who, unitId);
          return { unitId, action: "cancel_wait" as const, state: yield* stateOf(unitId) };
        }),
      ),
      getUnitSource: by((who, { params }) => changes.source(who, params.unitId).pipe(as("source"))),
      deployUnit: by((who, { params: { unitId }, payload }) =>
        Effect.andThen(mayUpdate(who, unitId), changes.deploy(who, unitId, payload)),
      ),
      runInstall: recipeRun("install"),
      runUpdate: recipeRun("update"),
      runReinstall: recipeRun("reinstall"),
      getUnitMetrics: by((who, { params: { unitId }, query: { since } }) =>
        metrics
          .readMetrics(who, unitId, {
            sinceMs: since === undefined ? undefined : DateTime.toEpochMillis(since),
          })
          .pipe(
            Effect.map(({ cursor, value }) => ({
              cursor,
              metrics: {
                unitId,
                samples: value.samples.map((sample) => ({
                  ...sample,
                  sampledAt: DateTime.makeUnsafe(sample.sampledAt),
                })),
                rollups: value.rollups.map((rollup) => ({
                  ...rollup,
                  bucket: DateTime.makeUnsafe(rollup.bucket),
                })),
              },
            })),
          ),
      ),
      listUnitRuns: by((who, { params, query: { limit = DEFAULT_PAGE_LIMIT, before } }) =>
        Effect.gen(function* () {
          const page = yield* flat(RunHistory.list(who, params.unitId, { before, limit }));
          const oldest = yield* broker
            .oldestKept(params.unitId)
            .pipe(Effect.catchTags({ ConsoleRingError: () => Effect.succeed(null) }));
          return { ...page, runs: RunHistory.keepingLogs(page.runs, oldest) };
        }),
      ),
      readRunLogs: by((who, { params: { unitId, runId }, query: { limit = RUN_LOG_LIMIT } }) =>
        Effect.gen(function* () {
          const { value: range } = yield* RunHistory.logRange(who, unitId, runId);
          if (range === null) return NO_LOGS;
          const { lines, truncated, available } = yield* broker.readRange(unitId, range, limit);
          return { lines: lines.map(lineOf), truncated, available };
        }).pipe(Effect.catchTags({ ConsoleRingError: () => Effect.succeed(NO_LOGS) })),
      ),
      getOrganisationUsage: by((who, { params }) =>
        BudgetUsage.read(who, params.orgId).pipe(as("usage")),
      ),
      getOrganisationUsages: by((who, { query }) =>
        BudgetUsage.readAll(who, query.orgIds).pipe(as("usages")),
      ),
      // Not gated: this is how an operator sees that the engine is back.
      recheckNodeHealth: by((who) =>
        Effect.map(probe.recheck(who), ({ checks }) => ({ checks: checks.map(printable) })),
      ),
    });
  }),
);
