/** Puts a deploy's image on the server, unless its source changed since or a newer deploy did. */
import { Access, Ids, OperationSteps } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { refuseCustomProcess } from "#access/Organisations.ts";
import * as BuildRows from "#builds/BuildRows.ts";
import { UnitSpec } from "#catalog/UnitRows.ts";
import { fetchUnit } from "#catalog/UnitRows.ts";
import * as Alerts from "#ops/Alerts.ts";
import { appendHistory } from "#ops/HistoryEntries.ts";
import * as Journal from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import { StepCancelled, StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import { mutateInTx } from "#storage/ManagedFilePlacement.ts";
import { unitChanged } from "#storage/UnitConfigAccess.ts";
import { settleOwnership } from "#storage/VolumeMounts.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { Deploy, pinnedData, savedData } from "./DeployLifecycle.ts";
import { SYSTEM } from "./reconciler/ReconcileRows.ts";
import { digestIn, UnitContainers, writeDesired } from "./UnitContainers.ts";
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
  Schema.TaggedStruct("resolved", { ...pinnedData, user: UnitSpec.fields.user }),
  Schema.TaggedStruct("saved", savedData),
]);
type Ready = Exclude<typeof Checkpoint.Type, { readonly _tag: "saved" }>;

export const spec = StepDefinitions.spec(OperationSteps.UNIT.deploy, Input, Checkpoint);

const refused = (reason: string) => StepRefused.make({ reason });

const LandedRow = Schema.Struct({
  newer: Schema.BooleanFromBit,
  given: Schema.fromJsonString(Schema.Array(Schema.String)),
});

/** The deploy that put its image on the server last, against this one. */
const landedOf = (landed: Ids.OperationId | null, operationId: Ids.OperationId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT (l.created_at, l.id) > (o.created_at, o.id) AS newer,
        coalesce(json_extract(s.checkpoint_json, '$.input.given'), '[]') AS given
      FROM operation l JOIN operation o ON o.id = ${operationId}
      JOIN operation_step s ON s.operation_id = l.id AND s.tag = ${spec.tag}
      WHERE l.id = ${landed}
    `.pipe(Rows.oneOption(LandedRow), Effect.map(Option.getOrNull)),
  );

const observe = Effect.fn("DeployStep.observe")(function* (
  operationId: Ids.OperationId,
  { unitId, image, buildId, given, undo, from }: Input,
) {
  const build = buildId === null ? null : yield* BuildRows.rowOf(buildId);
  const buildError =
    build !== null && (build.state !== "succeeded" || build.cancelRequestedAt !== null)
      ? (build.error ?? "The deploy was cancelled.")
      : null;
  const { current } = yield* UnitSources.read(unitId);
  const landed = yield* landedOf(current?.deployId ?? null, operationId);
  const facts = {
    buildError,
    newer: landed?.newer === true,
    unchanged: UnitSources.standingOf(current) === from,
    undo,
    // It asks itself for all that the deploy before it changed.
    follows:
      landed !== null &&
      (landed.given.every((part) => given.includes(part)) || current?.image === image),
  };
  return { current, facts };
});

const calledOff = (reason: string) => StepCancelled.make({ reason });

/** Puts an image on the server, in the commit of the step that does. */
const writeImage = Effect.fn("DeployStep.writeImage")(function* (put: {
  readonly unitId: Ids.UnitId;
  readonly operationId: Ids.OperationId;
  readonly spec: UnitSpec;
  readonly imageDigest: string;
  readonly followsBuild: boolean;
  readonly undo: boolean;
  readonly actor: string;
  readonly now: number;
}) {
  const sql = yield* WriteSql;
  const { unitId, operationId, spec: process, imageDigest, undo, actor, now } = put;
  if (undo) yield* UnitSources.restorePrevious(unitId, operationId, now);
  yield* writeDesired({
    unitId,
    recipeRevisionId: null,
    imageDigest,
    spec: process,
    followsBuild: put.followsBuild,
    deploy: operationId,
    now,
  });
  const adopted = yield* mutateInTx(unitId, settleOwnership(unitId, process.user, now));
  yield* sql`UPDATE unit SET revision = revision + 1, updated_at = ${now} WHERE id = ${unitId}`;
  const { current } = yield* UnitSources.read(unitId);
  const commit = current?.commit ?? null;
  const detail = { ...(undo ? { undo } : {}), ...(commit === null ? {} : { commit }) };
  const entry = { unitId, actor, verb: "unit.deploy", detail, at: now, operationId } as const;
  const filed = yield* appendHistory(entry);
  return [unitChanged(unitId, now), ...adopted, filed];
});

export const make = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const containers = yield* UnitContainers;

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
    const { unitId, image, undo } = input;
    const { current: held, facts } = yield* observe(operationId, input);
    const upToDate = held?.image === image && held.imageDigest === state.imageDigest;
    const checkpoint = Deploy.transition(state, { _tag: "Save", ...facts, upToDate });
    if (checkpoint._tag === "cancelled") return yield* calledOff(checkpoint.reason);
    if (checkpoint._tag !== "saved") return yield* Effect.die("Missing deploy decision");
    const { located, before } = yield* processNow(unitId);
    yield* refuseCustomProcess(located.organisationId);
    const imageDigest = yield* digestIn(located.unit.projectId, image, state.imageDigest);
    if (upToDate) {
      yield* UnitSources.confirm(unitId, operationId);
      return { result: undefined, checkpoint };
    }
    const user =
      before.userFromImage === true && state._tag === "resolved" ? state.user : before.user;
    const operation = yield* Journal.readOperation(operationId);
    const actor = Option.match(operation, { onNone: () => SYSTEM, onSome: (op) => op.actor });
    const written = yield* writeImage({
      unitId,
      operationId,
      spec: { ...before, image, user },
      imageDigest,
      followsBuild: input.given.length > 0,
      undo,
      actor,
      now,
    });
    const settled = yield* Alerts.resolve("deploy_rolled_back", Access.unitScope(unitId), now);
    const events = [...written, ...settled];
    return { result: undefined, checkpoint, events };
  });

  /**
   * Makes the previous image ready to run and takes the server, while `wanted` holds. Answers what
   * puts the image on it, for the caller's commit.
   */
  const putBack = Effect.fn("DeployStep.putBack")(function* <E>(
    context: StepDefinitions.StepContext,
    { unitId, workerImage }: Pick<Input, "unitId" | "workerImage">,
    wanted: Effect.Effect<unknown, E, ReadSql>,
  ) {
    const { operationId } = context;
    yield* readDb.read(wanted);
    const { located } = yield* readDb.read(processNow(unitId));
    const { projectId } = located.unit;
    const { previous } = yield* readDb.read(UnitSources.read(unitId));
    if (previous === null) return yield* refused("There is no earlier image to go back to.");
    const { image, imageDigest } = previous;
    yield* containers.ensure(projectId, image, imageDigest);
    yield* Locks.waitFor(context, [Locks.unitLock(unitId)], wanted, "500 millis").pipe(
      Effect.provideService(ReadDb, readDb),
    );
    const { before } = yield* readDb.read(processNow(unitId));
    const user =
      before.userFromImage === true
        ? (yield* containers.withUser(context, projectId, { image }, imageDigest, workerImage)).user
        : before.user;
    const write = Effect.gen(function* () {
      yield* wanted;
      const now = yield* Clock.currentTimeMillis;
      const { before: held } = yield* processNow(unitId);
      const pinned = yield* digestIn(projectId, image, imageDigest);
      return yield* writeImage({
        unitId,
        operationId,
        spec: { ...held, image, user },
        imageDigest: pinned,
        followsBuild: false,
        undo: true,
        actor: SYSTEM,
        now,
      });
    });
    return { image, write };
  });

  const step = StepDefinitions.define(spec, {
    run: Effect.fn("DeployStep.run")(
      function* (context, input, checkpoint) {
        const progress = yield* checkpoint.read;
        const kept = Option.getOrElse(progress, () => ({ _tag: "requested" }) as const);
        if (kept._tag === "saved") return;
        const { operationId } = context;
        const { unitId, image, buildId } = input;
        const wanted = Effect.flatMap(observe(operationId, input), ({ facts }) => {
          const decision = Deploy.transition(kept, { _tag: "Check", ...facts });
          return decision._tag === "cancelled"
            ? Effect.fail(calledOff(decision.reason))
            : Effect.void;
        });
        // Other builds can go on while this deploy waits for its server.
        const slot = Locks.releaseBuildSlot(operationId);
        if (buildId !== null) yield* context.commitStepData(Effect.as(slot, { result: undefined }));
        yield* readDb.read(wanted);
        const { located } = yield* readDb.read(processNow(unitId));
        const { projectId } = located.unit;
        let state = kept;
        if (state._tag === "requested") {
          const imageDigest = input.imageDigest ?? (yield* containers.pin(projectId, image));
          const next = Deploy.transition(state, { _tag: "Pin", imageDigest });
          if (next._tag !== "pinned") return yield* Effect.die("Missing image pin");
          yield* checkpoint.write(next);
          state = next;
        }
        yield* containers.ensure(projectId, image, state.imageDigest);
        yield* Locks.waitFor(context, [Locks.unitLock(unitId)], wanted, "500 millis").pipe(
          Effect.provideService(ReadDb, readDb),
        );
        const { before } = yield* readDb.read(processNow(unitId));
        if (before.userFromImage === true && state._tag === "pinned") {
          const { imageDigest } = state;
          const { workerImage } = input;
          const asked = { image };
          const found = containers.withUser(context, projectId, asked, imageDigest, workerImage);
          const { user } = yield* found;
          const next = Deploy.transition(state, { _tag: "Resolve" });
          if (next._tag !== "resolved") return yield* Effect.die("Missing image user");
          state = { ...next, user };
          yield* checkpoint.write(state);
        }
        yield* checkpoint.commit(saveBody(operationId, input, state));
      },
      Effect.catchTags({
        NotFound: (gone) =>
          Effect.fail(StepFailed.make({ reason: `The server is gone: ${gone.message}` })),
        Conflict: ({ detail }) => Effect.fail(refused(detail)),
        VolumeOwnershipConflict: ({ message }) => Effect.fail(refused(message)),
      }),
    ),
  });
  return { step, putBack };
});
