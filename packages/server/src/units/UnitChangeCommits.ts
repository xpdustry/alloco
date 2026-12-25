import { Ids, Catalog } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { type SqlError } from "effect/sql";

import { Authorizer } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { fetchUnit } from "#catalog/UnitRows.ts";
import * as Locks from "#ops/Locks.ts";
import * as Repeats from "#ops/OperationRepeats.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import { ReadDb } from "#store/ReadDb.ts";

import type { Change, Ready } from "./UnitChangePlans.ts";
import type { AskedSpec } from "./UnitSpecs.ts";
import { UNIT_STEPS } from "./UnitSteps.ts";

interface UnitChangeCommitsDependencies {
  readonly workerImage: string;
}

type ChangeAction =
  | "unit.create"
  | "unit.update"
  | "unit.delete"
  | "power.update"
  | "power.redeploy";
type SyncChange<A extends ChangeAction, E> = Omit<Change<A, E>, "steps">;
type OperationChange<A extends ChangeAction, E> = SyncChange<A, E> & {
  readonly steps: Arr.NonEmptyReadonlyArray<StepDefinitions.StepDefinition>;
};

const requestKey = <A extends ChangeAction, E>(change: SyncChange<A, E>) =>
  Crypto.sha256Hex(canonicalJson([change.kind, change.unitId, change.request]));

export const makeUnitChangeCommits = Effect.fnUntraced(function* ({
  workerImage,
}: UnitChangeCommitsDependencies) {
  const authorizer = yield* Authorizer;
  const operationRunner = yield* OperationRunner;
  const readDb = yield* ReadDb;

  const commitSync = <A extends ChangeAction, E>(
    principal: PrincipalLoader.Principal,
    change: SyncChange<A, E>,
  ) => {
    const key = requestKey(change);
    return authorizer
      .run(
        principal,
        change.action,
        change.targets,
        () =>
          Repeats.answerRepeat(key).pipe(
            Effect.andThen(Locks.assertUnlocked(change.locks)),
            Effect.andThen(change.write(null)),
            Effect.map((events) => ({ result: null, events })),
          ),
        { additionalChecks: change.checks },
      )
      .pipe(Repeats.orRunning);
  };

  const commitOperation = <A extends ChangeAction, E>(
    principal: PrincipalLoader.Principal,
    change: OperationChange<A, E>,
    ready: Ready,
  ) => {
    const key = requestKey(change);
    return ready(change.checks).pipe(
      Effect.andThen(
        operationRunner.submit<ChangeAction, E | Repeats.AlreadyRunning | SqlError.SqlError>(
          principal,
          change.action,
          change.targets,
          {
            kind: change.kind,
            scope: change.scope,
            steps: change.steps,
            locks: change.locks,
            requiredChecks: change.checks,
            refs: { requestKey: key },
            input: change.input,
            beforeInsert: () => Repeats.answerRepeat(key),
            afterInsert: (operationId) => change.write(operationId),
          },
        ),
      ),
      Repeats.orRunning,
    );
  };

  const commit = <A extends ChangeAction, E>(
    principal: PrincipalLoader.Principal,
    change: Change<A, E>,
    ready: Ready,
  ) =>
    Arr.isReadonlyArrayNonEmpty(change.steps)
      ? commitOperation(principal, { ...change, steps: change.steps }, ready)
      : commitSync(principal, change);

  /**
   * The step that pins and records `spec`, if needed. For a create, its failure undoes the create,
   * including the volumes created with it.
   */
  const processStep = (
    unitId: Ids.UnitId,
    spec: AskedSpec | undefined,
    recipeRevisionId: Ids.RecipeRevisionId | null,
    creating?: { readonly volumes: ReadonlyArray<Ids.VolumeId> },
  ): ReadonlyArray<StepDefinitions.StepDefinition> =>
    spec === undefined
      ? []
      : [
          {
            tag: UNIT_STEPS.process,
            input: { unitId, spec, recipeRevisionId, workerImage, ...(creating && { creating }) },
          },
        ];

  const answer = (unitId: Ids.UnitId, operationId: Ids.OperationId | null) =>
    Effect.map(
      readDb.read(fetchUnit(unitId), { snapshot: true }),
      (located): Catalog.UnitChange => ({ unit: located.unit, operationId }),
    );

  return { processStep, commit, commitOperation, answer };
});

export type UnitChangeCommits = Effect.Success<ReturnType<typeof makeUnitChangeCommits>>;
