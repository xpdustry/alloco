import { Access, type Events, Ids } from "@alloco/contract";
import type { Recipe } from "@alloco/contract/recipe-format";
import type { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import type { ActionTargets } from "#access/ActionTargets.ts";
import { type Check, type Refusal } from "#access/Authorizer.ts";
import * as Locks from "#ops/Locks.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import { RECIPE_STEPS, type RecipePhase } from "#recipes/RecipeSteps.ts";
import { preparationSteps } from "#storage/VolumeProvisioner.ts";
import { writersOf } from "#storage/VolumeRows.ts";
import { type Invalid, type StoreFailure } from "#store/StoreErrors.ts";
import { type Tx, WriteSql } from "#store/WriteSql.ts";

import type { EngineRecovering } from "./UnitErrors.ts";
import { invalid } from "./UnitSpecs.ts";

/**
 * A requested mount with its volume id resolved (pre-generated for volumes created with the
 * server).
 */
export interface AskedMount {
  readonly volumeId: Ids.VolumeId;
  readonly target: string;
  readonly readOnly: boolean;
  readonly create: { readonly name: string; readonly capBytes: number } | null;
}

/** One request's change: its checks, locks and writes, and the operation steps that follow. */
export interface Change<A extends Access.Action, E> {
  readonly action: A;
  readonly targets: ActionTargets[A];
  /** What makes a repeat: the caller's request, never ids generated per attempt. */
  readonly request: unknown;
  readonly kind: string;
  readonly unitId: Ids.UnitId;
  readonly scope: Events.EventScope;
  readonly checks: ReadonlyArray<Check>;
  readonly locks: ReadonlyArray<Locks.ResourceLockKey>;
  readonly steps: ReadonlyArray<StepDefinitions.StepDefinition>;
  /**
   * Extra operation input recorded beside the server and request, for its steps and later readers.
   */
  readonly input?: Readonly<Record<string, unknown>>;
  /**
   * The catalog writes, run in the authorizing commit; receives the operation id if one follows.
   */
  readonly write: (
    operationId: Ids.OperationId | null,
  ) => Effect.Effect<ReadonlyArray<Events.EventDraft>, E, Tx>;
}

/** Failed by `checkOnly` to roll back its savepoint; never escapes it. */
class CheckedOnly extends Schema.TaggedError<CheckedOnly>()("CheckedOnly", {}) {}

const isCheckedOnly = Schema.is(CheckedOnly);

/**
 * Runs `effect` in a savepoint of the caller's transaction, then rolls back everything it wrote.
 * Used to fully validate an edit that its operation saves later.
 */
export const checkOnly = <E, R>(
  effect: Effect.Effect<unknown, E, R>,
): Effect.Effect<void, E | SqlError.SqlError, R | Tx> =>
  WriteSql.use((sql) =>
    sql.withTransaction(Effect.andThen(effect, Effect.fail(CheckedOnly.make()))),
  ).pipe(Effect.catchIf(isCheckedOnly, () => Effect.void));

/**
 * Prepares every mounted volume; each phase skips work already done. `pinnedBy` names the step
 * that pinned the image an app's volumes are seeded from, if the unit does not record it yet.
 */
export const prepareAll = (
  unitId: Ids.UnitId,
  mounts: ReadonlyArray<{ readonly volumeId: Ids.VolumeId; readonly target: string }>,
  game: boolean,
  workerImage: string,
  pinnedBy?: string,
) =>
  Arr.flatMap(mounts, (mount) =>
    preparationSteps(mount.volumeId, {
      workerImage,
      // Seed an app's empty volume from the image's contents where the image declares that VOLUME.
      seed: game ? undefined : { unitId, path: mount.target, optional: true, pinnedBy },
    }),
  );

/** Runs a server's recipe on its writable volumes, stopping their other writers meanwhile. */
export const recipeRun = (
  unitId: Ids.UnitId,
  revision: Ids.RecipeRevisionId,
  recipe: Recipe,
  phase: RecipePhase,
  writable: ReadonlyArray<Ids.VolumeId>,
  workerImage: string,
  between: ReadonlyArray<StepDefinitions.StepDefinition>,
  beforeRestart: ReadonlyArray<StepDefinitions.StepDefinition> = [],
): ReadonlyArray<StepDefinitions.StepDefinition> => [
  { tag: RECIPE_STEPS.stopWriters, input: { unitId, volumeIds: writable } },
  ...between,
  ...Arr.map(
    phase === "install" ? recipe.install : (recipe[phase] ?? recipe.install),
    (_, index) => ({
      tag: RECIPE_STEPS.step,
      input: { unitId, recipeRevisionId: revision, phase, index, workerImage },
    }),
  ),
  ...beforeRestart,
  { tag: RECIPE_STEPS.restartWriters, input: { unitId } },
];

export const otherWriters = Effect.fn("UnitChanges.otherWriters")(function* (
  unitId: Ids.UnitId,
  volumes: ReadonlyArray<Ids.VolumeId>,
) {
  const writers = yield* Effect.forEach(volumes, writersOf, { concurrency: 1 });
  return Arr.filter(
    Arr.dedupe(Arr.map(Arr.flatten(writers), (writer) => writer.unitId)),
    (unit) => unit !== unitId,
  );
});

/**
 * In the submission's transaction: a recipe run stops only the writers its operation locked and
 * was allowed to restart, so a writer that appeared since refuses it.
 */
export const refuseNewWriters = Effect.fn("UnitChanges.refuseNewWriters")(function* (
  unitId: Ids.UnitId,
  volumes: ReadonlyArray<Ids.VolumeId>,
  locked: ReadonlyArray<Ids.UnitId>,
) {
  const now = yield* otherWriters(unitId, volumes);
  if (!Arr.every(now, (unit) => locked.includes(unit))) {
    return yield* invalid("Another server started writing to these volumes: try again.");
  }
});

export const when = <A>(condition: boolean, items: ReadonlyArray<A>): ReadonlyArray<A> =>
  condition ? items : [];

/**
 * The pre-check for a change that starts an operation, given its extra checks: the API verifies
 * the caller's rights to all of them first, then engine readiness, so a refused caller never
 * learns the engine's state. A no-op in tests.
 */
export type Ready = (
  checks: ReadonlyArray<Check>,
) => Effect.Effect<void, Refusal | Invalid | StoreFailure | EngineOffline | EngineRecovering>;
