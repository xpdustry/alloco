/**
 * Unit container helpers: pins images to immutable digests with the organisation's registry
 * credentials, writes content-addressed desired specs, applies live resource limit updates in
 * place, and cleans up unit containers/sources on delete.
 */
import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import * as ImageReference from "#catalog/ImageReference.ts";
import { Registries } from "#catalog/Registries.ts";
import * as Crypto from "#crypto/Crypto.ts";
import { canonicalJson } from "#engine/CanonicalJson.ts";
import { Engine } from "#engine/Engine.ts";
import { EngineConflict, type EngineFailure } from "#engine/Errors.ts";
import { Label } from "#engine/Labels.ts";
import type { RegistryAuth } from "#engine/Objects.ts";
import { holdingOf } from "#engine/UnitContainer.ts";
import type { HostFsError, SymlinkRefused } from "#host/Errors.ts";
import type { StepFailed, StepRefused } from "#ops/Errors.ts";
import type * as Steps from "#ops/Steps.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import type { StoreFailure } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import { ImageUnresolved } from "./Errors.ts";
import * as ImageUser from "./ImageUser.ts";
import * as ReconcileRows from "./reconciler/ReconcileRows.ts";
import * as VolumeMounters from "./VolumeMounters.ts";

const IMAGE_ID = /^(?:sha256:)?[0-9a-f]{64}$/u;
const encodeSpec = Schema.encodeEffect(Schema.fromJsonString(ContainerSpec.UnitSpec));
const IdRow = Schema.Struct({ id: Ids.SpecId });

/** Records `spec` as the unit's desired spec inside the caller's transaction, reusing an identical spec row if present. */
export const writeDesired = Effect.fn("UnitContainers.writeDesired")(function* (input: {
  readonly unitId: Ids.UnitId;
  readonly recipeRevisionId: Ids.RecipeRevisionId | null;
  readonly imageDigest: string;
  readonly spec: ContainerSpec.UnitSpec;
  readonly specId: Ids.SpecId;
  readonly now: number;
}) {
  const sql = yield* SqlClient.SqlClient;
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
  /** Resolves the pinned image's non-root `USER`, using a contained worker for named users/groups. */
  readonly userOf: (
    context: Steps.StepContext,
    project: Ids.ProjectId,
    image: string,
    workerImage: string,
  ) => Effect.Effect<
    ImageUser.AppUser,
    EngineFailure | StoreFailure | Steps.RunWorkerFailure | StepFailed | StepRefused
  >;
  /** Applies the unit's saved resource limits to its running container in place. */
  readonly applyLimits: (unitId: Ids.UnitId) => Effect.Effect<void, EngineFailure | StoreFailure>;
  /** Removes all containers labeled for the unit (once stopped) and then its managed-file bind sources; safe to retry. */
  readonly discard: (
    unitId: Ids.UnitId,
  ) => Effect.Effect<void, EngineFailure | StoreFailure | HostFsError | SymlinkRefused>;
}

export class UnitContainers extends Context.Service<UnitContainers, Shape>()(
  "alloco/lifecycle/UnitContainers",
) {}

const make = Effect.gen(function* () {
  const engine = yield* Engine;
  const readDb = yield* ReadDb;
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

  const applyLimits: Shape["applyLimits"] = Effect.fn("UnitContainers.applyLimits")(
    function* (unitId) {
      const runtime = yield* runtimeOf(unitId);
      if (runtime.state === "stopped" || runtime.container === null) return;
      const row = yield* readDb.read(ReconcileRows.readUnit(unitId));
      if (Option.isNone(row)) return;
      yield* engine.updateContainer(runtime.container, ContainerSpec.liveLimits(row.value.limits));
    },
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
        )} also carries server ${unitId}'s labels: remove the copy with docker rm -f before deleting`,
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

  return UnitContainers.of({ pin, userOf, applyLimits, discard });
});

export const layer = Layer.effect(UnitContainers, make);
