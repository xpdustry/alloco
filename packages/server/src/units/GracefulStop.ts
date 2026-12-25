/**
 * Graceful container stop sequence.
 *
 * For game servers whose recipe defines console save/stop commands, sends those first and waits
 * up to `graceSeconds` for a clean exit; then falls back to `SIGTERM` (with `graceSeconds`) and
 * `SIGKILL`. Console save failures are logged and never block signaling.
 */
import type { Ids } from "@alloco/contract";
import type { Lifecycle } from "@alloco/contract/recipe-format";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { recipeOfSpec } from "#recipes/RecipeRevisions.ts";
import * as RecipeRunner from "#recipes/RecipeRunner.ts";
import { ReadDb } from "#store/ReadDb.ts";

import * as ContainerSpec from "./ContainerSpec.ts";

interface StopPlan {
  readonly graceSeconds: number;
  readonly lifecycle: Option.Option<Lifecycle>;
}

const DEFAULT_PLAN: StopPlan = {
  graceSeconds: ContainerSpec.DEFAULT_STOP_GRACE_SECONDS,
  lifecycle: Option.none(),
};

export const make = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const broker = yield* ConsoleBroker;
  const logger = yield* Logger;

  const planOf = Effect.fn("GracefulStop.planOf")(function* (unitId: Ids.UnitId) {
    const found = yield* readDb
      .read(
        Effect.gen(function* () {
          const inputs = yield* ContainerSpec.readInputs(unitId, "applied");
          const recipe = yield* recipeOfSpec(inputs.specId);
          const lifecycle = Option.filter(
            Option.map(recipe, (value) => value.lifecycle),
            (value) => value.save !== undefined || value.stop.length > 0,
          );
          const plan: StopPlan = {
            graceSeconds: ContainerSpec.stopGraceOf(inputs.spec),
            lifecycle: inputs.spec.console === true ? lifecycle : Option.none(),
          };
          return plan;
        }),
      )
      .pipe(Effect.option);
    return Option.getOrElse(found, () => DEFAULT_PLAN);
  });

  const askToStop = Effect.fn("GracefulStop.askToStop")(function* (
    unitId: Ids.UnitId,
    containerId: ContainerId,
    lifecycle: Lifecycle,
    graceSeconds: number,
  ) {
    const attached = yield* broker.active(unitId);
    if (!Option.exists(attached, (run) => run.containerId === containerId)) return false;
    const asked = yield* RecipeRunner.saveAndStop(broker, unitId, lifecycle).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.as(
          logger.emit("unit.stop.saveFailed", { unitId, reason: error.message }, "warn"),
          false,
        ),
      ),
    );
    if (!asked || lifecycle.stop.length === 0) return false;
    return yield* engine.waitContainer(containerId).pipe(
      Effect.timeoutOption(Duration.seconds(graceSeconds)),
      Effect.map(Option.isSome),
      Effect.orElseSucceed(() => false),
    );
  });

  const stop = Effect.fn("GracefulStop.stop")(function* (
    unitId: Ids.UnitId,
    containerId: ContainerId,
  ) {
    const plan = yield* planOf(unitId);
    if (Option.isSome(plan.lifecycle)) {
      const exited = yield* askToStop(unitId, containerId, plan.lifecycle.value, plan.graceSeconds);
      if (exited) return;
    }
    yield* engine
      .stopContainer(containerId, { timeoutSeconds: plan.graceSeconds })
      .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }));
  });

  return { stop };
});
