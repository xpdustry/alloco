import { Access, Ids, OperationSteps } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { refuseCustomProcess } from "#access/OrganisationService.ts";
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

const State = Schema.Struct({
  imageDigest: Schema.optionalKey(Schema.String),
  user: Schema.optionalKey(ContainerSpec.UnitSpec.fields.user),
  saved: Schema.optionalKey(Schema.Literal(true)),
  upToDate: Schema.optionalKey(Schema.Literal(true)),
});
type State = typeof State.Type;

export const spec = StepDefinitions.spec(OperationSteps.UNIT.deploy, Input, State);

const refused = (reason: string) => StepRefused.make({ reason });

const isNewer = (landed: Ids.OperationId, than: Ids.OperationId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT n.id FROM operation n JOIN operation o ON o.id = ${than}
      WHERE n.id = ${landed} AND (n.created_at, n.id) > (o.created_at, o.id)
    `.pipe(Rows.ids),
  ).pipe(Effect.map((found) => found.length > 0));

const calledOff = (reason: string) => StepCancelled.make({ reason });

/** Ends a deploy that was cancelled, or that would put back a source the server no longer has. */
const stillWanted = Effect.fn("DeployStep.stillWanted")(function* (
  operationId: Ids.OperationId,
  { unitId, image, buildId, given, undo, from }: Input,
) {
  const build = buildId === null ? null : yield* BuildRows.rowOf(buildId);
  if (build !== null && (build.cancel_requested_at !== null || build.outcome === "cancelled")) {
    return yield* calledOff(build.error ?? "The deploy was cancelled.");
  }
  const { current } = yield* UnitSources.read(unitId);
  const landed = current?.deployId ?? null;
  // Checked first: a newer deploy of the image the server already had leaves the source as it was.
  if (landed !== null && (yield* isNewer(landed, operationId))) {
    return yield* calledOff("A newer deploy is already on the server.");
  }
  if (UnitSources.standingOf(current) === from) return;
  if (current !== null && landed !== null && !undo) {
    const follows =
      build === null
        ? given.includes("image") || current.image === image
        : yield* UnitSources.isFollowedBy(current, build, given);
    if (follows) return;
  }
  return yield* calledOff(
    "The server's source changed after this deploy was started. The change was kept. Deploy again to use it.",
  );
});

export const make = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const { pinOnce, ensure, digestIn, concrete } = yield* ImagePins.make;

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
    digest: string,
    user: ContainerSpec.UnitSpec["user"] | undefined,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const sql = yield* WriteSql;
    const { unitId, image, undo } = input;
    yield* stillWanted(operationId, input);
    const { located, before } = yield* processNow(unitId);
    yield* refuseCustomProcess(located.organisationId);
    const imageDigest = yield* digestIn(located.unit.projectId, image, digest);
    const { current: held } = yield* UnitSources.read(unitId);
    if (held?.image === image && held.imageDigest === imageDigest) {
      yield* UnitSources.confirm(unitId, operationId);
      return { result: undefined, checkpoint: { saved: true, upToDate: true } satisfies State };
    }
    const spec: ContainerSpec.UnitSpec = { ...before, image, user: user ?? before.user };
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
      checkpoint: { saved: true } satisfies State,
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
        const kept = Option.getOrElse(progress, (): State => ({}));
        if (kept.saved === true) return;
        const { unitId, image, buildId } = input;
        const wanted = stillWanted(context.operationId, input);
        // Other builds can go on while this deploy waits for its server.
        const slot = Locks.releaseBuildSlot(context.operationId);
        if (buildId !== null) yield* context.commitStepData(Effect.as(slot, { result: undefined }));
        yield* readDb.read(wanted);
        const { projectId } = (yield* readDb.read(processNow(unitId))).located.unit;
        const digest = yield* pinOnce(
          Option.map(Option.fromNullishOr(kept.imageDigest), (imageDigest) => ({ imageDigest })),
          checkpoint.write,
          projectId,
          image,
          Option.fromNullishOr(input.imageDigest),
        );
        yield* ensure(projectId, image, digest);
        yield* Locks.waitFor(context, Locks.unitLock(unitId), wanted, "500 millis").pipe(
          Effect.provideService(ReadDb, readDb),
        );
        const { before } = yield* readDb.read(processNow(unitId));
        const resolved =
          before.userFromImage === true
            ? (kept.user ??
              (yield* concrete(context, projectId, { image }, digest, input.workerImage)).user)
            : undefined;
        if (resolved !== undefined) {
          yield* checkpoint.write({ imageDigest: digest, user: resolved });
        }
        yield* checkpoint.commit(saveBody(context.operationId, input, digest, resolved));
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
