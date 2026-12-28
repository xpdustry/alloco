/**
 * Pins a unit's image to an immutable digest (or build image ID) once per operation step,
 * checkpointing before resolving the image user so resumed steps always use the originally pinned
 * image.
 */
import { Errors, type Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as BuildRows from "#builds/BuildRows.ts";
import { StepFailed, StepRefused } from "#ops/OperationErrors.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import type { CommitFailure } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";

import type * as ContainerSpec from "./ContainerSpec.ts";
import { UnitContainers } from "./UnitContainers.ts";
import type { ImageUnresolved } from "./UnitErrors.ts";
import type { AskedSpec } from "./UnitSpecs.ts";

export const PinnedImage = Schema.Struct({ imageDigest: Schema.String });

export const make = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const containers = yield* UnitContainers;

  const deployableBuild = (project: Ids.ProjectId, build: Ids.BuildId) =>
    BuildRows.deployable(project, build).pipe(
      Effect.catchTags({
        BuildNotDeployable: (refused) => Effect.fail(StepFailed.make({ reason: refused.detail })),
      }),
    );

  /** An unresolved image is a refusal the caller can act on. */
  const asRefusal = (unresolved: ImageUnresolved) =>
    StepRefused.make({
      reason: unresolved.message,
      problem: Errors.Conflict.make({ code: "image_unresolved", detail: unresolved.message }),
    });

  const pinned = (project: Ids.ProjectId, image: string) =>
    Option.match(BuildRows.builtFrom(image), {
      onNone: () =>
        containers
          .pin(project, image)
          .pipe(Effect.catchTags({ ImageUnresolved: (error) => Effect.fail(asRefusal(error)) })),
      onSome: (build) =>
        readDb.read(deployableBuild(project, build)).pipe(Effect.map((row) => row.image_id)),
    });

  /** `held` is the digest the unit already has for this very image, which an edit keeps. */
  const pinOnce = Effect.fn("ImagePins.pinOnce")(function* (
    saved: Option.Option<typeof PinnedImage.Type>,
    write: (state: typeof PinnedImage.Type) => Effect.Effect<void, StepFailed | CommitFailure>,
    project: Ids.ProjectId,
    image: string,
    held: Option.Option<string> = Option.none(),
  ) {
    if (Option.isSome(saved)) return saved.value.imageDigest;
    const imageDigest = Option.isSome(held) ? held.value : yield* pinned(project, image);
    yield* write({ imageDigest });
    return imageDigest;
  });

  /** Refuses unless the image `pinOnce` answered is on this node or can be pulled again. */
  const ensure = (project: Ids.ProjectId, image: string, imageDigest: string) =>
    containers.ensure(project, imageDigest).pipe(
      Effect.catchTags({
        EngineNotFound: () =>
          Effect.fail(StepRefused.make({ reason: BuildRows.goneDetail(image) })),
        ImageUnresolved: (error) => Effect.fail(asRefusal(error)),
      }),
    );

  /** Re-verifies a built image inside the commit transaction so pruned builds are rejected. */
  const digestIn = (project: Ids.ProjectId, image: string, digest: string) =>
    Option.match(BuildRows.builtFrom(image), {
      onNone: () => Effect.succeed(digest),
      onSome: (build) =>
        deployableBuild(project, build).pipe(
          Effect.flatMap((row) =>
            row.image_id === digest
              ? Effect.succeed(digest)
              : Effect.fail(StepFailed.make({ reason: `${build}'s image is not the one pinned` })),
          ),
        ),
    });

  /** Resolves the image's user when the spec omits one, marking `userFromImage` for future edits. */
  const concrete = Effect.fn("ImagePins.concrete")(function* (
    context: StepDefinitions.StepContext,
    project: Ids.ProjectId,
    spec: AskedSpec,
    imageDigest: string,
    workerImage: string,
  ) {
    const { user } = spec;
    if (user !== undefined) {
      const named: ContainerSpec.UnitSpec = { ...spec, user };
      return named;
    }
    const resolved = yield* containers.userOf(context, project, imageDigest, workerImage);
    const fromImage: ContainerSpec.UnitSpec = { ...spec, user: resolved, userFromImage: true };
    return fromImage;
  });

  return { pinOnce, pinned, ensure, digestIn, concrete };
});
