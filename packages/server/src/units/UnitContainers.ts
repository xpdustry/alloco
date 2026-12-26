/**
 * Unit container helpers: pins images to immutable digests with the organisation's registry
 * credentials, writes content-addressed desired specs, applies live resource limit updates in
 * place, and cleans up unit containers/sources on delete.
 */
import { Ids } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as ImageReference from "@alloco/core/images/ImageReference.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as ByHand from "@alloco/runtime/engine/ByHand.ts";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineConflict, type EngineFailure } from "@alloco/runtime/engine/EngineErrors.ts";
import type { ImageInspect, RegistryAuth } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { holdingOf } from "@alloco/runtime/engine/UnitContainer.ts";
import type { HostFsError, SymlinkRefused } from "@alloco/runtime/host/HostErrors.ts";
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
import type { StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import { unitChanged } from "#storage/UnitConfigAccess.ts";
import { type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import type { StoreFailure } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import * as ImageUser from "./ImageUser.ts";
import * as ReconcileRows from "./reconciler/ReconcileRows.ts";
import { ImageUnresolved } from "./UnitErrors.ts";
import * as UnitSources from "./UnitSources.ts";
import * as VolumeMounters from "./VolumeMounters.ts";

const IMAGE_ID = /^(?:sha256:)?[0-9a-f]{64}$/u;
const encodeSpec = Schema.encodeEffect(Schema.fromJsonString(ContainerSpec.UnitSpec));
const IdRow = Schema.Struct({ id: Ids.SpecId });

export const writeDesired = Effect.fn("UnitContainers.writeDesired")(function* (input: {
  readonly unitId: Ids.UnitId;
  readonly recipeRevisionId: Ids.RecipeRevisionId | null;
  readonly imageDigest: string;
  readonly spec: ContainerSpec.UnitSpec;
  readonly specId: Ids.SpecId;
  readonly followsBuild?: boolean;
  readonly deploy?: Ids.OperationId;
  readonly now: number;
}) {
  const sql = yield* WriteSql;
  const json = yield* Effect.orDie(encodeSpec(input.spec));
  const hash = `sha256:${Crypto.sha256Hex(
    canonicalJson({ imageDigest: input.imageDigest, recipe: input.recipeRevisionId, json }),
  )}`;
  yield* sql`
    INSERT INTO effective_spec
      (id, unit_id, recipe_revision_id, image_ref, image_digest, spec_json, hash, created_at)
    VALUES (${input.specId}, ${input.unitId}, ${input.recipeRevisionId}, ${input.spec.image},
      ${input.imageDigest}, ${json}, ${hash}, ${input.now})
    ON CONFLICT (unit_id, hash) DO NOTHING
  `;
  const row = yield* sql`
    SELECT id FROM effective_spec WHERE unit_id = ${input.unitId} AND hash = ${hash}
  `.pipe(Rows.one(IdRow));
  yield* sql`UPDATE unit SET desired_spec_id = ${row.id} WHERE id = ${input.unitId}`;
  yield* UnitSources.record({
    unitId: input.unitId,
    recipeRevisionId: input.recipeRevisionId,
    image: input.spec.image,
    imageDigest: input.imageDigest,
    followsBuild: input.followsBuild === true,
    deploy: input.deploy ?? null,
    now: input.now,
  });
});

interface Shape {
  /**
   * Resolves `image` to an immutable digest for `project`. A tag or a digest is asked of its
   * registry with the project's organisation's credentials, whatever copy the engine holds, so a
   * private image another organisation pulled is never borrowed; then it is pulled if the engine
   * lacks it. An image id names a local copy no registry vouches for, and is refused.
   */
  readonly pin: (
    project: Ids.ProjectId,
    image: string,
  ) => Effect.Effect<string, EngineFailure | ImageUnresolved | StoreFailure>;
  /** Pulls the image `pin` answered if this node no longer has it. A built image cannot be pulled. */
  readonly ensure: (
    project: Ids.ProjectId,
    imageDigest: string,
  ) => Effect.Effect<ImageInspect, EngineFailure | ImageUnresolved | StoreFailure>;
  /** Resolves the pinned image's non-root `USER`, using a contained worker for named users/groups. */
  readonly userOf: (
    context: StepDefinitions.StepContext,
    project: Ids.ProjectId,
    image: string,
    workerImage: string,
  ) => Effect.Effect<
    ImageUser.AppUser,
    EngineFailure | StoreFailure | StepDefinitions.RunWorkerFailure | StepFailed | StepRefused
  >;
  /**
   * Applies the unit's saved resource limits to its running container in place and records them as
   * applied, one caller at a time: each reads the limits saved by then, so none puts older ones back.
   */
  readonly applyLimits: (unitId: Ids.UnitId) => Effect.Effect<void, EngineFailure | CommitFailure>;
  /** Removes all containers labeled for the unit (once stopped) and then its managed-file bind sources; safe to retry. */
  readonly discard: (
    unitId: Ids.UnitId,
  ) => Effect.Effect<void, EngineFailure | StoreFailure | HostFsError | SymlinkRefused>;
}

export class UnitContainers extends Context.Service<UnitContainers, Shape>()(
  "alloco/units/UnitContainers",
) {}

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

  /** Reports the registry's refusal as such; an engine that is away stays an engine fault. */
  const atRegistry = <A>(image: string, effect: Effect.Effect<A, EngineFailure>) => {
    const refused = (error: { readonly message: string }) =>
      Effect.fail(ImageUnresolved.make({ image, detail: error.message }));
    return effect.pipe(
      Effect.catchTags({
        EngineNotFound: refused,
        EngineBadRequest: refused,
        EngineConflict: refused,
        EngineError: refused,
      }),
    );
  };

  const pin: Shape["pin"] = Effect.fn("UnitContainers.pin")(function* (project, image) {
    if (IMAGE_ID.test(image)) {
      return yield* ImageUnresolved.make({
        image,
        detail: "an image id names a copy on this node that no registry vouches for",
      });
    }
    // The engine gets the reference as parsed here, so it calls the registry the credentials are for.
    const reference = yield* Result.match(ImageReference.parse(image), {
      onSuccess: (parsed) => Effect.succeed(parsed),
      onFailure: (reason) =>
        Effect.fail(
          ImageUnresolved.make({ image, detail: `it is not an image reference: ${reason}` }),
        ),
    });
    const named = ImageReference.familiar(reference);
    const auth = yield* registries.authFor(project, named);
    const digest = yield* atRegistry(image, engine.resolveImage(named, auth));
    const pinned = ImageReference.pinnedTo(reference, reference.digest ?? digest);
    yield* atRegistry(image, present(pinned, auth));
    return pinned;
  });

  const ensure: Shape["ensure"] = Effect.fn("UnitContainers.ensure")(function* (project, digest) {
    if (BuildRows.isBuiltDigest(digest)) return yield* engine.inspectImage(digest);
    const auth = yield* registries.authFor(project, digest);
    return yield* atRegistry(digest, present(digest, auth));
  });

  const applyLimits: Shape["applyLimits"] = Effect.fn("UnitContainers.applyLimits")(
    function* (unitId) {
      const row = yield* readDb.read(ReconcileRows.readUnit(unitId));
      if (Option.isNone(row)) return;
      const { facts, limits } = row.value;
      const runtime = yield* runtimeOf(unitId);
      if (runtime.state !== "stopped" && runtime.container !== null) {
        yield* engine.updateContainer(runtime.container, ContainerSpec.liveLimits(limits));
      }
      yield* commits.commit(
        Effect.gen(function* () {
          const now = yield* ReconcileRows.readUnit(unitId);
          const still = Option.exists(
            now,
            (found) =>
              found.facts.appliedContainerId === facts.appliedContainerId &&
              Equal.equals(found.limits, limits),
          );
          if (!still) return { result: undefined };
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

  const discard: Shape["discard"] = Effect.fn("UnitContainers.discard")(function* (unitId) {
    const labelled = yield* engine.listContainers({ [Label.unit]: unitId, [Label.kind]: "server" });
    const recorded = yield* readDb.read(AppliedContainers.of(unitId));
    const holding = holdingOf(
      engine.installation,
      labelled,
      new Map(recorded === null ? [] : [[unitId, recorded]]),
    );
    if (holding.strays.length > 0) {
      return yield* EngineConflict.make({
        operation: "remove the server's container",
        detail: `${Arr.join(
          Arr.map(holding.strays, (container) => container.name),
          ", ",
        )} also carries server ${unitId}'s labels. Remove the copy before deleting: ${ByHand.removal(Arr.map(holding.strays, ({ id }) => id))}`,
      });
    }
    const holder = holding.holders.get(unitId);
    if (holder !== undefined) {
      yield* engine
        .removeContainer(holder.id, { force: true })
        .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }));
    }
    yield* managed.removeSources(unitId);
  });

  const userOf: Shape["userOf"] = (context, project, image, workerImage) =>
    Effect.flatMap(registries.authFor(project, image), (auth) =>
      ImageUser.resolveImageUser(context, engine, image, workerImage, auth),
    );

  return UnitContainers.of({ pin, ensure, userOf, applyLimits, discard });
});

export const layer = Layer.effect(UnitContainers, make);
