import { type EngineShape, NetworkId } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { AddressPool, buildsSubnet } from "#catalog/AddressPool.ts";
import type { CommitCoordinator } from "#store/Commit.ts";
import type { ReadDb } from "#store/ReadDb.ts";

import type { BuildDisks } from "./BuildDisks.ts";
import { IMAGE_REPOSITORY, imageTag } from "./BuildKit.ts";
import * as BuildRows from "./BuildRows.ts";

export const networkName = (installation: string) => objectName(installation, "builds");

/** Makes the bridge builds run on, apart from every project's. */
export const ensureNetwork = Effect.fn("BuildObjects.ensureNetwork")(function* (
  engine: EngineShape,
) {
  const name = networkName(engine.installation);
  const subnet = yield* Effect.map(AddressPool, buildsSubnet);
  const own = yield* engine.listNetworks({ [Label.kind]: "build-network" });
  if (Arr.some(own, (network) => network.name === name)) {
    const { subnets } = yield* engine.inspectNetwork(NetworkId.make(name));
    if (subnets.includes(subnet)) return name;
    // The address pool moved, and backups may reach whatever is outside the new one.
    yield* engine.removeNetwork(NetworkId.make(name));
  }
  yield* engine.createNetwork({ name, kind: "build-network", subnet });
  return name;
});

export const sweepImages = Effect.fn("BuildObjects.sweepImages")(function* (
  engine: EngineShape,
  readDb: ReadDb["Service"],
) {
  const tags = yield* engine.listImageTags(IMAGE_REPOSITORY);
  if (tags.length === 0) return;
  const unwanted = yield* readDb.read(BuildRows.unwanted);
  yield* Effect.forEach(
    Arr.intersection(
      tags,
      Arr.map(unwanted, ({ id }) => `${IMAGE_REPOSITORY}:${id}`),
    ),
    (tag) =>
      engine.removeImage(tag).pipe(
        Effect.catchTags({
          EngineNotFound: () => Effect.void,
          EngineConflict: () => Effect.void,
        }),
      ),
    { concurrency: 1, discard: true },
  );
});

/**
 * Marks builds whose image the engine no longer has, so they are not offered for deployment. The
 * builds are read before the images are listed: one that succeeds in between is left alone.
 */
export const markLostImages = Effect.fn("BuildObjects.markLostImages")(function* (
  engine: EngineShape,
  readDb: ReadDb["Service"],
  commits: CommitCoordinator["Service"],
) {
  const offered = yield* readDb.read(BuildRows.offered);
  if (offered.length === 0) return;
  const images = yield* engine.listImages;
  // The node runs from an image in this store, so a list without any image is wrong.
  if (images.length === 0) return;
  const present = new Set(Arr.flatMap(images, ({ id, repoTags }) => [id, ...repoTags]));
  const missing = Arr.filter(
    offered,
    ({ id, imageId }) => !present.has(imageId) && !present.has(imageTag(id)),
  );
  // Content that is missing is not found either, but under another ID than the one asked for.
  const isGone = (ref: string) =>
    engine.inspectImage(ref).pipe(
      Effect.as(false),
      Effect.catch((error) => Effect.succeed(error._tag === "EngineNotFound" && error.id === ref)),
    );
  // The sweep removes a marked build's image by its tag, so the engine must deny that tag first.
  const lost = yield* Effect.filter(
    missing,
    ({ id, imageId }) =>
      Effect.flatMap(isGone(imageTag(id)), (gone) =>
        gone ? isGone(imageId) : Effect.succeed(false),
      ),
    { concurrency: 1 },
  );
  if (lost.length === 0) return;
  const now = yield* Clock.currentTimeMillis;
  yield* commits.commit(BuildRows.markRemoved(lost, now));
});

/** Removes the images no build offers, and the caches of deleted projects. */
export const sweep = (
  engine: EngineShape,
  readDb: ReadDb["Service"],
  disks: BuildDisks["Service"],
) => Effect.andThen(sweepImages(engine, readDb), disks.sweep);
