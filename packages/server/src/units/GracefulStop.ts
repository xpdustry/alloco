/** Has a server save over its console, and stops it that way before any signal. */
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
import * as RecipeSave from "#recipes/RecipeSave.ts";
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

export const make = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const broker = yield* ConsoleBroker;
  const logger = yield* Logger;

  /** How the server saves and stops over its console, as the recipe it runs says. */
  const planOf = Effect.fn("GracefulStop.planOf")(
    function* (unitId: Ids.UnitId) {
      const { specId, spec, unit } = yield* ContainerSpec.readInputs(unitId, "applied");
      const recipe = yield* recipeOfSpec(specId).pipe(
        Effect.map((found) => Option.getOrNull(found)),
        Effect.catchTags({ RecipeInvalid: () => Effect.succeed("unreadable" as const) }),
      );
      const isReadable = recipe !== "unreadable";
      const lifecycle = isReadable && spec.console === true ? recipe?.lifecycle : undefined;
      const graceSeconds = ContainerSpec.stopGraceOf(spec);
      return { name: unit.name, graceSeconds, lifecycle, isReadable };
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
    const asked = yield* RecipeSave.saveAndStop(broker, unitId, lifecycle, attached.value).pipe(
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

  /**
   * Stops the container: over its console where its recipe says how, else with its stop signal. The
   * engine kills it once its grace is over.
   */
  const stop = Effect.fn("GracefulStop.stop")(function* (
    unitId: Ids.UnitId,
    containerId: ContainerId,
  ) {
    const { graceSeconds, lifecycle } = yield* planOf(unitId).pipe(
      Effect.orElseSucceed(() => ({
        graceSeconds: ContainerSpec.DEFAULT_STOP_GRACE_SECONDS,
        lifecycle: undefined,
      })),
    );
    const asks =
      lifecycle !== undefined && (lifecycle.save !== undefined || lifecycle.stop.length > 0);
    if (asks && (yield* askToStop(unitId, containerId, lifecycle, graceSeconds))) return;
    yield* engine
      .stopContainer(containerId, { timeoutSeconds: graceSeconds })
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

  const onDisk = (why: string) => Option.some(`${why} This copy holds what was on disk.`);

  /** Has a server save for a backup, and says why if it may not have. */
  const saveForBackup = Effect.fn("GracefulStop.saveForBackup")(function* (
    unitId: Ids.UnitId,
    { container, state }: { readonly container: ContainerId | null; readonly state: RuntimeState },
  ) {
    const { name, lifecycle, isReadable } = yield* planOf(unitId).pipe(
      Effect.mapError((error) =>
        StepFailed.make({ reason: `Could not read how the server saves: ${error.message}` }),
      ),
    );
    if (!isReadable) {
      return onDisk(`The recipe of ${name} can no longer be read, so it was not asked to save.`);
    }
    const save = lifecycle?.save;
    if (save === undefined) return Option.none<string>();
    if (container === null || state !== "running") {
      return onDisk(`${name} was ${state} before it confirmed that it saved.`);
    }
    const run = yield* Effect.map(readyRun(unitId, container), Option.getOrNull);
    if (run === null) {
      return onDisk(`${name} was still starting, so it was not asked to save.`);
    }
    yield* broker.awaitAttached(unitId, CONSOLE_WAIT_MS);
    const active = yield* Effect.map(broker.active(unitId), Option.getOrNull);
    if (active?.containerId !== container || active.generation !== run.generation) {
      return onDisk(`The console of ${name} was not connected, so it was not asked to save.`);
    }
    const bounded = { ...save, timeoutMs: Math.min(save.timeoutMs, BACKUP_SAVE_MS) };
    return yield* RecipeSave.save(broker, unitId, bounded, active, run.first_seq ?? undefined).pipe(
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
