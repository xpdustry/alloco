import { Access, Ids, OperationSteps } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { refuseCustomProcess } from "#access/OrganisationService.ts";
import * as BuildLifecycle from "#builds/BuildLifecycle.ts";
import * as BuildRows from "#builds/BuildRows.ts";
import { fetchUnit } from "#catalog/UnitRows.ts";
import * as Journal from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import { StepCancelled, StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { mutateInTx } from "#storage/ManagedPlaces.ts";
import { settleOwnership } from "#storage/VolumeMounts.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import { Deploy, pinnedData, savedData } from "./DeployLifecycle.ts";
import * as ImagePins from "./ImagePins.ts";
import { appendHistory } from "./reconciler/ReconcileRows.ts";
import { writeDesired } from "./UnitContainers.ts";
import * as UnitSources from "./UnitSources.ts";
import { recordedProcess } from "./UnitSpecs.ts";

const Input = Schema.Struct({
  unitId: Ids.UnitId,
  image: Schema.String,
  /** The image to go back to. Any other image is resolved when the step runs. */
  imageDigest: Schema.NullOr(Schema.String),
  buildId: Schema.NullOr(Ids.BuildId),
  /** The parts of the source that the deploy brought itself. The server had the others. */
  given: Schema.Array(Schema.String),
  undo: Schema.Boolean,
  /** The source the server had when the deploy was asked for. */
  from: Schema.String,
  workerImage: Schema.String,
});
type Input = typeof Input.Type;

const Checkpoint = Schema.Union([
  Schema.TaggedStruct("pinned", pinnedData),
  Schema.TaggedStruct("resolved", { ...pinnedData, user: ContainerSpec.UnitSpec.fields.user }),
  Schema.TaggedStruct("saved", savedData),
]);
type Ready = Exclude<typeof Checkpoint.Type, { readonly _tag: "saved" }>;

export const spec = StepDefinitions.spec(OperationSteps.UNIT.deploy, Input, Checkpoint);

const refused = (reason: string) => StepRefused.make({ reason });

const isNewer = (landed: Ids.OperationId, than: Ids.OperationId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT n.id FROM operation n JOIN operation o ON o.id = ${than}
      WHERE n.id = ${landed} AND (n.created_at, n.id) > (o.created_at, o.id)
    `.pipe(Rows.ids),
  ).pipe(Effect.map((found) => found.length > 0));

const calledOff = (reason: string) => StepCancelled.make({ reason });

const observe = Effect.fn("DeployStep.observe")(function* (
  operationId: Ids.OperationId,
  { unitId, image, buildId, given, undo, from }: Input,
) {
  const build = buildId === null ? null : yield* BuildRows.rowOf(buildId);
  const buildError =
    build !== null && BuildLifecycle.phaseOf(build) !== "succeeded"
      ? (build.error ?? "The deploy was cancelled.")
      : null;
  const { current } = yield* UnitSources.read(unitId);
  const landed = current?.deployId ?? null;
  const newer = landed !== null && (yield* isNewer(landed, operationId));
  const unchanged = UnitSources.standingOf(current) === from;
  const follows =
    !unchanged &&
    !newer &&
    !undo &&
    current !== null &&
    landed !== null &&
    (build === null
      ? given.includes("image") || current.image === image
      : yield* UnitSources.isFollowedBy(current, build, given));
  return { current, facts: { buildError, newer, unchanged, undo, follows } };
});

const stillWanted = Effect.fn("DeployStep.stillWanted")(function* (
  operationId: Ids.OperationId,
  input: Input,
  state: Ready | { readonly _tag: "requested" },
) {
  const { facts } = yield* observe(operationId, input);
  const decision = Deploy.transition(state, { _tag: "Check", ...facts, at: 0 });
  if (decision._tag === "cancelled") return yield* calledOff(decision.reason);
});

export const make = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const { pinned, ensure, digestIn, concrete } = yield* ImagePins.make;

  /** The process the server has now. Only a server that runs its own process can be deployed. */
  const processNow = Effect.fn("DeployStep.processNow")(function* (unitId: Ids.UnitId) {
    const located = yield* fetchUnit(unitId);
    const { before, from } = yield* recordedProcess(unitId);
    if (before === null || from !== null) {
      return yield* refused(`${unitId} no longer runs an image of its own.`);
    }
    return { located, before };
  });

  const saveBody = Effect.fn("DeployStep.saveBody")(function* (
    operationId: Ids.OperationId,
    input: Input,
    state: Ready,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const sql = yield* WriteSql;
    const { unitId, image, undo } = input;
    const { current: held, facts } = yield* observe(operationId, input);
    const checkpoint = Deploy.transition(state, {
      _tag: "Save",
      ...facts,
      at: now,
      upToDate: held?.image === image && held.imageDigest === state.imageDigest,
    });
    if (checkpoint._tag === "cancelled") return yield* calledOff(checkpoint.reason);
    if (checkpoint._tag !== "saved") return yield* Effect.die("Missing deploy decision");
    const { located, before } = yield* processNow(unitId);
    yield* refuseCustomProcess(located.organisationId);
    const imageDigest = yield* digestIn(located.unit.projectId, image, state.imageDigest);
    if (checkpoint.upToDate) {
      yield* UnitSources.confirm(unitId, operationId);
      return { result: undefined, checkpoint };
    }
    const user =
      before.userFromImage === true && state._tag === "resolved" ? state.user : before.user;
    const spec: ContainerSpec.UnitSpec = { ...before, image, user };
    if (undo) yield* UnitSources.restorePrevious(unitId, operationId, now);
    yield* writeDesired({
      unitId,
      recipeRevisionId: null,
      imageDigest,
      spec,
      specId: yield* Ids.make("spc"),
      followsBuild: input.given.length > 0,
      deploy: operationId,
      now,
    });
    const adopted = yield* mutateInTx(unitId, settleOwnership(unitId, spec.user, now));
    yield* sql`UPDATE unit SET revision = revision + 1, updated_at = ${now} WHERE id = ${unitId}`;
    const operation = yield* Journal.readOperation(operationId);
    const { current } = yield* UnitSources.read(unitId);
    const commit = current?.commit ?? null;
    const filed = yield* appendHistory({
      unitId,
      actor: Option.match(operation, { onNone: () => "system", onSome: (found) => found.actor }),
      verb: "unit.deploy",
      detail: { ...(undo ? { undo } : {}), ...(commit === null ? {} : { commit }) },
      at: now,
      operationId,
    });
    return {
      result: undefined,
      checkpoint,
      events: [
        resourceChanged({
          scope: Access.unitScope(unitId),
          resourceId: unitId,
          revision: located.unit.revision + 1,
          kind: "unit",
          now,
        }),
        ...adopted,
        filed,
      ],
    };
  });

  return StepDefinitions.define(spec, {
    run: Effect.fn("DeployStep.run")(
      function* (context, input, checkpoint) {
        const progress = yield* checkpoint.read;
        const kept = Option.getOrElse(progress, () => ({ _tag: "requested" }) as const);
        if (kept._tag === "saved") return;
        const { unitId, image, buildId } = input;
        const wanted = stillWanted(context.operationId, input, kept);
        // Other builds can go on while this deploy waits for its server.
        const slot = Locks.releaseBuildSlot(context.operationId);
        if (buildId !== null) yield* context.commitStepData(Effect.as(slot, { result: undefined }));
        yield* readDb.read(wanted);
        const { projectId } = (yield* readDb.read(processNow(unitId))).located.unit;
        let state = kept;
        if (state._tag === "requested") {
          const imageDigest = input.imageDigest ?? (yield* pinned(projectId, image));
          const next = Deploy.transition(state, { _tag: "Pin", imageDigest, at: 0 });
          if (next._tag !== "pinned") return yield* Effect.die("Missing image pin");
          yield* checkpoint.write(next);
          state = next;
        }
        yield* ensure(projectId, image, state.imageDigest);
        yield* Locks.waitFor(context, Locks.unitLock(unitId), wanted, "500 millis").pipe(
          Effect.provideService(ReadDb, readDb),
        );
        const { before } = yield* readDb.read(processNow(unitId));
        if (before.userFromImage === true && state._tag === "pinned") {
          const { user } = yield* concrete(
            context,
            projectId,
            { image },
            state.imageDigest,
            input.workerImage,
          );
          const next = Deploy.transition(state, { _tag: "Resolve", at: 0 });
          if (next._tag !== "resolved") return yield* Effect.die("Missing image user");
          state = { ...next, user };
          yield* checkpoint.write(state);
        }
        yield* checkpoint.commit(saveBody(context.operationId, input, state));
      },
      Effect.catchTags({
        NotFound: (gone) =>
          Effect.fail(StepFailed.make({ reason: `The server is gone: ${gone.message}` })),
        Conflict: (error) => Effect.fail(refused(error.detail)),
        VolumeOwnershipConflict: (error) => Effect.fail(refused(error.message)),
      }),
    ),
  });
});
