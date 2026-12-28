import { Access, Catalog, Ids } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { type SqlError } from "effect/sql";
import * as Struct from "effect/Struct";

import { type Check, Authorizer } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { fetchUnit, type Located } from "#catalog/UnitRows.ts";
import { callerSees, refuseDependants, staleUnit } from "#catalog/Units.ts";
import * as Locks from "#ops/Locks.ts";
import * as Repeats from "#ops/OperationRepeats.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import { DEFAULT_VOLUMES_DIR } from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";

import * as MovedValues from "./MovedValues.ts";
import { checkOnly, prepareAll, when, type Change, type Ready } from "./UnitChangePlans.ts";
import { makeUnitCreation } from "./UnitCreation.ts";
import { makeUnitDeploys } from "./UnitDeploys.ts";
import * as UnitEdits from "./UnitEdits.ts";
import { sealAll, type AskedSpec, type StoredVariable } from "./UnitSpecs.ts";
import { UNIT_STEPS } from "./UnitSteps.ts";

export interface Options {
  /**
   * alloco's own pinned image, used for volume preparation, recipe steps and image-user lookups.
   */
  readonly workerImage: string;
  /** The parent directory for volumes created with a new server. */
  readonly volumesDir?: string | undefined;
}

type ChangeAction = "unit.create" | "unit.update" | "unit.delete" | "power.update";
type SyncChange<A extends ChangeAction, E> = Omit<Change<A, E>, "steps">;
type OperationChange<A extends ChangeAction, E> = SyncChange<A, E> & {
  readonly steps: Arr.NonEmptyReadonlyArray<StepDefinitions.StepDefinition>;
};

const requestKey = <A extends ChangeAction, E>(change: SyncChange<A, E>) =>
  Crypto.sha256Hex(canonicalJson([change.kind, change.unitId, change.request]));

export const makeUnitChangeCommits = Effect.fnUntraced(function* ({
  workerImage,
}: {
  readonly workerImage: string;
}) {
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

type Shape = Effect.Success<ReturnType<typeof make>>;

export class UnitChanges extends Context.Service<UnitChanges, Shape>()(
  "alloco/units/UnitChanges",
) {}

const make = Effect.fn("UnitChanges.make")(function* (options: Options) {
  const volumesDir = options.volumesDir ?? DEFAULT_VOLUMES_DIR;
  const { workerImage } = options;
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;
  const managedFiles = yield* ManagedFiles;
  const commits = yield* makeUnitChangeCommits({ workerImage });
  const { commit, commitOperation, answer } = commits;
  const { create } = yield* makeUnitCreation({ volumesDir, workerImage, commits });
  const { deploy, source, cancelDeploy, runRecipe } = yield* makeUnitDeploys({
    workerImage,
    commitOperation,
  });

  const applyFresh = Effect.fn("UnitChanges.applyFresh")(function* (
    principal: PrincipalLoader.Principal,
    checked: Catalog.Unit,
    input: Catalog.UnitUpdate,
    values: ReadonlyArray<StoredVariable>,
    operationId: Ids.OperationId | null,
  ) {
    const current = yield* fetchUnit(checked.id);
    // What the edit takes was read off `checked`: limits it leaves alone there may be a resize
    // of the server as someone else has saved it since.
    if (current.unit.revision !== checked.revision) {
      return yield* staleUnit(current.unit, checked.revision);
    }
    const plan = yield* UnitEdits.planEdit(current, input, values);
    const now = yield* Clock.currentTimeMillis;
    const { actor } = yield* PrincipalLoader.loadSubject(principal, now);
    return yield* UnitEdits.applyEdit(plan, input, {
      sees: callerSees(principal),
      filedAs: { actor: PrincipalLoader.actorKey(actor), operationId },
      secrets,
      pinned: null,
      values,
    });
  });

  /**
   * Seals the secrets a move sets, in a commit of their own, so no plaintext reaches the journal.
   * Nothing refers to them until the move is saved: a refused move leaves only versions the store
   * purges as unreferenced (`Secrets.purgeUnreferenced`).
   */
  const sealedValues = (
    principal: PrincipalLoader.Principal,
    located: Located,
    plan: UnitEdits.EditPlan,
    checks: ReadonlyArray<Check>,
  ) => {
    const plain = Arr.map(plan.values, (value) => ({
      key: value.key,
      secret: value.kind === "secret",
      value: value.value ?? "",
    }));
    if (!Arr.some(plain, (value) => value.secret)) {
      return Effect.succeed(
        Arr.map(plain, (value): StoredVariable => ({
          key: value.key,
          kind: "value",
          value: value.value,
        })),
      );
    }
    const unitId = located.unit.id;
    return authorizer.run(
      principal,
      "unit.update",
      { unit: unitId },
      () =>
        Effect.map(sealAll(secrets, located.organisationId, plain), (result) => ({
          result,
          events: [],
        })),
      { additionalChecks: checks },
    );
  };

  /**
   * Edits a server against the revision the caller read.
   * - A catalog-only edit is saved by the request itself.
   * - An edit that also changes the running container's limits is saved the same way, then an
   *   operation applies the limits.
   * - An edit that must first pin an image or prepare volumes (a "staged" edit) runs an operation
   *   that does that, then saves the whole edit in one commit. Until then nothing in the server's
   *   configuration is saved (volume ownership claims and preparation from `resolve` do persist
   *   once disk permissions are written). The request still validates a staged edit in a
   *   rolled-back savepoint before starting the operation.
   */
  const update = Effect.fn("UnitChanges.update")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
    input: Catalog.UnitUpdate,
    ready: Ready = () => Effect.void,
  ) {
    const located = yield* readDb.read(fetchUnit(unitId));
    const plan = yield* readDb.read(UnitEdits.planEdit(located, input));
    const mounts = plan.mounts;
    const touched =
      mounts === null
        ? []
        : Arr.dedupe([...Arr.map(mounts.attach, (mount) => mount.volumeId), ...mounts.detach]);
    const pinning = Option.isSome(plan.spec);
    const sent =
      plan.values.length === 0
        ? null
        : {
            basis: yield* readDb.read(MovedValues.basisOf(unitId, plan.values)),
            secret:
              Arr.some(plan.values, ({ kind }) => kind === "secret") ||
              (yield* readDb.read(MovedValues.replacesSecret(unitId, plan.values))),
          };
    const settings = { scope: Access.unitScope(unitId) };
    const resized =
      input.limits !== undefined && !UnitEdits.sameLimits(input.limits, located.unit.limits);
    const checks: ReadonlyArray<Check> = [
      ...when(resized, [{ action: "unit.resize" as const, targets: { unit: unitId } }]),
      ...when(plan.moved, [
        { action: "config.write" as const, targets: settings },
        // Another revision is another version of what runs: an update, as running one is.
        { action: "power.update" as const, targets: { unit: unitId } },
      ]),
      ...when(sent?.secret === true, [{ action: "secret.write" as const, targets: settings }]),
      ...when(pinning && located.unit.recipeId === null, [
        { action: "unit.custom" as const, targets: { project: located.unit.projectId } },
      ]),
      ...Arr.map(touched, (volume) => ({ action: "volume.update" as const, targets: { volume } })),
    ];
    const values = yield* sealedValues(principal, located, plan, checks);
    // What is journaled: the edit without its values, which travel sealed.
    const request = Struct.omit(input, ["values"]);
    const moving =
      sent === null
        ? null
        : { basis: sent.basis, repeat: yield* readDb.read(MovedValues.repeatOf(values)) };
    const staged = UnitEdits.needsSteps(plan);
    const lockedVolumes = Arr.dedupe([
      ...(mounts === null ? [] : Arr.map(mounts.wanted, (mount) => mount.volumeId)),
      ...touched,
      ...Arr.map(plan.unprepared, (mount) => mount.volumeId),
    ]);
    const volumeLocks = Arr.map(lockedVolumes, Locks.volumeLock);
    const limits: ReadonlyArray<StepDefinitions.StepDefinition> = plan.liveLimits
      ? [{ tag: UNIT_STEPS.limits, input: { unitId } }]
      : [];
    const steps: ReadonlyArray<StepDefinitions.StepDefinition> = staged
      ? [
          {
            tag: UNIT_STEPS.resolve,
            input: {
              unitId,
              spec: Option.getOrNull(plan.spec),
              workerImage,
              volumes: yield* readDb.read(UnitEdits.mountedAfter(plan)),
            },
          },
          ...prepareAll(
            unitId,
            plan.unprepared,
            located.unit.kind === "game",
            workerImage,
            pinning ? UNIT_STEPS.resolve : undefined,
          ),
          {
            tag: UNIT_STEPS.commitEdit,
            input: {
              unitId,
              request,
              ...(moving === null ? {} : { values, basis: moving.basis }),
            },
          },
          ...limits,
        ]
      : limits;
    const operationId = yield* commit(
      principal,
      {
        action: "unit.update",
        targets: { unit: unitId },
        // A repeat asks for the same values; a secret counts by its keyed digest.
        request: moving === null ? request : { ...request, values: moving.repeat },
        kind: "unit.update",
        unitId,
        scope: Access.unitScope(unitId),
        checks,
        // A staged edit locks its volumes while preparing them; other edits only need them
        // unlocked while saving.
        locks: staged ? [Locks.unitLock(unitId), ...volumeLocks] : [Locks.unitLock(unitId)],
        steps,
        write: (operationId) =>
          staged
            ? Effect.as(
                checkOnly(applyFresh(principal, located.unit, request, values, operationId)),
                [],
              )
            : Effect.andThen(
                Locks.assertUnlocked(volumeLocks),
                applyFresh(principal, located.unit, request, values, operationId),
              ),
      },
      ready,
    );
    // Already saved: redact secret files it stopped managing now (or on the watcher's next pass).
    if (!staged) {
      yield* managedFiles.redactDropped(unitId, null).pipe(
        Effect.catchTags({
          HostFsError: (error) => Effect.logWarning("a dropped managed file stayed", error),
          SymlinkRefused: (error) => Effect.logWarning("a dropped managed file stayed", error),
        }),
      );
    }
    return yield* answer(unitId, operationId);
  });

  const remove = Effect.fn("UnitChanges.remove")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
  ) {
    const located = yield* readDb.read(fetchUnit(unitId));
    return yield* commitOperation(
      principal,
      {
        action: "unit.delete",
        targets: { unit: unitId },
        request: {},
        kind: "unit.delete",
        unitId,
        scope: Access.projectScope(located.unit.projectId),
        checks: [],
        // Lock its volumes too: once the container is gone, the delete redacts any secret-holding
        // managed files it rendered in them (plain files stay intact).
        locks: [
          Locks.unitLock(unitId),
          ...Arr.map(located.unit.config.mounts, (mount) => Locks.volumeLock(mount.volumeId)),
        ],
        steps: [{ tag: UNIT_STEPS.delete, input: { unitId } }],
        write: () =>
          Effect.as(
            Effect.flatMap(fetchUnit(unitId), (found) =>
              refuseDependants(found, callerSees(principal)),
            ),
            [],
          ),
      },
      // The API already refuses this while the engine is down.
      () => Effect.void,
    );
  });

  return { create, update, remove, runRecipe, deploy, source, cancelDeploy };
});

export const layer = (options: Options) => Layer.effect(UnitChanges, make(options));
