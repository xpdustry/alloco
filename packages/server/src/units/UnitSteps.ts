/**
 * Operation steps for direct server changes:
 * - create: pin and record a new server's process;
 * - edit: pin the process and claim volumes, then save the whole edit in one commit;
 * - apply limits to the running container;
 * - ask the registry for the image again when a recipe run asks for it;
 * - put a deploy's image on the server;
 * - start or restart;
 * - delete.
 * Each step is idempotent and checks the current state when it runs, not what the request saw.
 */
import {
  Access,
  Catalog,
  Errors,
  type Events,
  Ids,
  OperationSteps,
  Retention,
} from "@alloco/contract";
import { resourceChanged, resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { refuseCustomProcess } from "#access/OrganisationService.ts";
import { backupsHolding, claimDeletion } from "#backups/BackupRecords.ts";
import { fetchUnit, type Located } from "#catalog/UnitRows.ts";
import { refuseDependants, retireUnit, seesNone } from "#catalog/UnitService.ts";
import { RouteSignal } from "#domains/RouteSignal.ts";
import * as Journal from "#ops/Journal.ts";
import { saidBy, StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import { mutateInTx } from "#storage/ManagedPlaces.ts";
import { claimVolume, settleOwnership } from "#storage/VolumeMounts.ts";
import { fetchVolume } from "#storage/VolumeRows.ts";
import { Volumes } from "#storage/VolumeService.ts";
import * as EndedAlerts from "#store/EndedAlerts.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import type { Conflict } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import * as DeployStep from "./DeployStep.ts";
import * as ImagePins from "./ImagePins.ts";
import * as MovedValues from "./MovedValues.ts";
import { readUnit, waiting } from "./reconciler/ReconcileRows.ts";
import { UnitContainers, writeDesired } from "./UnitContainers.ts";
import * as UnitEdits from "./UnitEdits.ts";
import { UnitReconciler } from "./UnitReconciler.ts";
import * as UnitRestart from "./UnitRestart.ts";
import { AskedSpec, heldDigest, recordedProcess, StoredVariable } from "./UnitSpecs.ts";
import * as VolumeMounters from "./VolumeMounters.ts";

export const UNIT_STEPS = OperationSteps.UNIT;

const ProcessInput = Schema.Struct({
  unitId: Ids.UnitId,
  spec: AskedSpec,
  recipeRevisionId: Schema.NullOr(Ids.RecipeRevisionId),
  workerImage: Schema.String,
  creating: Schema.optionalKey(Schema.Struct({ volumes: Schema.Array(Ids.VolumeId) })),
});

const UnitInput = Schema.Struct({ unitId: Ids.UnitId });

const AskedByRow = Schema.Struct({ actor: Access.Actor });

const askedBy = (operation: Ids.OperationId) =>
  ReadSql.use((sql) => sql`SELECT actor FROM operation WHERE id = ${operation}`).pipe(
    Rows.one(AskedByRow),
    Effect.map(({ actor }) => actor),
  );

const ResolveInput = Schema.Struct({
  unitId: Ids.UnitId,
  /** The process the edit pins; `null` to keep the recorded one. */
  spec: Schema.NullOr(AskedSpec),
  workerImage: Schema.String,
  /**
   * The volumes the unit mounts after the edit; each must be owned by the unit's user to prepare.
   */
  volumes: Schema.Array(Ids.VolumeId),
});

/**
 * The resolve step's checkpoint: the pinned image and the spec resolved from it.
 * `storage/VolumeProvisioner.ts` (`PinnedState`) reads `imageDigest` from this checkpoint.
 */
const Resolved = Schema.Struct({
  imageDigest: Schema.String,
  spec: Schema.optionalKey(ContainerSpec.UnitSpec),
});
const decodeResolved = Schema.decodeUnknownEffect(Resolved);

const CommitEditInput = Schema.Struct({
  unitId: Ids.UnitId,
  /** The edit without its `values`: those come sealed. */
  request: Catalog.UnitUpdate,
  values: Schema.optionalKey(Schema.Array(StoredVariable)),
  /** What each of `values` replaced when the move was asked for; absent before it was kept. */
  basis: Schema.optionalKey(MovedValues.Basis),
});
const CommitEditCheckpoint = Schema.Struct({ committed: Schema.Boolean });

const CreateInput = Schema.Struct({ made: Schema.Array(Ids.VolumeId) });
const decodeCreateInput = Schema.decodeUnknownOption(CreateInput);

const RestartInput = Schema.Struct({
  unitId: Ids.UnitId,
  /**
   * `start` starts a stopped unit; `restart` restarts a running unit and leaves a stopped one
   * alone; `resume` starts any unit that should be running, a crashed one too, and restarts it
   * unless it runs its saved spec already. One that waits for its dependencies goes on waiting.
   */
  mode: UnitRestart.Mode,
});

const RestartCheckpoint = Schema.Struct({ running: Schema.Boolean });

export const specs = {
  process: StepDefinitions.spec(UNIT_STEPS.process, ProcessInput, ImagePins.PinnedImage),
  resolve: StepDefinitions.spec(UNIT_STEPS.resolve, ResolveInput, Resolved),
  commitEdit: StepDefinitions.spec(UNIT_STEPS.commitEdit, CommitEditInput, CommitEditCheckpoint),
  repin: StepDefinitions.spec(UNIT_STEPS.repin, UnitInput, ImagePins.PinnedImage),
  repinned: StepDefinitions.spec(UNIT_STEPS.repinned, UnitInput, Schema.Never),
  limits: StepDefinitions.spec(UNIT_STEPS.limits, UnitInput, Schema.Never),
  delete: StepDefinitions.spec(UNIT_STEPS.delete, UnitInput, Schema.Never),
  restart: StepDefinitions.spec(UNIT_STEPS.restart, RestartInput, RestartCheckpoint),
  deploy: DeployStep.spec,
};

const isRefused = Schema.is(StepRefused);

/** Maps a refusal to `StepRefused`: the step wrote nothing, and retrying would not help. */
const refuse = (refused: { readonly message: string }) =>
  StepRefused.make({ reason: refused.message });

/** A refusal a client acts on, as it would on the same answer to the request itself. */
const refuseConflict = ({ code, detail }: Conflict) =>
  StepRefused.make({ reason: detail, problem: Errors.Conflict.make({ code, detail }) });

/**
 * The request already checked that its caller sees every unit the edit starts after, so the
 * commit step does not check it again.
 */
const ALREADY_CHECKED = () => Effect.succeed(true);

interface Shape {
  readonly steps: StepDefinitions.HandlerMap<(typeof specs)[keyof typeof specs]>;
}

export class UnitSteps extends Context.Service<UnitSteps, Shape>()("alloco/units/UnitSteps") {}

const make = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;
  const routeSignal = yield* RouteSignal;
  const reconciler = yield* UnitReconciler;
  const containers = yield* UnitContainers;
  const managedFiles = yield* ManagedFiles;
  const volumes = yield* Volumes;
  const { runtimeOf } = yield* VolumeMounters.make;
  const { pinOnce, digestIn, concrete } = yield* ImagePins.make;
  const deploy = yield* DeployStep.make;

  /**
   * Records the pinned process as the unit's desired spec and claims every mounted volume for the
   * unit's user, refusing a volume another user owns. This happens here because the image's
   * default user is only known now.
   */
  const recordBody = Effect.fn("UnitSteps.recordBody")(function* (
    input: typeof ProcessInput.Type,
    spec: ContainerSpec.UnitSpec,
    imageDigest: string,
    now: number,
  ) {
    const located = yield* fetchUnit(input.unitId);
    if (input.recipeRevisionId === null) yield* refuseCustomProcess(located.organisationId);
    yield* writeDesired({
      unitId: input.unitId,
      recipeRevisionId: input.recipeRevisionId,
      imageDigest: yield* digestIn(located.unit.projectId, spec.image, imageDigest),
      spec,
      specId: yield* Ids.make("spc"),
      now,
    });
    const adopted = yield* settleOwnership(input.unitId, spec.user, now);
    return {
      result: undefined,
      events: [
        resourceChanged({
          scope: Access.unitScope(input.unitId),
          resourceId: input.unitId,
          revision: located.unit.revision,
          kind: "unit",
          now,
        }),
        ...adopted,
      ],
    };
  });

  /** Removes the unit and the volumes its create made, leaving the same state as a delete. */
  const undoBody = Effect.fn("UnitSteps.undoBody")(function* (
    operationId: Ids.OperationId,
    unitId: Ids.UnitId,
    made: ReadonlyArray<Ids.VolumeId>,
  ) {
    // Read on every attempt: a full disk can hold the commit back for long.
    const now = yield* Clock.currentTimeMillis;
    const sql = yield* WriteSql;
    const located = yield* fetchUnit(unitId);
    const actor = yield* askedBy(operationId);
    const { events } = yield* mutateInTx(unitId, retireUnit(located, actor, now));
    const project = Access.projectScope(located.unit.projectId);
    const [, alerts] = yield* EndedAlerts.during(
      Effect.forEach(
        made,
        (volume) => sql`
          UPDATE volume SET deleted_at = ${now}, updated_at = ${now}
          WHERE id = ${volume} AND deleted_at IS NULL
        `,
        { concurrency: 1, discard: true },
      ),
    );
    const gone = Arr.map(made, (resourceId) =>
      resourceDeleted({ scope: project, resourceId, now }),
    );
    return { result: undefined, events: [...events, ...gone, ...alerts] };
  });

  /** Undoes a create whose process could not be recorded; the failure is reported to the caller. */
  const undoCreate = Effect.fn("UnitSteps.undoCreate")(function* (
    context: StepDefinitions.StepContext,
    input: typeof ProcessInput.Type,
    made: ReadonlyArray<Ids.VolumeId>,
    failure: StepDefinitions.StepError,
  ) {
    // On a re-run after the undo committed, the unit is already gone.
    yield* context
      .commitStepData(undoBody(context.operationId, input.unitId, made))
      .pipe(Effect.catchTags({ NotFound: () => Effect.void }));
    yield* managedFiles.removeSources(input.unitId).pipe(Effect.ignore);
    // The volumes never reached the disk; free their allocations now instead of on the next sweep.
    if (made.length > 0) yield* volumes.finishDeletes.pipe(Effect.ignore);
    return yield* isRefused(failure) ? failure : StepRefused.make(saidBy(failure));
  });

  const recordProcess = Effect.fn("UnitSteps.recordProcess")(function* (
    context: StepDefinitions.StepContext,
    input: typeof ProcessInput.Type,
    checkpoint: StepDefinitions.Checkpoint<typeof ImagePins.PinnedImage.Type>,
  ) {
    const located = yield* readDb.read(fetchUnit(input.unitId));
    const saved = yield* checkpoint.read;
    const imageDigest = yield* pinOnce(
      saved,
      checkpoint.write,
      located.unit.projectId,
      input.spec.image,
    );
    const spec = yield* concrete(
      context,
      located.unit.projectId,
      input.spec,
      imageDigest,
      input.workerImage,
    );
    const now = yield* Clock.currentTimeMillis;
    yield* context
      .commitStepData(recordBody(input, spec, imageDigest, now))
      .pipe(Effect.catchTags({ Conflict: refuse, VolumeOwnershipConflict: refuse }));
  });

  const process = StepDefinitions.define(specs.process, {
    run: (context, input, checkpoint) => {
      const recorded = recordProcess(context, input, checkpoint);
      const made = input.creating?.volumes;
      return made === undefined
        ? recorded
        : recorded.pipe(Effect.catch((failure) => undoCreate(context, input, made, failure)));
    },
  });

  /** Pins and resolves an edit's spec once; the step checkpoint keeps the result. */
  const resolvedSpec = Effect.fn("UnitSteps.resolvedSpec")(function* (
    context: StepDefinitions.StepContext,
    unitId: Ids.UnitId,
    spec: AskedSpec,
    workerImage: string,
    checkpoint: StepDefinitions.Checkpoint<typeof Resolved.Type>,
  ) {
    const saved = yield* checkpoint.read;
    if (Option.isSome(saved) && saved.value.spec !== undefined) return saved.value.spec;
    const located = yield* readDb.read(fetchUnit(unitId));
    const held = yield* readDb.read(heldDigest(unitId, spec.image));
    const imageDigest = yield* pinOnce(
      saved,
      checkpoint.write,
      located.unit.projectId,
      spec.image,
      held,
    );
    const resolved = yield* concrete(
      context,
      located.unit.projectId,
      spec,
      imageDigest,
      workerImage,
    );
    yield* checkpoint.write({ imageDigest, spec: resolved });
    return resolved;
  });

  const editUser = Effect.fn("UnitSteps.editUser")(function* (
    context: StepDefinitions.StepContext,
    input: typeof ResolveInput.Type,
    checkpoint: StepDefinitions.Checkpoint<typeof Resolved.Type>,
  ) {
    if (input.spec !== null) {
      const spec = yield* resolvedSpec(
        context,
        input.unitId,
        input.spec,
        input.workerImage,
        checkpoint,
      );
      return spec.user;
    }
    const { before } = yield* readDb.read(recordedProcess(input.unitId));
    if (before === null) {
      return yield* StepRefused.make({
        reason: `${input.unitId} has no process to mount volumes for yet.`,
      });
    }
    return before.user;
  });

  /**
   * An edit's first step, before anything is saved: pins the new image, resolves its user, and
   * claims each volume the unit will mount for that user. Preparation only chowns a volume to the
   * owner recorded in the catalog, so the owner must be claimed here first.
   */
  const resolve = StepDefinitions.define(specs.resolve, {
    run: Effect.fn("UnitSteps.resolve")(function* (context, input, checkpoint) {
      const user = yield* editUser(context, input, checkpoint);
      if (input.volumes.length === 0) return;
      const now = yield* Clock.currentTimeMillis;
      yield* context
        .commitStepData(
          Effect.map(
            Effect.forEach(input.volumes, (volume) => claimVolume(volume, user, now), {
              concurrency: 1,
            }),
            (claimed) => ({ result: undefined, events: Arr.flatten(claimed) }),
          ),
        )
        .pipe(Effect.catchTags({ VolumeOwnershipConflict: refuse }));
    }),
  });

  const neverResolved = () => StepFailed.make({ reason: "the edit's process was never resolved" });

  const pinnedFor = Effect.fn("UnitSteps.pinnedFor")(function* (
    operationId: Ids.OperationId,
    plan: UnitEdits.EditPlan,
  ) {
    if (Option.isNone(plan.spec)) return null;
    const state = yield* Journal.stepStateByTag(operationId, UNIT_STEPS.resolve);
    if (Option.isNone(state)) return yield* neverResolved();
    const resolved = yield* decodeResolved(state.value).pipe(
      Effect.mapError((error) =>
        StepFailed.make({ reason: `Cannot read the resolved process. ${error.message}` }),
      ),
    );
    if (resolved.spec === undefined) return yield* neverResolved();
    const spec = resolved.spec;
    const imageDigest = yield* digestIn(
      plan.located.unit.projectId,
      spec.image,
      resolved.imageDigest,
    );
    const pinned: UnitEdits.Pinned = { spec, imageDigest };
    return pinned;
  });

  /**
   * Saves the edit in one commit, after its process is pinned and its volumes are prepared. The
   * plan is rebuilt inside the transaction. The whole edit is refused (nothing written) if the
   * unit's revision changed since the request read it, or the edit no longer fits the node's
   * current state. Writes `committed: true` to the step checkpoint in the same transaction, so a
   * crash before the runner marks the step `done` never replays the edit.
   */
  const commitBody = Effect.fn("UnitSteps.commitBody")(function* (
    operationId: Ids.OperationId,
    stepIdx: number,
    input: typeof CommitEditInput.Type,
  ) {
    if (input.basis !== undefined)
      yield* MovedValues.refuseSavedMeanwhile(input.unitId, input.basis);
    const located = yield* fetchUnit(input.unitId);
    const values = input.values ?? [];
    const plan = yield* UnitEdits.planEdit(located, input.request, values);
    const pinned = yield* pinnedFor(operationId, plan);
    // Filed under whoever asked for the edit, as the operation that saves it is.
    const operation = yield* Journal.readOperation(operationId);
    const actor = Option.match(operation, {
      onNone: () => "system",
      onSome: (found) => found.actor,
    });
    const events = yield* UnitEdits.applyEdit(plan, input.request, {
      sees: ALREADY_CHECKED,
      filedAs: { actor, operationId },
      secrets,
      pinned,
      values,
    });
    yield* Journal.writeStepStateInTx(operationId, stepIdx, '{"committed":true}');
    return { result: undefined, events };
  });

  const commitEdit = StepDefinitions.define(specs.commitEdit, {
    run: Effect.fn("UnitSteps.commitEdit")(function* (context, input, checkpoint) {
      const saved = yield* checkpoint.read;
      if (Option.isNone(saved)) {
        yield* context
          .commitStepData(commitBody(context.operationId, context.stepIdx, input))
          .pipe(Effect.catchTags({ Invalid: refuse, Conflict: refuseConflict, NotFound: refuse }));
      }
      // The edit is saved. If the host refuses to remove a file, the watcher retries it later.
      yield* managedFiles.redactDropped(input.unitId, context.operationId).pipe(
        Effect.catchTags({
          HostFsError: (error) => Effect.logWarning("a dropped managed file stayed", error),
          SymlinkRefused: (error) => Effect.logWarning("a dropped managed file stayed", error),
        }),
      );
    }),
  });

  /**
   * Resolves the image the unit's process names afresh, before a recipe run changes anything. Its
   * checkpoint holds the digest for `repinned`.
   */
  const repin = StepDefinitions.define(specs.repin, {
    run: Effect.fn("UnitSteps.repin")(function* (_context, input, checkpoint) {
      const located = yield* readDb.read(fetchUnit(input.unitId));
      const { before } = yield* readDb.read(recordedProcess(input.unitId));
      if (before === null) return;
      const saved = yield* checkpoint.read;
      yield* pinOnce(saved, checkpoint.write, located.unit.projectId, before.image);
    }),
  });

  const repinnedBody = Effect.fn("UnitSteps.repinnedBody")(function* (
    operationId: Ids.OperationId,
    unitId: Ids.UnitId,
    now: number,
  ) {
    const state = yield* Journal.stepStateByTag(operationId, UNIT_STEPS.repin);
    const { before, from } = yield* recordedProcess(unitId);
    if (Option.isNone(state) || before === null) return { result: undefined };
    const { imageDigest } = yield* decodeResolved(state.value).pipe(
      Effect.mapError((error) =>
        StepFailed.make({ reason: `Cannot read the resolved image. ${error.message}` }),
      ),
    );
    const located = yield* fetchUnit(unitId);
    yield* writeDesired({
      unitId,
      recipeRevisionId: from,
      imageDigest,
      spec: before,
      specId: yield* Ids.make("spc"),
      now,
    });
    return {
      result: undefined,
      events: [
        resourceChanged({
          scope: Access.unitScope(unitId),
          resourceId: unitId,
          revision: located.unit.revision,
          kind: "unit",
          now,
        }),
      ],
    };
  });

  /** Saves what `repin` resolved, once the recipe's steps are through and before its restart. */
  const repinned = StepDefinitions.define(specs.repinned, {
    run: Effect.fn("UnitSteps.repinned")(function* (context, input) {
      const now = yield* Clock.currentTimeMillis;
      yield* context.commitStepData(repinnedBody(context.operationId, input.unitId, now));
    }),
  });

  /**
   * Applies the unit's recorded limits to its running container, then records them as applied.
   * Until the engine confirms, the server shows as needing a restart.
   */
  const limits = StepDefinitions.define(specs.limits, {
    run: (_context, input) => containers.applyLimits(input.unitId),
  });

  /**
   * The volumes created with `located` if its setup never completed. A delete removes them too,
   * as a failed create would have.
   */
  const unfinishedVolumes = Effect.fn("UnitSteps.unfinishedVolumes")(function* (located: Located) {
    const setup = located.unit.setup;
    if (setup === null || setup.state === "done") return [];
    const operation = yield* Journal.readOperation(setup.operationId);
    const input = Option.flatMap(operation, (found) => decodeCreateInput(found.input));
    return Option.match(input, { onNone: () => [], onSome: (found) => found.made });
  });

  /**
   * Deletes each of `volumes` no other server mounts and no backup holds, inside the caller's
   * transaction. Returns the deletions to publish.
   */
  const deleteUnheld = Effect.fn("UnitSteps.deleteUnheld")(function* (
    volumes: ReadonlyArray<Ids.VolumeId>,
    now: number,
  ) {
    const sql = yield* WriteSql;
    const events: Array<Events.EventDraft> = [];
    for (const id of volumes) {
      const volume = yield* fetchVolume(id).pipe(
        Effect.asSome,
        Effect.catchTags({ NotFound: () => Effect.succeedNone }),
      );
      if (Option.isNone(volume) || volume.value.mounters.length > 0) continue;
      const backups = yield* backupsHolding(id);
      const held = (backup: (typeof backups)[number]) =>
        Retention.isTransfer(backup.kind)
          ? backup.state === "running" || backup.pinned > 0
          : backup.state !== "failed";
      if (Arr.some(backups, held)) continue;
      // Its exports and uploads go with it; the next backup sweep finishes their deletion.
      for (const backup of Arr.filter(backups, (each) => Retention.isTransfer(each.kind))) {
        const claimed = yield* claimDeletion(backup, now);
        events.push(...claimed.events);
      }
      const [, alerts] = yield* EndedAlerts.during(sql`
        UPDATE volume SET deleted_at = ${now}, updated_at = ${now}
        WHERE id = ${id} AND deleted_at IS NULL
      `);
      events.push(
        resourceDeleted({
          scope: Access.projectScope(volume.value.projectId),
          resourceId: id,
          now,
        }),
        ...alerts,
      );
    }
    return events;
  });

  /**
   * Tombstones the unit and its configuration rows, records secret-holding files in its volumes
   * for redaction, and deletes volumes from an unfinished create.
   */
  const retireBody = Effect.fn("UnitSteps.retireBody")(function* (
    operationId: Ids.OperationId,
    unitId: Ids.UnitId,
  ) {
    // Read on every attempt: a full disk can hold the commit back for long.
    const now = yield* Clock.currentTimeMillis;
    const located = yield* fetchUnit(unitId);
    yield* refuseDependants(located, seesNone);
    const made = yield* unfinishedVolumes(located);
    const actor = yield* askedBy(operationId);
    const { events, routed } = yield* mutateInTx(unitId, retireUnit(located, actor, now));
    const deleted = yield* deleteUnheld(made, now);
    return { result: { routed, deleted: deleted.length }, events: [...events, ...deleted] };
  });

  /** Cleanup after the retirement commit; also runs on a retry after it committed. */
  const afterRetire = Effect.fn("UnitSteps.afterRetire")(function* (
    unitId: Ids.UnitId,
    operationId: Ids.OperationId,
  ) {
    yield* managedFiles.removeSources(unitId);
    yield* managedFiles.redactDropped(unitId, operationId);
    // Volumes deleted with it were never used: remove their directories now, not on the next sweep.
    yield* volumes.finishDeletes;
  });

  const remove = StepDefinitions.define(specs.delete, {
    run: Effect.fn("UnitSteps.delete")(function* (context, input) {
      const found = yield* readDb
        .read(fetchUnit(input.unitId))
        .pipe(Effect.asSome, Effect.catchTags({ NotFound: () => Effect.succeedNone }));
      // A retry after the retirement committed: the container is already gone.
      if (Option.isNone(found)) return yield* afterRetire(input.unitId, context.operationId);
      // Refuse before stopping anything if a server that starts after this one was added since the
      // request.
      yield* readDb
        .read(refuseDependants(found.value, seesNone))
        .pipe(Effect.catchTags({ Invalid: (invalid) => invalid.pipe(refuse, Effect.fail) }));
      const hold = yield* context.holdUnit(input.unitId);
      yield* reconciler.stopFor(hold, {
        reason: "Deleted.",
        wanted: "stopped",
      });
      yield* containers.discard(input.unitId);
      const retired = yield* context
        .commitStepData(retireBody(context.operationId, input.unitId))
        .pipe(Effect.catchTags({ Invalid: refuse }));
      yield* reconciler.retired(input.unitId);
      if (retired.routed > 0) yield* routeSignal.wake;
      yield* afterRetire(input.unitId, context.operationId);
    }),
  });

  const isWanted = (unitId: Ids.UnitId) =>
    readDb.read(fetchUnit(unitId)).pipe(
      Effect.map((located) => located.unit.wantedState === "running"),
      Effect.catchTags({ NotFound: () => Effect.succeed(false) }),
    );

  /** Whether it runs its saved spec, or waits for its dependencies and starts on that spec then. */
  const takesSavedSpec = Effect.fn("UnitSteps.takesSavedSpec")(function* (unitId: Ids.UnitId) {
    if (yield* readDb.read(waiting(unitId))) return true;
    const saved = yield* readDb.read(readUnit(unitId));
    return (
      (yield* runtimeOf(unitId)).state === "running" &&
      Option.exists(saved, ({ facts }) => facts.appliedSpecId === facts.desiredSpecId)
    );
  });

  const observe = Effect.fn("UnitSteps.observe")(function* ({
    unitId,
    mode,
  }: typeof RestartInput.Type) {
    if (mode === "resume" && (yield* takesSavedSpec(unitId))) return "current" as const;
    return (yield* runtimeOf(unitId)).state === "running"
      ? ("running" as const)
      : ("stopped" as const);
  });

  const initial = Effect.fn("UnitSteps.initial")(function* (input: typeof RestartInput.Type) {
    if (input.mode === "restart") return yield* observe(input);
    if (input.mode === "resume") {
      if (!(yield* isWanted(input.unitId))) return "unwanted" as const;
      if (yield* takesSavedSpec(input.unitId)) return "current" as const;
    }
    return "unchecked" as const;
  });

  /** Whether the step must leave the unit running; decided on the first attempt, before acting. */
  const owesRunning = Effect.fn("UnitSteps.owesRunning")(function* (
    input: typeof RestartInput.Type,
    checkpoint: StepDefinitions.Checkpoint<typeof RestartCheckpoint.Type>,
  ) {
    const saved = yield* checkpoint.read;
    if (Option.isSome(saved)) return saved.value.running;
    const before = yield* initial(input);
    const running = UnitRestart.plan(input.mode, before);
    yield* checkpoint.write({ running });
    return running;
  });

  const restart = StepDefinitions.define(specs.restart, {
    run: Effect.fn("UnitSteps.restart")(function* (context, input, checkpoint) {
      const running = yield* owesRunning(input, checkpoint);
      const now = running ? yield* observe(input) : "unchecked";
      const action = UnitRestart.action(running, input.mode, now);
      if (action === "restart") {
        const hold = yield* context.holdUnit(input.unitId);
        yield* reconciler.restartFor(hold);
      } else if (action === "start") {
        yield* reconciler.startFor(input.unitId, { operationId: context.operationId });
      }
    }),
    // The postcondition is that alloco wants the unit running, so supervision keeps restarting
    // it. A server that exits immediately, backs off or halts was still started; reporting that
    // is the supervisor's job, not a reason to fail this step.
    postcondition: Effect.fn("UnitSteps.restartHolds")(function* (_context, input, checkpoint) {
      if (!(yield* owesRunning(input, checkpoint))) return;
      if (!(yield* isWanted(input.unitId))) {
        return yield* StepFailed.make({ reason: `${input.unitId} is not wanted running` });
      }
    }),
  });

  return UnitSteps.of({
    steps: {
      [UNIT_STEPS.process]: process,
      [UNIT_STEPS.resolve]: resolve,
      [UNIT_STEPS.commitEdit]: commitEdit,
      [UNIT_STEPS.limits]: limits,
      [UNIT_STEPS.repin]: repin,
      [UNIT_STEPS.repinned]: repinned,
      [UNIT_STEPS.delete]: remove,
      [UNIT_STEPS.restart]: restart,
      [UNIT_STEPS.deploy]: deploy,
    },
  });
});

export const layer = Layer.effect(UnitSteps, make);
