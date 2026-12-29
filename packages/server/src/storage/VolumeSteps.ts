/**
 * The steps that prepare a volume: its directory and quota, its engine volume, the image's files,
 * then its owner. Each phase is recorded on the allocation and never runs again, so the files of a
 * volume in use never change owner.
 */
import { Access, type Events, FileMode, Ids, OperationSteps } from "@alloco/contract";
import * as Policy from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { objectName } from "@alloco/runtime/engine/Labels.ts";
import { ownedVolume } from "@alloco/runtime/engine/VolumePresence.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { diskGid, diskUid } from "@alloco/runtime/host/Ownership.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import { QuotaGuard } from "@alloco/runtime/host/QuotaGuard.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import type { WorkerFailed } from "@alloco/runtime/worker/WorkerErrors.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { Principal } from "#access/PrincipalLoader.ts";
import { Registries } from "#catalog/Registries.ts";
import * as Journal from "#ops/Journal.ts";
import * as Locks from "#ops/Locks.ts";
import { StepFailed } from "#ops/OperationErrors.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as StepDefinitions from "#ops/StepDefinitions.ts";
import sharePermissions from "#shell/share-permissions.sh" with { type: "text" };
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import * as QuietVolume from "./QuietVolume.ts";
import { ownershipIn } from "./VolumeOwnership.ts";
import {
  DEFAULT_BLOCK_BYTES,
  emptyRoomOf,
  fetchVolume,
  type Preparation as Done,
  recordPreparation,
  volumeChanged,
  volumeLabels,
  type VolumeRecord,
} from "./VolumeRows.ts";
import { Volumes } from "./Volumes.ts";

const VOLUME_DIRECTORY = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
});

const PREPARATION_STEPS = OperationSteps.VOLUME;

/** The image files a new volume starts with. Only a path the image declares a `VOLUME` has any. */
export interface SeedSource {
  readonly unitId: Ids.UnitId;
  readonly path: string;
  /** Leaves the volume empty if the image does not have `path`. */
  readonly optional?: boolean | undefined;
  /** The earlier step of this operation that resolved the image, if the unit does not record it yet. */
  readonly pinnedBy?: string | undefined;
}

export interface PrepareOptions {
  readonly workerImage: string;
  readonly seed?: SeedSource | undefined;
}

const VolumeInput = Schema.Struct({ volumeId: Ids.VolumeId, workerImage: Schema.String });
const SeedInput = Schema.Struct({
  volumeId: Ids.VolumeId,
  workerImage: Schema.String,
  unitId: Ids.UnitId,
  path: Schema.String,
  optional: Schema.optionalKey(Schema.Boolean),
  pinnedBy: Schema.optionalKey(Schema.String),
});

export const specs = {
  allocate: StepDefinitions.spec(PREPARATION_STEPS.allocate, VolumeInput, Schema.Never),
  seed: StepDefinitions.spec(PREPARATION_STEPS.seed, SeedInput, Schema.Never),
  handOver: StepDefinitions.spec(PREPARATION_STEPS.handOver, VolumeInput, Schema.Never),
  permissions: StepDefinitions.spec(PREPARATION_STEPS.permissions, VolumeInput, Schema.Never),
};

const SEED_IMAGE = "/image";

const ImageRow = Schema.Struct({ imageDigest: Schema.String });
const decodeResolved = Schema.decodeUnknownOption(ImageRow);

const seedImageOf = Effect.fn("VolumeProvisioner.seedImageOf")(function* (
  operationId: Ids.OperationId,
  { pinnedBy, unitId }: typeof SeedInput.Type,
) {
  if (pinnedBy !== undefined) {
    const state = yield* Journal.stepStateByTag(operationId, pinnedBy);
    return Option.flatMap(state, decodeResolved);
  }
  const sql = yield* ReadSql;
  return yield* sql`
    SELECT s.image_digest AS "imageDigest"
    FROM unit u JOIN effective_spec s ON s.id = u.desired_spec_id
    WHERE u.id = ${unitId} AND u.deleted_at IS NULL
  `.pipe(Rows.oneOption(ImageRow));
});

export const preparationSteps = (
  volume: Ids.VolumeId,
  options: PrepareOptions,
): ReadonlyArray<StepDefinitions.StepDefinition> => {
  const { seed, workerImage } = options;
  const input = { volumeId: volume, workerImage };
  const step = <T extends StepDefinitions.StepDefinition["tag"]>(tag: T) => ({ tag, input });
  return [
    step(PREPARATION_STEPS.allocate),
    ...(seed === undefined
      ? []
      : [
          {
            tag: PREPARATION_STEPS.seed,
            input: {
              ...input,
              unitId: seed.unitId,
              path: seed.path,
              ...(seed.optional === true ? { optional: true } : {}),
              ...(seed.pinnedBy === undefined ? {} : { pinnedBy: seed.pinnedBy }),
            },
          },
        ]),
    step(PREPARATION_STEPS.handOver),
    step(PREPARATION_STEPS.permissions),
  ];
};

export const prepare = Effect.fn("VolumeProvisioner.prepare")(function* (
  principal: Principal,
  volume: VolumeRecord,
  options: PrepareOptions,
) {
  const operationRunner = yield* OperationRunner;
  return yield* operationRunner.submit(
    principal,
    "volume.create",
    { project: volume.projectId },
    {
      kind: "volume.prepare",
      scope: Access.projectScope(volume.projectId),
      steps: preparationSteps(volume.id, options),
      locks: [Locks.volumeLock(volume.id)],
      refs: { volumeId: volume.id },
      input: { volumeId: volume.id },
    },
  );
});

export const VolumeSteps = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const registries = yield* Registries;
  const host = yield* Host;
  const quotaGuard = yield* QuotaGuard;
  const volumes = yield* Volumes;

  const load = Effect.fn("VolumeProvisioner.load")(function* (volumeId: Ids.VolumeId) {
    const volume = yield* readDb.read(fetchVolume(volumeId));
    if (volume.allocation === null) {
      return yield* StepFailed.make({ reason: `volume ${volumeId} has no active allocation` });
    }
    if (volume.owner === null) {
      return yield* StepFailed.make({
        reason: `volume ${volumeId} has no owner until a server mounts it`,
      });
    }
    return { volume, owner: volume.owner, allocation: volume.allocation };
  });

  /** No server may write to the volume meanwhile, whichever it is. */
  const requireUnmounted = (
    { operationId, stepIdx }: StepDefinitions.StepContext,
    volumeId: Ids.VolumeId,
    engineVolume: string,
    directory: string,
  ) =>
    QuietVolume.requireQuiet(
      engine,
      [{ volumeId, engineVolume, directory }],
      { operationId, stepIdx, allowed: new Set() },
      new Map(),
    );

  const record = (
    context: StepDefinitions.StepContext,
    allocation: Ids.AllocationId,
    done: Done,
    events: ReadonlyArray<Events.EventDraft> = [],
  ) =>
    context.commitStepData(
      Effect.as(recordPreparation(allocation, done), { result: undefined, events }),
    );

  const allocate = StepDefinitions.define(specs.allocate, {
    run: Effect.fn("VolumeProvisioner.allocate")(function* (context, input) {
      const { volume, owner, allocation } = yield* load(input.volumeId);
      const done = allocation.preparation;
      const dir = allocation.directory;
      if (done.directory !== true) {
        const ids = { uid: diskUid(owner.uid), gid: diskGid(owner.gid) };
        yield* host.ensureVolumeDir(dir, { ...ids, mode: VOLUME_DIRECTORY });
        yield* record(context, allocation.id, { directory: true });
      }
      if (done.quota === undefined) {
        const verdict = yield* quotaGuard.firstVerdict;
        if (Option.isNone(verdict)) {
          return yield* StepFailed.make({
            reason: "The disk limit could not be set yet",
            rest: ["Retry once Node › Health has run."],
          });
        }
        const quota =
          !verdict.value || allocation.quotaProjectId === null
            ? ("soft" as const)
            : yield* host
                .setVolumeQuota(dir, {
                  projectId: allocation.quotaProjectId,
                  bytesCap: volume.capBytes,
                  inodesCap: inodeCapOf(volume.capBytes),
                })
                .pipe(
                  Effect.as("hard" as const),
                  Effect.catchTags({ QuotaUnavailable: () => Effect.succeed("soft" as const) }),
                );
        const now = yield* Clock.currentTimeMillis;
        yield* record(
          context,
          allocation.id,
          quota === "hard"
            ? { quota, appliedCapBytes: volume.capBytes, appliedCapRevision: volume.revision }
            : { quota },
          [volumeChanged(volume.projectId, volume.id, volume.revision, now)],
        );
      }
      // For a cap changed while this step ran.
      yield* volumes.reconcileQuota(volume.id);
      if (done.engineVolume !== undefined) {
        yield* ownedVolume(engine, done.engineVolume, volume.id);
        return;
      }
      const name = objectName(engine.installation, volume.id);
      yield* engine.createVolume({
        name,
        kind: "volume",
        device: dir,
        labels: volumeLabels(volume),
      });
      yield* record(context, allocation.id, { engineVolume: name });
    }),
  });

  const seedFailure = (
    input: typeof SeedInput.Type,
    room: ReturnType<typeof emptyRoomOf>,
    failure: WorkerFailed,
  ) => {
    const said = AllocoWorker.resultOf(failure.logs);
    if (said?.status === "refused") {
      return StepFailed.make({ reason: `seeding ${input.path}: ${said.detail ?? "refused"}` });
    }
    if (said?.status !== "disk_full") return failure;
    const cap =
      (said.footprint?.inodes ?? 0) > room.inodes ? "volume's file count cap" : "volume cap";
    return StepFailed.make({ reason: `The image's files exceed the ${cap}` });
  };

  const leftBehind = (path: string) =>
    StepFailed.make({
      reason: "The volume holds only a part of the image's files",
      rest: [`The image no longer has ${path}. Delete the volume and create it again.`],
    });

  /** Copies the image's files in, as root without network, so the worker can read all of them. */
  const seedStep = StepDefinitions.define(specs.seed, {
    run: Effect.fn("VolumeProvisioner.seed")(function* (context, input) {
      const { volume, owner, allocation } = yield* load(input.volumeId);
      const { engineVolume, handOver, seed } = allocation.preparation;
      if (seed === "done" || seed === "skipped") return;
      if (handOver === true || engineVolume === undefined) {
        return yield* record(context, allocation.id, { seed: "skipped" });
      }
      // The worker empties the volume only after it found the path in the image. Without the path,
      // what an earlier copy left stays there, and must not pass for the image's files.
      const nothing =
        seed === "started"
          ? leftBehind(input.path)
          : record(context, allocation.id, { seed: "skipped" });
      const found = yield* readDb.read(seedImageOf(context.operationId, input));
      if (Option.isNone(found)) {
        return yield* StepFailed.make({ reason: `${input.unitId} records no image to seed from` });
      }
      const image = found.value.imageDigest;
      const declared = yield* engine.inspectImage(image).pipe(
        Effect.catchTags({
          // Not pulled yet, unless it is a build: its image is only on this node.
          EngineNotFound: (missing) =>
            image.includes("@sha256:")
              ? Effect.flatMap(registries.authFor(volume.projectId, image), (auth) =>
                  engine.pullImage(image, auth),
                )
              : Effect.fail(missing),
        }),
      );
      if (!Policy.declaresVolume(declared.volumes, input.path)) return yield* nothing;
      yield* requireUnmounted(context, volume.id, engineVolume, allocation.directory);
      if (seed === undefined) yield* record(context, allocation.id, { seed: "started" });
      const storage = yield* host
        .storageOf(allocation.directory)
        .pipe(Effect.option, Effect.map(Option.getOrUndefined));
      const room = emptyRoomOf(volume, storage?.blockBytes ?? DEFAULT_BLOCK_BYTES);
      const ran = yield* context
        .runWorker({
          kind: "seed",
          image: input.workerImage,
          ...AllocoWorker.job("seed", {
            image: SEED_IMAGE,
            path: input.path,
            volume: "/v",
            optional: input.optional === true,
            room,
            owner: ownershipIn(volume, owner).container,
          }),
          mounts: [
            { type: "volume", name: engineVolume, target: "/v" },
            { type: "image", source: image, target: SEED_IMAGE },
          ],
          volume: volume.id,
        })
        .pipe(
          Effect.catchTags({
            WorkerFailed: (error) => Effect.fail(seedFailure(input, room, error)),
          }),
        );
      const said = AllocoWorker.resultOf(ran.logs);
      if (said?.status !== "ok") {
        return yield* StepFailed.make({ reason: "the seed worker ended without saying it seeded" });
      }
      if (said.seeded === false) return yield* nothing;
      yield* record(context, allocation.id, { seed: "done" });
      yield* host.invalidateDiskUsageCache(allocation.directory);
    }),
  });

  const handOver = StepDefinitions.define(specs.handOver, {
    run: Effect.fn("VolumeProvisioner.handOver")(function* (context, input) {
      const { volume, owner, allocation } = yield* load(input.volumeId);
      const { engineVolume, handOver, seed } = allocation.preparation;
      if (handOver === true) return;
      if (engineVolume === undefined) {
        return yield* StepFailed.make({ reason: "the volume has no engine volume yet" });
      }
      if (seed === "started") {
        return yield* StepFailed.make({
          reason: "the volume's seed from the image never finished",
        });
      }
      yield* requireUnmounted(context, volume.id, engineVolume, allocation.directory);
      const { gid, uid } = ownershipIn(volume, owner).container;
      yield* context.runWorker({
        kind: "hand-over",
        image: input.workerImage,
        command: ["chown", "-R", "-h", `${uid}:${gid}`, "/v"],
        mounts: [{ type: "volume", name: engineVolume, target: "/v" }],
        volume: volume.id,
      });
      yield* record(context, allocation.id, { handOver: true });
    }),
  });

  const permissions = StepDefinitions.define(specs.permissions, {
    run: Effect.fn("VolumeProvisioner.permissions")(function* (context, input) {
      const { volume, owner, allocation } = yield* load(input.volumeId);
      const engineVolume = allocation.preparation.engineVolume;
      if (allocation.preparation.permissions !== undefined) return;
      const gid = volume.shareGroupGid;
      if (gid === null || engineVolume === undefined) {
        yield* record(context, allocation.id, { permissions: "skipped" });
        return;
      }
      yield* requireUnmounted(context, volume.id, engineVolume, allocation.directory);
      yield* context.runWorker({
        kind: "permissions",
        image: input.workerImage,
        command: ["sh", "-c", sharePermissions, "share-permissions", String(gid)],
        user: owner,
        groupAdd: [gid],
        mounts: [{ type: "volume", name: engineVolume, target: "/v" }],
        volume: volume.id,
      });
      yield* record(context, allocation.id, { permissions: "done" });
    }),
  });

  return {
    steps: {
      [PREPARATION_STEPS.allocate]: allocate,
      [PREPARATION_STEPS.seed]: seedStep,
      [PREPARATION_STEPS.handOver]: handOver,
      [PREPARATION_STEPS.permissions]: permissions,
    },
  };
});
