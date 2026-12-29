/** A unit's images and its container, beside what the reconciler does with it. */
import { Errors, Ids } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as ImageReference from "@alloco/core/images/ImageReference.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as ByHand from "@alloco/runtime/engine/ByHand.ts";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineConflict, type EngineFailure } from "@alloco/runtime/engine/EngineErrors.ts";
import type { RegistryAuth } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { holdingOf } from "@alloco/runtime/engine/UnitContainer.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as BuildRows from "#builds/BuildRows.ts";
import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import { Registries } from "#catalog/Registries.ts";
import * as UnitConfig from "#catalog/UnitConfig.ts";
import { UnitSpec } from "#catalog/UnitRows.ts";
import { StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import { unitChanged } from "#storage/UnitConfigAccess.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import * as ImageUser from "./ImageUser.ts";
import * as ReconcileRows from "./reconciler/ReconcileRows.ts";
import * as UnitSources from "./UnitSources.ts";
import type { AskedSpec } from "./UnitSpecs.ts";
import * as VolumeMounters from "./VolumeMounters.ts";

const IMAGE_ID = /^(?:sha256:)?[0-9a-f]{64}$/u;
const encodeSpec = Schema.encodeEffect(Schema.fromJsonString(UnitSpec));
const IdRow = Schema.Struct({ id: Ids.SpecId });

/** Saves the process the unit's next start runs. One it had before is the same row again. */
export const writeDesired = Effect.fn("UnitContainers.writeDesired")(function* (input: {
  readonly unitId: Ids.UnitId;
  readonly recipeRevisionId: Ids.RecipeRevisionId | null;
  readonly imageDigest: string;
  readonly spec: UnitSpec;
  readonly followsBuild?: boolean;
  readonly deploy?: Ids.OperationId;
  readonly now: number;
}) {
  const sql = yield* WriteSql;
  const { unitId, recipeRevisionId, imageDigest, spec, now } = input;
  const json = yield* Effect.orDie(encodeSpec(spec));
  const hash = `sha256:${Crypto.sha256Hex(
    canonicalJson({ imageDigest, recipe: recipeRevisionId, json }),
  )}`;
  yield* sql`
    INSERT INTO effective_spec
      (id, unit_id, recipe_revision_id, image_ref, image_digest, spec_json, hash, created_at)
    VALUES (${yield* Ids.make("spc")}, ${unitId}, ${recipeRevisionId}, ${spec.image},
      ${imageDigest}, ${json}, ${hash}, ${now})
    ON CONFLICT (unit_id, hash) DO NOTHING
  `;
  const row = yield* sql`
    SELECT id FROM effective_spec WHERE unit_id = ${unitId} AND hash = ${hash}
  `.pipe(Rows.one(IdRow));
  yield* sql`UPDATE unit SET desired_spec_id = ${row.id} WHERE id = ${unitId}`;
  yield* UnitSources.record({
    unitId,
    recipeRevisionId,
    imageDigest,
    now,
    image: spec.image,
    followsBuild: input.followsBuild === true,
    deploy: input.deploy ?? null,
  });
});

const deployableBuild = (project: Ids.ProjectId, build: Ids.BuildId) =>
  BuildRows.deployable(project, build).pipe(
    Effect.catchTags({
      BuildNotDeployable: ({ detail }) => Effect.fail(StepFailed.make({ reason: detail })),
    }),
  );

/** In the commit that saves `digest`: refuses a built image that was pruned since it was pinned. */
export const digestIn = Effect.fn("UnitContainers.digestIn")(function* (
  project: Ids.ProjectId,
  image: string,
  digest: string,
) {
  const build = BuildRows.builtFrom(image);
  if (Option.isNone(build)) return digest;
  const row = yield* deployableBuild(project, build.value);
  if (row.imageId === digest) return digest;
  return yield* StepFailed.make({ reason: `${build.value}'s image is not the one pinned` });
});

const unresolved = (image: string, why: string) => {
  const reason = `Cannot resolve ${image} at its registry: ${why}. Retry once the registry answers; for a private image, add a registry integration with credentials that can pull it.`;
  const problem = Errors.Conflict.make({ code: "image_unresolved", detail: reason });
  return StepRefused.make({ reason, problem });
};

/** Reports the registry's refusal as such; an engine that is away stays an engine fault. */
const atRegistry = <A>(image: string, effect: Effect.Effect<A, EngineFailure>) => {
  const refused = (error: { readonly message: string }) =>
    Effect.fail(unresolved(image, error.message));
  return effect.pipe(
    Effect.catchTags({
      EngineNotFound: refused,
      EngineBadRequest: refused,
      EngineConflict: refused,
      EngineError: refused,
    }),
  );
};

const make = Effect.gen(function* () {
  const engine = yield* Engine;
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const applying = Lease.keyed(LockOrder.Locks.unitLimits);
  const managed = yield* ManagedFiles;
  const registries = yield* Registries;
  const { runtimeOf } = yield* VolumeMounters.make;

  const present = (ref: string, auth: RegistryAuth | undefined) =>
    engine
      .inspectImage(ref)
      .pipe(Effect.catchTags({ EngineNotFound: () => engine.pullImage(ref, auth) }));

  /**
   * The immutable digest `image` names now. Its registry is asked with the credentials of the
   * project's organisation, whatever copy the engine has, so that no organisation borrows a
   * private image another one pulled.
   */
  const pin = Effect.fn("UnitContainers.pin")(function* (project: Ids.ProjectId, image: string) {
    const build = BuildRows.builtFrom(image);
    if (Option.isSome(build)) {
      return (yield* readDb.read(deployableBuild(project, build.value))).imageId;
    }
    if (IMAGE_ID.test(image)) {
      const why = "an image id names a copy on this node that no registry vouches for";
      return yield* unresolved(image, why);
    }
    const parsed = ImageReference.parse(image);
    if (Result.isFailure(parsed)) {
      return yield* unresolved(image, `it is not an image reference: ${parsed.failure}`);
    }
    // The engine gets the reference as parsed here: the credentials are for that registry.
    const reference = parsed.success;
    const named = ImageReference.familiar(reference);
    const auth = yield* registries.authFor(project, named);
    const digest = yield* atRegistry(image, engine.resolveImage(named, auth));
    const pinned = ImageReference.pinnedTo(reference, reference.digest ?? digest);
    yield* atRegistry(image, present(pinned, auth));
    return pinned;
  });

  /** Pulls the image `pin` answered if this node no longer has it. A built one cannot be pulled. */
  const ensure = Effect.fn("UnitContainers.ensure")(function* (
    project: Ids.ProjectId,
    image: string,
    digest: string,
  ) {
    if (!BuildRows.isBuiltDigest(digest)) {
      const auth = yield* registries.authFor(project, digest);
      return yield* Effect.asVoid(atRegistry(digest, present(digest, auth)));
    }
    const gone = StepRefused.make({ reason: BuildRows.goneDetail(image) });
    yield* engine
      .inspectImage(digest)
      .pipe(Effect.catchTags({ EngineNotFound: () => Effect.fail(gone) }));
  });

  /** The spec with its user: the pinned image's own where none is asked for. */
  const withUser = Effect.fn("UnitContainers.withUser")(function* (
    context: StepDefinitions.StepContext,
    project: Ids.ProjectId,
    spec: AskedSpec,
    imageDigest: string,
    workerImage: string,
  ) {
    const { user } = spec;
    if (user !== undefined) return { ...spec, user } satisfies UnitSpec;
    const auth = yield* registries.authFor(project, imageDigest);
    const found = ImageUser.resolveImageUser(context, engine, imageDigest, workerImage, auth);
    return { ...spec, user: yield* found, userFromImage: true } satisfies UnitSpec;
  });

  /**
   * Applies the unit's saved limits to its running container and records them as applied. One
   * caller at a time, each with the limits saved by then, so none puts older ones back.
   */
  const applyLimits = Effect.fn("UnitContainers.applyLimits")(
    function* (unitId: Ids.UnitId) {
      const row = yield* readDb.read(ReconcileRows.readUnit(unitId));
      if (Option.isNone(row)) return;
      const { limits, appliedContainerId } = row.value;
      const runtime = yield* runtimeOf(unitId);
      if (runtime.state !== "stopped" && runtime.container !== null) {
        yield* engine.updateContainer(runtime.container, ContainerSpec.liveLimits(limits));
      }
      yield* commits.commit(
        Effect.gen(function* () {
          const found = yield* ReconcileRows.readUnit(unitId);
          const now = Option.getOrNull(found);
          const isSame =
            now?.appliedContainerId === appliedContainerId && Equal.equals(now.limits, limits);
          if (!isSame) return { result: undefined };
          // Limits that had failed to apply now have: the server's page stops saying otherwise.
          const behind = yield* UnitConfig.limitsBehind(unitId);
          yield* UnitConfig.recordAppliedLimits(unitId);
          const at = yield* Clock.currentTimeMillis;
          return { result: undefined, events: behind ? [unitChanged(unitId, at)] : [] };
        }),
      );
    },
    (effect, unitId) => applying.withKey(unitId, effect),
  );

  /** Removes the stopped unit's container and the sources of its managed files. */
  const discard = Effect.fn("UnitContainers.discard")(function* (unitId: Ids.UnitId) {
    const labelled = yield* engine.listContainers({ [Label.unit]: unitId, [Label.kind]: "server" });
    const recorded = yield* readDb.read(AppliedContainers.of(unitId));
    const applied = new Map(recorded === null ? [] : [[unitId, recorded]]);
    const { strays, holders } = holdingOf(engine.installation, labelled, applied);
    if (strays.length > 0) {
      const names = Arr.join(
        Arr.map(strays, ({ name }) => name),
        ", ",
      );
      const removal = ByHand.removal(Arr.map(strays, ({ id }) => id));
      return yield* EngineConflict.make({
        operation: "remove the server's container",
        detail: `${names} also carries server ${unitId}'s labels. Remove the copy before deleting: ${removal}`,
      });
    }
    const holder = holders.get(unitId);
    if (holder !== undefined) {
      yield* engine
        .removeContainer(holder.id, { force: true })
        .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }));
    }
    yield* managed.removeSources(unitId);
  });

  return { pin, ensure, withUser, applyLimits, discard };
});

export class UnitContainers extends Context.Service<UnitContainers, Effect.Success<typeof make>>()(
  "alloco/units/UnitContainers",
) {}

export const layer = Layer.effect(UnitContainers, make);
