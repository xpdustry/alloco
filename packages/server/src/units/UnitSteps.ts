/**
 * The operation steps of a server's changes. Each can run again after a crash, and goes by what is
 * there when it runs, not by what the request saw.
 */
import { Access, Catalog, Errors, Ids, OperationSteps } from "@alloco/contract";
import { resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { refuseCustomProcess } from "#access/Organisations.ts";
import { UnitSpec } from "#catalog/UnitRows.ts";
import { fetchUnit } from "#catalog/UnitRows.ts";
import { refuseDependants, retireUnit, seesNone } from "#catalog/Units.ts";
import { StoredVariable } from "#catalog/Variables.ts";
import { RouteSignal } from "#domains/RouteSignal.ts";
import * as Journal from "#ops/Journal.ts";
import { saidBy, StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { mutateInTx } from "#storage/ManagedFilePlacement.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import { unitChanged } from "#storage/UnitConfigAccess.ts";
import { claimVolume, settleOwnership } from "#storage/VolumeMounts.ts";
import { Volumes } from "#storage/Volumes.ts";
import * as EndedAlerts from "#store/EndedAlerts.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as DeployStep from "./DeployStep.ts";
import * as DeployWatch from "./DeployWatch.ts";
import { readUnit, waiting } from "./reconciler/ReconcileRows.ts";
import { digestIn, UnitContainers, writeDesired } from "./UnitContainers.ts";
import * as UnitEdits from "./UnitEdits.ts";
import { UnitReconciler } from "./UnitReconciler.ts";
import { AskedSpec, recordedProcess } from "./UnitSpecs.ts";
import * as VolumeMounters from "./VolumeMounters.ts";

export const UNIT_STEPS = OperationSteps.UNIT;

const PinnedImage = Schema.Struct({ imageDigest: Schema.String });

const ProcessInput = Schema.Struct({
  unitId: Ids.UnitId,
  spec: AskedSpec,
  recipeRevisionId: Schema.NullOr(Ids.RecipeRevisionId),
  workerImage: Schema.String,
  creating: Schema.optionalKey(Schema.Struct({ volumes: Schema.Array(Ids.VolumeId) })),
});

const UnitInput = Schema.Struct({ unitId: Ids.UnitId });

const ResolveInput = Schema.Struct({
  unitId: Ids.UnitId,
  /** The process the edit pins; `null` to keep the recorded one. */
  spec: Schema.NullOr(AskedSpec),
  workerImage: Schema.String,
  /** The volumes the unit mounts after the edit: its user must own each before it is prepared. */
  volumes: Schema.Array(Ids.VolumeId),
});

/** `storage/VolumeSteps.ts` reads `imageDigest` from this checkpoint. */
const Resolved = Schema.Struct({
  imageDigest: Schema.String,
  spec: Schema.optionalKey(UnitSpec),
});
const decodeResolved = Schema.decodeUnknownEffect(Resolved);

const CommitEditInput = Schema.Struct({
  unitId: Ids.UnitId,
  /** The edit without its `values`: those come sealed. */
  request: Catalog.UnitUpdate,
  values: Schema.optionalKey(Schema.Array(StoredVariable)),
  /** Alloco up to v2026.12.15 recorded it only beside `values`. */
  basis: UnitEdits.Basis.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
});

const RestartInput = Schema.Struct({
  unitId: Ids.UnitId,
  /**
   * `start` starts a stopped unit; `restart` restarts a running unit and leaves a stopped one
   * alone; `resume` starts any unit that should be running, a crashed one too, and restarts it
   * unless it runs its saved spec already. One that waits for its dependencies goes on waiting.
   */
  mode: Schema.Literals(["start", "restart", "resume"]),
  /** A `watch` step comes after it, and tells whether the server started. */
  watched: Schema.optionalKey(Schema.Boolean),
});

export const specs = {
  process: StepDefinitions.spec(UNIT_STEPS.process, ProcessInput, PinnedImage),
  resolve: StepDefinitions.spec(UNIT_STEPS.resolve, ResolveInput, Resolved),
  commitEdit: StepDefinitions.spec(
    UNIT_STEPS.commitEdit,
    CommitEditInput,
    Schema.Struct({ committed: Schema.Boolean }),
  ),
  repin: StepDefinitions.spec(UNIT_STEPS.repin, UnitInput, PinnedImage),
  repinned: StepDefinitions.spec(UNIT_STEPS.repinned, UnitInput, Schema.Never),
  limits: StepDefinitions.spec(UNIT_STEPS.limits, UnitInput, Schema.Never),
  delete: StepDefinitions.spec(UNIT_STEPS.delete, UnitInput, Schema.Never),
  restart: StepDefinitions.spec(
    UNIT_STEPS.restart,
    RestartInput,
    Schema.Struct({ running: Schema.Boolean }),
  ),
  deploy: DeployStep.spec,
  ...DeployWatch.specs,
};

const isRefused = Schema.is(StepRefused);

/** The step wrote nothing, and trying it again would not help. */
const refuse = (refused: { readonly message: string }) =>
  StepRefused.make({ reason: refused.message });

const AskedByRow = Schema.Struct({ actor: Access.Actor });

const askedBy = (operation: Ids.OperationId) =>
  ReadSql.use((sql) => sql`SELECT actor FROM operation WHERE id = ${operation}`).pipe(
    Rows.one(AskedByRow),
    Effect.map(({ actor }) => actor),
  );

/** What an earlier step of the operation resolved. */
const resolvedBy = Effect.fn("UnitSteps.resolvedBy")(function* (
  operationId: Ids.OperationId,
  tag: string,
) {
  const state = yield* Journal.stepStateByTag(operationId, tag);
  if (Option.isNone(state)) return null;
  return yield* decodeResolved(state.value).pipe(
    Effect.mapError((error) =>
      StepFailed.make({ reason: `Cannot read the resolved image. ${error.message}` }),
    ),
  );
});

export const UnitSteps = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;
  const routeSignal = yield* RouteSignal;
  const reconciler = yield* UnitReconciler;
  const containers = yield* UnitContainers;
  const managedFiles = yield* ManagedFiles;
  const volumes = yield* Volumes;
  const { runtimeOf } = yield* VolumeMounters.make;
  const { step: deploy, putBack } = yield* DeployStep.make;

  /** Pins `image` on the step's first attempt; later ones go on with the same digest. */
  const pinOnce = Effect.fn("UnitSteps.pinOnce")(function* (
    checkpoint: StepDefinitions.Checkpoint<typeof PinnedImage.Type>,
    project: Ids.ProjectId,
    image: string,
    held: string | null = null,
  ) {
    const saved = yield* checkpoint.read;
    if (Option.isSome(saved)) return saved.value.imageDigest;
    const imageDigest = held ?? (yield* containers.pin(project, image));
    yield* checkpoint.write({ imageDigest });
    return imageDigest;
  });

  const projectOf = (unitId: Ids.UnitId) =>
    Effect.map(readDb.read(fetchUnit(unitId)), ({ unit }) => unit.projectId);

  /** Saves a new server's process, and its volumes as its user's: only the image may tell that. */
  const recordProcess = Effect.fn("UnitSteps.recordProcess")(function* (
    context: StepDefinitions.StepContext,
    { unitId, spec: asked, recipeRevisionId, workerImage }: typeof ProcessInput.Type,
    checkpoint: StepDefinitions.Checkpoint<typeof PinnedImage.Type>,
  ) {
    const project = yield* projectOf(unitId);
    const pinned = yield* pinOnce(checkpoint, project, asked.image);
    const spec = yield* containers.withUser(context, project, asked, pinned, workerImage);
    const body = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const { organisationId } = yield* fetchUnit(unitId);
      if (recipeRevisionId === null) yield* refuseCustomProcess(organisationId);
      const imageDigest = yield* digestIn(project, spec.image, pinned);
      yield* writeDesired({ unitId, recipeRevisionId, imageDigest, spec, now });
      const adopted = yield* settleOwnership(unitId, spec.user, now);
      return { result: undefined, events: [unitChanged(unitId, now), ...adopted] };
    });
    yield* context
      .commitStepData(body)
      .pipe(Effect.catchTags({ Conflict: refuse, VolumeOwnershipConflict: refuse }));
  });

  /** Removes a server whose process could not be saved, with the volumes made for it. */
  const undoCreate = Effect.fn("UnitSteps.undoCreate")(function* (
    context: StepDefinitions.StepContext,
    unitId: Ids.UnitId,
    made: ReadonlyArray<Ids.VolumeId>,
    failure: StepDefinitions.StepError,
  ) {
    const body = Effect.gen(function* () {
      // Read on every attempt: a full disk can hold the commit back for long.
      const now = yield* Clock.currentTimeMillis;
      const sql = yield* WriteSql;
      const located = yield* fetchUnit(unitId);
      const actor = yield* askedBy(context.operationId);
      const { events } = yield* mutateInTx(unitId, retireUnit(located, actor, now));
      const [, alerts] = yield* EndedAlerts.during(sql`
        UPDATE volume SET deleted_at = ${now}, updated_at = ${now}
        WHERE ${sql.in("id", made)} AND deleted_at IS NULL
      `);
      const scope = Access.projectScope(located.unit.projectId);
      const gone = Arr.map(made, (resourceId) => resourceDeleted({ scope, resourceId, now }));
      return { result: undefined, events: [...events, ...gone, ...alerts] };
    });
    // Run again after the undo was saved, it finds no unit.
    yield* context.commitStepData(body).pipe(Effect.catchTags({ NotFound: () => Effect.void }));
    yield* Effect.ignore(managedFiles.removeSources(unitId));
    yield* Effect.ignore(volumes.finishDeletes);
    return yield* isRefused(failure) ? failure : StepRefused.make(saidBy(failure));
  });

  const process = StepDefinitions.define(specs.process, {
    run: (context, input, checkpoint) => {
      const recorded = recordProcess(context, input, checkpoint);
      const { creating, unitId } = input;
      return creating === undefined
        ? recorded
        : recorded.pipe(
            Effect.catch((failure) => undoCreate(context, unitId, creating.volumes, failure)),
          );
    },
  });

  const editUser = Effect.fn("UnitSteps.editUser")(function* (
    context: StepDefinitions.StepContext,
    { unitId, spec: asked, workerImage }: typeof ResolveInput.Type,
    checkpoint: StepDefinitions.Checkpoint<typeof Resolved.Type>,
  ) {
    const { before, imageDigest: held } = yield* readDb.read(recordedProcess(unitId));
    if (asked === null) {
      if (before !== null) return before.user;
      const reason = `${unitId} has no process to mount volumes for yet.`;
      return yield* StepRefused.make({ reason });
    }
    const saved = yield* checkpoint.read;
    if (Option.isSome(saved) && saved.value.spec !== undefined) return saved.value.spec.user;
    const project = yield* projectOf(unitId);
    const kept = before?.image === asked.image ? held : null;
    const imageDigest = yield* pinOnce(checkpoint, project, asked.image, kept);
    const spec = yield* containers.withUser(context, project, asked, imageDigest, workerImage);
    yield* checkpoint.write({ imageDigest, spec });
    return spec.user;
  });

  /** Before an edit is saved: pins its image and gives the volumes it mounts to its user. */
  const resolve = StepDefinitions.define(specs.resolve, {
    run: Effect.fn("UnitSteps.resolve")(function* (context, input, checkpoint) {
      const user = yield* editUser(context, input, checkpoint);
      const now = yield* Clock.currentTimeMillis;
      const claims = Effect.forEach(input.volumes, (volume) => claimVolume(volume, user, now), {
        concurrency: 1,
      });
      yield* context
        .commitStepData(
          Effect.map(claims, (claimed) => ({ result: undefined, events: Arr.flatten(claimed) })),
        )
        .pipe(Effect.catchTags({ VolumeOwnershipConflict: refuse }));
    }),
  });

  /** Saves the whole edit, planned again on what is there now, or refuses it and writes nothing. */
  const editBody = Effect.fn("UnitSteps.editBody")(function* (
    operationId: Ids.OperationId,
    { unitId, request, basis, values = [] }: typeof CommitEditInput.Type,
  ) {
    yield* UnitEdits.refuseSavedMeanwhile(unitId, basis);
    const located = yield* fetchUnit(unitId);
    const plan = yield* UnitEdits.planEdit(located, request);
    let pinned: UnitEdits.Pinned | null = null;
    if (plan.spec !== null) {
      const resolved = yield* resolvedBy(operationId, UNIT_STEPS.resolve);
      if (resolved?.spec === undefined) {
        return yield* StepFailed.make({ reason: "the edit's process was never resolved" });
      }
      const { spec, imageDigest } = resolved;
      const project = located.unit.projectId;
      pinned = { spec, imageDigest: yield* digestIn(project, spec.image, imageDigest) };
    }
    const actor = yield* askedBy(operationId);
    const events = yield* UnitEdits.applyEdit(plan, request, {
      // The request checked that its caller sees each server this one starts after.
      sees: () => Effect.succeed(true),
      actor,
      operationId,
      secrets,
      pinned,
      values,
    });
    return { result: undefined, events, checkpoint: { committed: true } };
  });

  const commitEdit = StepDefinitions.define(specs.commitEdit, {
    run: Effect.fn("UnitSteps.commitEdit")(function* (context, input, checkpoint) {
      const saved = yield* checkpoint.read;
      if (Option.isNone(saved)) {
        yield* checkpoint.commit(editBody(context.operationId, input)).pipe(
          Effect.catchTags({
            Invalid: refuse,
            NotFound: refuse,
            Conflict: ({ code, detail }) =>
              StepRefused.make({
                reason: detail,
                problem: Errors.Conflict.make({ code, detail }),
              }),
          }),
        );
      }
      yield* UnitEdits.redactDropped(managedFiles, input.unitId, context.operationId);
    }),
  });

  /** Asks the registry for the unit's image again before a recipe run changes anything. */
  const repin = StepDefinitions.define(specs.repin, {
    run: Effect.fn("UnitSteps.repin")(function* (_context, { unitId }, checkpoint) {
      const { before } = yield* readDb.read(recordedProcess(unitId));
      const project = yield* projectOf(unitId);
      if (before !== null) yield* pinOnce(checkpoint, project, before.image);
    }),
  });

  /** Saves what `repin` found, once the recipe's steps are through and before its restart. */
  const repinned = StepDefinitions.define(specs.repinned, {
    run: Effect.fn("UnitSteps.repinned")(function* (context, { unitId }) {
      const body = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const resolved = yield* resolvedBy(context.operationId, UNIT_STEPS.repin);
        const { before: spec, from: recipeRevisionId } = yield* recordedProcess(unitId);
        if (resolved === null || spec === null) return { result: undefined };
        const { imageDigest } = resolved;
        yield* writeDesired({ unitId, recipeRevisionId, imageDigest, spec, now });
        return { result: undefined, events: [unitChanged(unitId, now)] };
      });
      yield* context.commitStepData(body);
    }),
  });

  const limits = StepDefinitions.define(specs.limits, {
    run: (_context, { unitId }) => containers.applyLimits(unitId),
  });

  const remove = StepDefinitions.define(specs.delete, {
    run: Effect.fn("UnitSteps.delete")(function* (context, { unitId }) {
      const { operationId } = context;
      const found = yield* readDb
        .read(fetchUnit(unitId))
        .pipe(Effect.asSome, Effect.catchTags({ NotFound: () => Effect.succeedNone }));
      // Run again after the server's deletion was saved, only the files are left to do.
      if (Option.isSome(found)) {
        // Before anything stops: a server that starts after this one may be new.
        yield* readDb
          .read(refuseDependants(found.value, seesNone))
          .pipe(Effect.catchTags({ Invalid: refuse }));
        const hold = yield* context.holdUnit(unitId);
        yield* reconciler.stopFor(hold, { reason: "Deleted.", wanted: "stopped" });
        yield* containers.discard(unitId);
        const body = Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const located = yield* fetchUnit(unitId);
          yield* refuseDependants(located, seesNone);
          const actor = yield* askedBy(operationId);
          const retired = yield* mutateInTx(unitId, retireUnit(located, actor, now));
          return { result: retired.routed, events: retired.events };
        });
        const routed = yield* context
          .commitStepData(body)
          .pipe(Effect.catchTags({ Invalid: refuse }));
        yield* reconciler.retired(unitId);
        if (routed > 0) yield* routeSignal.wake;
      }
      yield* managedFiles.removeSources(unitId);
      yield* managedFiles.redactDropped(unitId, operationId);
    }),
  });

  const isWanted = (unitId: Ids.UnitId) =>
    readDb.read(fetchUnit(unitId)).pipe(
      Effect.map(({ unit }) => unit.wantedState === "running"),
      Effect.catchTags({ NotFound: () => Effect.succeed(false) }),
    );

  const isRunning = (unitId: Ids.UnitId) =>
    Effect.map(runtimeOf(unitId), ({ state }) => state === "running");

  /** Whether it runs its saved spec, or waits for its dependencies and starts on that spec then. */
  const isCurrent = Effect.fn("UnitSteps.isCurrent")(function* (unitId: Ids.UnitId) {
    if (yield* readDb.read(waiting(unitId))) return true;
    const found = yield* readDb.read(readUnit(unitId));
    const saved = Option.getOrNull(found);
    return saved?.appliedSpecId === saved?.desiredSpecId && (yield* isRunning(unitId));
  });

  /** Puts it on its saved spec, unless it runs that already. */
  const resume = Effect.fn("UnitSteps.resume")(function* (
    context: StepDefinitions.StepContext,
    unitId: Ids.UnitId,
  ) {
    if (yield* isCurrent(unitId)) return;
    if (yield* isRunning(unitId)) {
      const held = yield* context.holdUnit(unitId);
      yield* reconciler.restartFor(held);
    } else {
      yield* reconciler.startFor(unitId, context);
    }
  });

  const {
    hold,
    watch,
    resume: tryResume,
  } = yield* DeployWatch.make({
    putBack,
    resume,
    healthOf: reconciler.healthOf,
  });

  /** Whether the step must leave the unit running: decided on its first attempt, before it acts. */
  const owesRunning = Effect.fn("UnitSteps.owesRunning")(function* (
    { unitId, mode }: typeof RestartInput.Type,
    checkpoint: StepDefinitions.Checkpoint<{ readonly running: boolean }>,
  ) {
    const saved = yield* checkpoint.read;
    if (Option.isSome(saved)) return saved.value.running;
    const running =
      mode === "start" ||
      (mode === "restart"
        ? yield* isRunning(unitId)
        : (yield* isWanted(unitId)) && !(yield* isCurrent(unitId)));
    yield* checkpoint.write({ running });
    return running;
  });

  const restart = StepDefinitions.define(specs.restart, {
    run: Effect.fn("UnitSteps.restart")(function* (context, input, checkpoint) {
      const { unitId, mode } = input;
      if (!(yield* owesRunning(input, checkpoint))) return;
      if (mode === "resume") {
        yield* (input.watched === true ? tryResume : resume)(context, unitId);
      } else if (mode === "restart" && (yield* isRunning(unitId))) {
        const held = yield* context.holdUnit(unitId);
        yield* reconciler.restartFor(held);
      } else {
        yield* reconciler.startFor(unitId, context);
      }
      // Not whether it runs: one that exits at once was still started, and is started again.
      if (yield* isWanted(unitId)) return;
      return yield* StepFailed.make({ reason: `${unitId} is not wanted running` });
    }),
  });

  const steps: StepDefinitions.HandlerMap<(typeof specs)[keyof typeof specs]> = {
    [UNIT_STEPS.process]: process,
    [UNIT_STEPS.resolve]: resolve,
    [UNIT_STEPS.commitEdit]: commitEdit,
    [UNIT_STEPS.limits]: limits,
    [UNIT_STEPS.repin]: repin,
    [UNIT_STEPS.repinned]: repinned,
    [UNIT_STEPS.delete]: remove,
    [UNIT_STEPS.restart]: restart,
    [UNIT_STEPS.deploy]: deploy,
    [UNIT_STEPS.hold]: hold,
    [UNIT_STEPS.watch]: watch,
  };
  return { steps };
});
