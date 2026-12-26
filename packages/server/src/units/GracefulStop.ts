/**
 * Saves over the console, and the graceful container stop that begins with one.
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
import * as Schema from "effect/Schema";

import { StepFailed } from "#ops/OperationErrors.ts";
import { recipeOfSpec } from "#recipes/RecipeRevisions.ts";
import * as RecipeRunner from "#recipes/RecipeRunner.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import type { RuntimeState } from "./VolumeMounters.ts";

/**
 * The longest a backup waits for a save, whatever the recipe allows a stop: the server's power
 * actions wait for the backup meanwhile, and a hung server never confirms.
 */
const BACKUP_SAVE_MS = 60_000;

/** How long a backup resumed as alloco starts waits for the server's console to be attached again. */
const CONSOLE_WAIT_MS = 10_000;

const ReadyRun = Schema.Struct({ generation: Schema.Int, first_seq: Schema.NullOr(Schema.Int) });

interface StopPlan {
  readonly name: string;
  readonly graceSeconds: number;
  readonly lifecycle: Option.Option<Lifecycle>;
  /** Its recipe no longer parses, so nobody knows how it saves. */
  readonly unreadable: boolean;
}

const DEFAULT_PLAN: StopPlan = {
  name: "The server",
  graceSeconds: ContainerSpec.DEFAULT_STOP_GRACE_SECONDS,
  lifecycle: Option.none(),
  unreadable: true,
};

export const make = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const broker = yield* ConsoleBroker;
  const logger = yield* Logger;

  const planOf = Effect.fn("GracefulStop.planOf")(
    function* (unitId: Ids.UnitId) {
      const inputs = yield* ContainerSpec.readInputs(unitId, "applied");
      const read = yield* recipeOfSpec(inputs.specId).pipe(
        Effect.catchTags({ RecipeInvalid: () => Effect.succeed("unreadable" as const) }),
      );
      const recipe = read === "unreadable" ? Option.none() : read;
      const lifecycle = Option.filter(
        Option.map(recipe, (value) => value.lifecycle),
        (value) => value.save !== undefined || value.stop.length > 0,
      );
      const plan: StopPlan = {
        name: inputs.unit.name,
        graceSeconds: ContainerSpec.stopGraceOf(inputs.spec),
        lifecycle: inputs.spec.console === true ? lifecycle : Option.none(),
        unreadable: read === "unreadable",
      };
      return plan;
    },
    (body) => readDb.read(body),
  );

  const askToStop = Effect.fn("GracefulStop.askToStop")(function* (
    unitId: Ids.UnitId,
    containerId: ContainerId,
    lifecycle: Lifecycle,
    graceSeconds: number,
  ) {
    const attached = yield* broker.active(unitId);
    if (Option.isNone(attached) || attached.value.containerId !== containerId) return false;
    const asked = yield* RecipeRunner.saveAndStop(broker, unitId, lifecycle, attached.value).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.as(
          logger.emit("unit.stop.saveFailed", { unitId, reason: error.message }, "warn"),
          error._tag === "RecipeSaveFailed",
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
    const plan = yield* planOf(unitId).pipe(Effect.orElseSucceed(() => DEFAULT_PLAN));
    if (Option.isSome(plan.lifecycle)) {
      const exited = yield* askToStop(unitId, containerId, plan.lifecycle.value, plan.graceSeconds);
      if (exited) return;
    }
    yield* engine
      .stopContainer(containerId, { timeoutSeconds: plan.graceSeconds })
      .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }));
  });

  const readyRun = (unitId: Ids.UnitId, containerId: ContainerId) =>
    readDb.read(
      ReadSql.use((sql) =>
        sql`
          SELECT generation, first_seq FROM run
          WHERE unit_id = ${unitId} AND container_id = ${containerId}
            AND exited_at IS NULL AND ready_at IS NOT NULL
        `.pipe(Rows.oneOption(ReadyRun)),
      ),
    );

  /** Has a server save for a backup, and says why if it may not have. */
  const saveForBackup = Effect.fn("GracefulStop.saveForBackup")(function* (
    unitId: Ids.UnitId,
    { container, state }: { readonly container: ContainerId | null; readonly state: RuntimeState },
  ) {
    const { name, lifecycle, unreadable } = yield* planOf(unitId).pipe(
      Effect.mapError((error) =>
        StepFailed.make({ reason: `Could not read how the server saves: ${error.message}` }),
      ),
    );
    if (unreadable) {
      return Option.some(
        `The recipe of ${name} can no longer be read, so it was not asked to save. This copy holds what was on disk.`,
      );
    }
    const save = Option.getOrUndefined(lifecycle)?.save;
    if (save === undefined) return Option.none<string>();
    if (container === null || state !== "running") {
      return Option.some(
        `${name} was ${state} before it confirmed that it saved. This copy holds what was on disk.`,
      );
    }
    const ready = yield* readyRun(unitId, container);
    if (Option.isNone(ready)) {
      return Option.some(
        `${name} was still starting, so it was not asked to save. This copy holds what was on disk.`,
      );
    }
    yield* broker.awaitAttached(unitId, CONSOLE_WAIT_MS);
    const attached = yield* broker.active(unitId);
    if (
      Option.isNone(attached) ||
      attached.value.containerId !== container ||
      attached.value.generation !== ready.value.generation
    ) {
      return Option.some(
        `The console of ${name} was not connected, so it was not asked to save. This copy holds what was on disk.`,
      );
    }
    const timeoutMs = Math.min(save.timeoutMs, BACKUP_SAVE_MS);
    return yield* RecipeRunner.save(
      broker,
      unitId,
      { ...save, timeoutMs },
      attached.value,
      ready.value.first_seq ?? undefined,
    ).pipe(
      Effect.as(Option.none<string>()),
      Effect.catch(({ reason }) =>
        Effect.as(
          logger.emit("unit.backup.saveFailed", { unitId, reason }, "warn"),
          Option.some(
            `${name} did not confirm that it saved: ${reason}. This backup may not contain the latest changes.`,
          ),
        ),
      ),
    );
  });

  return { stop, saveForBackup };
});
