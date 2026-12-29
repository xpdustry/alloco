/** How a request changes a unit: saved at once, or by an operation when it has steps to run. */
import { type Events, Ids } from "@alloco/contract";
import type { Recipe } from "@alloco/contract/recipe-format";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import type { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { type ActionTargets, Authorizer, type Check, type Refusal } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import * as Journal from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import { RECIPE_STEPS, type RecipePhase } from "#recipes/RecipeSteps.ts";
import { writersOf } from "#storage/VolumeRows.ts";
import { preparationSteps } from "#storage/VolumeSteps.ts";
import type { Invalid, StoreFailure } from "#store/StoreErrors.ts";
import type { Tx } from "#store/WriteSql.ts";

import type { EngineRecovering } from "./UnitErrors.ts";
import { invalid, type UnitMount } from "./UnitSpecs.ts";

type Steps = ReadonlyArray<StepDefinitions.StepDefinition>;
type ChangeAction = "unit.create" | "unit.update" | "unit.delete" | "power.update";

interface Change<A extends ChangeAction, E> {
  readonly action: A;
  readonly targets: ActionTargets[A];
  /** What makes a repeat: the caller's request, never IDs made for it. */
  readonly request: unknown;
  readonly kind: string;
  readonly unitId: Ids.UnitId;
  readonly scope: Events.EventScope;
  readonly checks: ReadonlyArray<Check>;
  readonly locks: ReadonlyArray<Locks.ResourceLockKey>;
  readonly steps: Steps;
  /** What the operation records beside its steps, for later readers. */
  readonly input?: Readonly<Record<string, unknown>>;
  /** Runs in the commit that authorizes the change, and records its operation if it has one. */
  readonly write: (
    operationId: Ids.OperationId | null,
  ) => Effect.Effect<ReadonlyArray<Events.EventDraft>, E, Tx>;
}

/**
 * The API's check before an operation starts: the caller's rights first, then whether the engine
 * is ready, so that a refused caller never learns the engine's state.
 */
export type Ready = (
  checks: ReadonlyArray<Check>,
) => Effect.Effect<void, Refusal | Invalid | StoreFailure | EngineOffline | EngineRecovering>;

export const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const operationRunner = yield* OperationRunner;

  const keyOf = ({
    kind,
    unitId,
    request,
  }: Pick<Change<never, never>, "kind" | "unitId" | "request">) =>
    Crypto.sha256Hex(canonicalJson([kind, unitId, request]));

  /** Starts the operation of `change`, or answers with the one a repeated request started. */
  const submit = <A extends ChangeAction, E>(
    principal: PrincipalLoader.Principal,
    change: Change<A, E>,
    ready: Ready = () => Effect.void,
  ) => {
    const { action, targets, kind, scope, steps, locks, checks, input, write } = change;
    return ready(checks).pipe(
      Effect.andThen(
        operationRunner.submit<ChangeAction, E>(principal, action, targets, {
          kind,
          scope,
          steps,
          locks,
          input,
          requiredChecks: checks,
          refs: { requestKey: keyOf(change) },
          afterInsert: write,
        }),
      ),
    );
  };

  /** Saves `change` at once, or submits it when it has steps. */
  const save = <A extends ChangeAction, E>(
    principal: PrincipalLoader.Principal,
    change: Change<A, E>,
    ready: Ready,
  ): Effect.Effect<Ids.OperationId | null, Effect.Error<ReturnType<typeof submit<A, E>>>> =>
    change.steps.length > 0
      ? submit(principal, change, ready)
      : authorizer.run(
          principal,
          change.action,
          change.targets,
          Effect.fnUntraced(function* () {
            const running = yield* Journal.runningOf(keyOf(change));
            if (Option.isSome(running)) return { result: running.value };
            yield* Locks.assertUnlocked(change.locks);
            return { result: null, events: yield* change.write(null) };
          }),
          { additionalChecks: change.checks },
        );

  return { submit, save };
});

export const when = <A>(condition: boolean, items: ReadonlyArray<A>): ReadonlyArray<A> =>
  condition ? items : [];

/**
 * Prepares every mounted volume. An app's empty volume is filled from its image, which the step
 * `pinnedBy` pinned if the unit does not record it yet.
 */
export const prepareAll = (
  unitId: Ids.UnitId,
  mounts: ReadonlyArray<Pick<UnitMount, "volumeId" | "target">>,
  isGame: boolean,
  workerImage: string,
  pinnedBy?: string,
) =>
  Arr.flatMap(mounts, ({ volumeId, target: path }) =>
    preparationSteps(volumeId, {
      workerImage,
      seed: isGame ? undefined : { unitId, path, optional: true, pinnedBy },
    }),
  );

/** Runs a recipe's phase on the server's writable volumes, their other writers stopped. */
export const recipeRun = (
  run: {
    readonly unitId: Ids.UnitId;
    readonly recipeRevisionId: Ids.RecipeRevisionId;
    readonly workerImage: string;
  },
  recipe: Recipe,
  phase: RecipePhase,
  around: { readonly before?: Steps; readonly after?: Steps } = {},
): Steps => [
  { tag: RECIPE_STEPS.stopWriters, input: { unitId: run.unitId } },
  ...(around.before ?? []),
  ...Arr.map(
    phase === "install" ? recipe.install : (recipe[phase] ?? recipe.install),
    (_, index) => ({ tag: RECIPE_STEPS.step, input: { ...run, phase, index } }),
  ),
  ...(around.after ?? []),
  { tag: RECIPE_STEPS.restartWriters, input: { unitId: run.unitId } },
];

export const otherWriters = Effect.fn("UnitSubmissions.otherWriters")(function* (
  unitId: Ids.UnitId,
  volumes: ReadonlyArray<Ids.VolumeId>,
) {
  const writers = yield* Effect.forEach(volumes, writersOf, { concurrency: 1 });
  const units = Arr.dedupe(Arr.map(Arr.flatten(writers), (writer) => writer.unitId));
  return Arr.filter(units, (unit) => unit !== unitId);
});

/** A recipe run stops only the writers its request locked: one that came since refuses it. */
export const refuseNewWriters = Effect.fn("UnitSubmissions.refuseNewWriters")(function* (
  unitId: Ids.UnitId,
  volumes: ReadonlyArray<Ids.VolumeId>,
  locked: ReadonlyArray<Ids.UnitId>,
) {
  const writers = yield* otherWriters(unitId, volumes);
  if (!writers.every((unit) => locked.includes(unit))) {
    return yield* invalid("Another server started writing to these volumes: try again.");
  }
});
