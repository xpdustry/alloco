import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import { EngineConflict } from "#engine/Errors.ts";
import { Label, type Labels, objectName } from "#engine/Labels.ts";
import type { ContainerSummary, EngineShape, VolumeInspect } from "#engine/Objects.ts";
import type { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";

import { IMAGE_REPOSITORY } from "./BuildKit.ts";
import * as BuildRows from "./BuildRows.ts";

export const scratchName = (installation: string, build: Ids.BuildId) =>
  objectName(installation, build);

export const networkName = (installation: string) => objectName(installation, "builds");

/**
 * Ensures the dedicated builds bridge exists (isolated from project bridges). Docker names networks
 * engine-wide, so a create conflict counts only when the network by that name is this
 * installation's: builds never join a bridge someone else made.
 */
export const ensureNetwork = Effect.fn("BuildObjects.ensureNetwork")(function* (
  engine: EngineShape,
) {
  const name = networkName(engine.installation);
  const ours = Effect.map(engine.listNetworks({ [Label.kind]: "build-network" }), (found) =>
    Arr.some(found, (network) => network.name === name),
  );
  if (yield* ours) return name;
  yield* engine.createNetwork({ name, kind: "build-network" }).pipe(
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

const removeVolume = (engine: EngineShape, volume: VolumeInspect) =>
  engine.removeVolume(volume.name).pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }));

/** Restricts cleanup to `builder` and `helper` containers so user images forging build labels are ignored. */
const isBuildContainer = (container: ContainerSummary) => {
  const kind = container.labels[Label.kind];
  return kind === "builder" || kind === "helper";
};

const buildContainers = (engine: EngineShape, labels: Labels) =>
  Effect.map(engine.listContainers(labels), Arr.filter(isBuildContainer));

export const removeAll = Effect.fn("BuildObjects.removeAll")(function* (
  engine: EngineShape,
  build: Ids.BuildId,
  operation?: Ids.OperationId,
) {
  const byBuild = yield* buildContainers(engine, { [Label.build]: build });
  const byOperation =
    operation === undefined ? [] : yield* buildContainers(engine, { [Label.operation]: operation });
  const containers = Arr.dedupeWith([...byBuild, ...byOperation], (a, b) => a.id === b.id);
  yield* Effect.forEach(containers, (container) => removeContainer(engine, container), {
    concurrency: 1,
    discard: true,
  });
  const volumes = yield* engine.listVolumes({
    [Label.build]: build,
    [Label.kind]: "build-scratch",
  });
  yield* Effect.forEach(volumes, (volume) => removeVolume(engine, volume), {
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
const isBuildId = Schema.is(Ids.BuildId);
const isOperationId = Schema.is(Ids.OperationId);

const isOpen = (row: Option.Option<typeof StateRow.Type>) =>
  Option.isSome(row) && (row.value.state === "running" || row.value.state === "needs_attention");

const stillOpen = (operation: Ids.OperationId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`SELECT state FROM operation WHERE id = ${operation}`.pipe(
      Rows.oneOption(StateRow),
      Effect.map(isOpen),
    ),
  );

const buildOperation = (build: Ids.BuildId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`SELECT o.state FROM build b JOIN operation o ON o.id = b.operation_id WHERE b.id = ${build}`.pipe(
      Rows.oneOption(StateRow),
      Effect.map(isOpen),
    ),
  );

type Owner = { readonly build: Ids.BuildId } | { readonly operation: Ids.OperationId } | null;

const ownerOf = (labels: Readonly<Record<string, string>>): Owner => {
  const build = labels[Label.build];
  if (build !== undefined && isBuildId(build)) return { build };
  const operation = labels[Label.operation];
  return operation !== undefined && isOperationId(operation) ? { operation } : null;
};

/** Returns true if the owning build/operation has ended, or the object has no owner and is not running (e.g. leftover probe). */
const orphaned = (owner: Owner, running: boolean) => {
  if (owner === null) return Effect.succeed(!running);
  const open = "build" in owner ? buildOperation(owner.build) : stillOpen(owner.operation);
  return Effect.map(open, (stillRuns) => !stillRuns);
};

const orphans = Effect.fn("BuildObjects.orphans")(function* (
  containers: ReadonlyArray<ContainerSummary>,
  volumes: ReadonlyArray<VolumeInspect>,
) {
  const lostContainers = yield* Effect.filter(
    containers,
    (container) => orphaned(ownerOf(container.labels), container.state === "running"),
    { concurrency: 1 },
  );
  const lostVolumes = yield* Effect.filter(
    volumes,
    (volume) => orphaned(ownerOf(volume.labels), false),
    { concurrency: 1 },
  );
  return { containers: lostContainers, volumes: lostVolumes };
});

const removeOrphans = (
  engine: EngineShape,
  found: {
    readonly containers: ReadonlyArray<ContainerSummary>;
    readonly volumes: ReadonlyArray<VolumeInspect>;
  },
) =>
  Effect.andThen(
    Effect.forEach(found.containers, (container) => removeContainer(engine, container), {
      concurrency: 1,
      discard: true,
    }),
    Effect.forEach(found.volumes, (volume) => removeVolume(engine, volume), {
      concurrency: 1,
      discard: true,
    }),
  );

export const containersOf = (engine: EngineShape) =>
  Effect.map(
    Effect.all(
      [
        engine.listContainers({ [Label.kind]: "builder" }),
        engine.listContainers({ [Label.kind]: "helper" }),
      ],
      { concurrency: 1 },
    ),
    ([builders, helpers]) => [
      ...builders,
      ...Arr.filter(helpers, (helper) => helper.labels[Label.build] !== undefined),
    ],
  );

const listed = (engine: EngineShape) =>
  Effect.all(
    {
      containers: containersOf(engine),
      volumes: engine.listVolumes({ [Label.kind]: "build-scratch" }),
    },
    { concurrency: 1 },
  );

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

/** Sweeps orphaned build containers, scratch volumes, and unwanted build images. */
export const sweep = Effect.fn("BuildObjects.sweep")(function* (
  engine: EngineShape,
  readDb: ReadDb["Service"],
) {
  const found = yield* listed(engine);
  const lost = yield* readDb.read(orphans(found.containers, found.volumes));
  yield* removeOrphans(engine, lost);
  yield* sweepImages(engine, readDb);
});
