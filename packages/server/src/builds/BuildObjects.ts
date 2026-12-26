import { Ids } from "@alloco/contract";
import { EngineConflict } from "@alloco/runtime/engine/EngineErrors.ts";
import {
  type ContainerSummary,
  type EngineShape,
  NetworkId,
} from "@alloco/runtime/engine/EngineTypes.ts";
import { Label, type Labels, objectName } from "@alloco/runtime/engine/Labels.ts";
import { bridgeOf } from "@alloco/runtime/net/NetworkInterfaceNames.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { AddressPool, buildsSubnet } from "#catalog/AddressPool.ts";
import type { CommitCoordinator } from "#store/Commit.ts";
import type { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import type { BuildDisks } from "./BuildDisks.ts";
import { IMAGE_REPOSITORY, imageTag } from "./BuildKit.ts";
import * as BuildRows from "./BuildRows.ts";

export const networkName = (installation: string) => objectName(installation, "builds");

export const bridgeName = (installation: string) =>
  bridgeOf(installation, networkName(installation));

/**
 * Ensures the dedicated builds bridge exists (isolated from project bridges). A create conflict
 * counts only when the network by that name is this installation's: builds never join a bridge
 * someone else made.
 */
export const ensureNetwork = Effect.fn("BuildObjects.ensureNetwork")(function* (
  engine: EngineShape,
) {
  const name = networkName(engine.installation);
  const pool = yield* AddressPool;
  const subnet = buildsSubnet(pool);
  const ours = Effect.map(engine.listNetworks({ [Label.kind]: "build-network" }), (found) =>
    Arr.some(found, (network) => network.name === name),
  );
  const existing = yield* Effect.option(engine.inspectNetwork(NetworkId.make(name)));
  if (Option.exists(existing, ({ subnets }) => subnets.includes(subnet)) && (yield* ours)) {
    return name;
  }
  // The address pool moved, and backups may reach whatever is outside the new one.
  if (yield* ours) yield* engine.removeNetwork(NetworkId.make(name));
  yield* engine.createNetwork({ name, kind: "build-network", subnet }).pipe(
    Effect.catchTags({
      EngineConflict: (conflict) =>
        Effect.flatMap(ours, (raced) =>
          raced
            ? Effect.void
            : EngineConflict.make({
                operation: conflict.operation,
                detail: `a network named ${name} exists that this installation did not make: remove it to run builds`,
              }),
        ),
    }),
  );
  return name;
});

const removeContainer = (engine: EngineShape, container: ContainerSummary) =>
  engine
    .removeContainer(container.id, { force: true })
    .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }));

/** Restricts cleanup to `builder` containers so user images forging build labels are ignored. */
const isBuildContainer = (container: ContainerSummary) =>
  container.labels[Label.kind] === "builder";

const buildContainers = (engine: EngineShape, labels: Labels) =>
  Effect.map(engine.listContainers(labels), Arr.filter(isBuildContainer));

/** Removes the build operation's workers. */
export const removeAll = Effect.fn("BuildObjects.removeAll")(function* (
  engine: EngineShape,
  operation: Ids.OperationId,
) {
  const containers = yield* buildContainers(engine, { [Label.operation]: operation });
  yield* Effect.forEach(containers, (container) => removeContainer(engine, container), {
    concurrency: 1,
    discard: true,
  });
});

/** Stops running build workers and removes `created` ones (handling the race where one starts mid-cancel). */
export const stopWorkers = (engine: EngineShape, operation: Ids.OperationId) =>
  buildContainers(engine, { [Label.operation]: operation }).pipe(
    Effect.flatMap((found) =>
      Effect.forEach(
        found,
        (container) => {
          const stopped =
            container.state === "created"
              ? engine.removeContainer(container.id, { force: false }).pipe(
                  // Started between list and remove: kill instead of force-removing before log harvest.
                  Effect.catchTags({ EngineConflict: () => engine.killContainer(container.id) }),
                )
              : container.state === "running"
                ? engine.killContainer(container.id)
                : Effect.void;
          return stopped.pipe(
            Effect.catchTags({
              EngineNotFound: () => Effect.void,
              EngineConflict: () => Effect.void,
            }),
          );
        },
        { concurrency: 1, discard: true },
      ),
    ),
  );

const StateRow = Schema.Struct({ state: Schema.String });
const isOperationId = Schema.is(Ids.OperationId);

const stillOpen = (operation: Ids.OperationId) =>
  ReadSql.use((sql) =>
    sql`SELECT state FROM operation WHERE id = ${operation}`.pipe(
      Rows.oneOption(StateRow),
      Effect.map(
        (row) =>
          Option.isSome(row) &&
          (row.value.state === "running" || row.value.state === "needs_attention"),
      ),
    ),
  );

/** Builder containers without an operation label belong to the BuildKit probe, which removes its own leftovers after reading logs. */
const orphaned = (labels: Readonly<Record<string, string>>) => {
  const operation = labels[Label.operation];
  if (operation === undefined || !isOperationId(operation)) return Effect.succeed(false);
  return Effect.map(stillOpen(operation), (stillRuns) => !stillRuns);
};

const orphans = (containers: ReadonlyArray<ContainerSummary>) =>
  Effect.filter(containers, (container) => orphaned(container.labels), { concurrency: 1 });

export const containersOf = (engine: EngineShape) =>
  engine.listContainers({ [Label.kind]: "builder" });

/** Untags build images marked unwanted in SQLite (including imports that finished after a cancel/crash). */
export const sweepImages = Effect.fn("BuildObjects.sweepImages")(function* (
  engine: EngineShape,
  readDb: ReadDb["Service"],
) {
  const tags = yield* engine.listImageTags(IMAGE_REPOSITORY);
  if (tags.length === 0) return;
  const ids = yield* readDb.read(BuildRows.unwanted);
  const unwanted = new Set<string>(ids);
  yield* Effect.forEach(
    Arr.filter(tags, (tag) => unwanted.has(tag.slice(IMAGE_REPOSITORY.length + 1))),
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
 * builds are read before the images are listed: a build that succeeds in between is left alone.
 */
export const markLostImages = Effect.fn("BuildObjects.markLostImages")(function* (
  engine: EngineShape,
  readDb: ReadDb["Service"],
  commits: CommitCoordinator["Service"],
) {
  const offered = yield* readDb.read(BuildRows.offered);
  if (offered.length === 0) return;
  const tags = yield* engine.listImageTags(IMAGE_REPOSITORY);
  const untagged = Arr.filter(offered, ({ id }) => !tags.includes(imageTag(id)));
  if (untagged.length === 0) return;
  const images = yield* engine.listImages;
  // The node runs from an image in this store, so a list without any image is wrong.
  if (images.length === 0) return;
  const present = new Set(Arr.map(images, ({ id }) => id));
  const lost = Arr.filter(untagged, (build) => !present.has(build.image_id));
  if (lost.length === 0) return;
  const now = yield* Clock.currentTimeMillis;
  yield* commits.commit(BuildRows.markRemoved(lost, now));
});

/** Sweeps orphaned build containers, unwanted build images, then disks no build or project uses. */
export const sweep = Effect.fn("BuildObjects.sweep")(function* (
  engine: EngineShape,
  readDb: ReadDb["Service"],
  disks: BuildDisks["Service"],
) {
  const containers = yield* containersOf(engine);
  const lost = yield* readDb.read(orphans(containers));
  yield* Effect.forEach(lost, (container) => removeContainer(engine, container), {
    concurrency: 1,
    discard: true,
  });
  yield* sweepImages(engine, readDb);
  yield* disks.sweep;
});
