/**
 * Unit container helpers: pins images to immutable digests, writes content-addressed desired specs,
 * applies live resource limit updates in place, and cleans up unit containers/sources on delete.
 */
import { Ids } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import * as Crypto from "#crypto/Crypto.ts";
import { canonicalJson } from "#engine/CanonicalJson.ts";
import { Engine } from "#engine/Engine.ts";
import type { EngineFailure } from "#engine/Errors.ts";
import { Label } from "#engine/Labels.ts";
import type { HostFsError, SymlinkRefused } from "#host/Errors.ts";
import type { StepFailed, StepRefused } from "#ops/Errors.ts";
import type * as Steps from "#ops/Steps.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import type { StoreFailure } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import * as ImageUser from "./ImageUser.ts";
import * as ReconcileRows from "./reconciler/ReconcileRows.ts";
import * as VolumeMounters from "./VolumeMounters.ts";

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
    INSERT INTO effective_specs
      (id, unit_id, recipe_revision_id, image_ref, image_digest, spec_json, hash, created_at)
    VALUES (${input.specId}, ${input.unitId}, ${input.recipeRevisionId}, ${input.spec.image},
      ${input.imageDigest}, ${json}, ${hash}, ${input.now})
    ON CONFLICT (unit_id, hash) DO NOTHING
  `;
  const row = yield* sql`
    SELECT id FROM effective_specs WHERE unit_id = ${input.unitId} AND hash = ${hash}
  `.pipe(Rows.one(IdRow));
  yield* sql`UPDATE units SET desired_spec_id = ${row.id} WHERE id = ${input.unitId}`;
});

interface Shape {
  /** Resolves `image` to an immutable digest, pulling first if missing. */
  readonly pin: (image: string) => Effect.Effect<string, EngineFailure>;
  /** Resolves the pinned image's non-root `USER`, using a contained worker for named users/groups. */
  readonly userOf: (
    context: Steps.StepContext,
    image: string,
    workerImage: string,
  ) => Effect.Effect<
    ImageUser.AppUser,
    EngineFailure | Steps.RunWorkerFailure | StepFailed | StepRefused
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
  const { runtimeOf } = yield* VolumeMounters.make;

  const pin: Shape["pin"] = Effect.fn("UnitContainers.pin")(function* (image) {
    if (Str.includes("@sha256:")(image)) return image;
    const found = yield* engine
      .inspectImage(image)
      .pipe(Effect.catchTags({ EngineNotFound: () => engine.pullImage(image) }));
    return found.repoDigests[0] ?? found.id;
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
    yield* Effect.forEach(
      labelled,
      (container) =>
        engine
          .removeContainer(container.id, { force: true })
          .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void })),
      { concurrency: 1, discard: true },
    );
    yield* managed.removeSources(unitId);
  });

  const userOf: Shape["userOf"] = (context, image, workerImage) =>
    ImageUser.resolveImageUser(context, engine, image, workerImage);

  return UnitContainers.of({ pin, userOf, applyLimits, discard });
});

export const layer = Layer.effect(UnitContainers, make);
